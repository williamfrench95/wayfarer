'use strict';

/*
 * Focused regressions for cockpit-services.cjs.
 *
 * Every external seam is injected: the tests never open a socket, never spawn
 * git, never read the Netlify CLI config and never touch the filesystem. The
 * only places that exercise real transport code are the two defaultHttpGet
 * cases, and those drive a fake transport object instead of node:https.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const os = require('node:os');
const path = require('node:path');

const {
  TOOL_NAME,
  serviceSchema,
  validateServiceArgs,
  runServiceRead,
  TOOL_WRITE_NAME,
  serviceWriteSchema,
  validateServiceWriteArgs,
  runServiceWrite,
  planRequest,
  planWriteRequest,
  boundText,
  sanitizeMessage,
  deniedPathReason,
  defaultHttpGet,
  defaultHttpSend,
  defaultGitCredential,
  defaultReadNetlifyToken,
  selectNetlifyToken,
  GITHUB_HOST,
  NETLIFY_HOST,
  DEFAULTS,
} = require('../src/workspace/cockpit-services.cjs');

const OPERATION_ID = '12345678-1234-4123-8123-123456789abc';
const HEAD_SHA = 'a'.repeat(40);

function valid(args) {
  const outcome = validateServiceArgs(args);
  assert.equal(outcome.ok, true, 'expected valid args: ' + JSON.stringify(outcome));
  return outcome.value;
}

function invalid(args, code) {
  const outcome = validateServiceArgs(args);
  assert.equal(outcome.ok, false, 'expected invalid args: ' + JSON.stringify(outcome));
  assert.equal(outcome.error.code, code);
  return outcome.error;
}

/*
 * A recording harness for runServiceRead. `responses` is a queue of HTTP
 * results (or Errors to throw); every other seam has a safe default so a test
 * only has to name the seam it is actually testing.
 */
function harness(options = {}) {
  const calls = [];
  const queue = (options.responses || []).slice();
  const notifications = { github: 0, netlify: 0 };
  const httpGet = async request => {
    calls.push(request);
    const next = queue.length > 0 ? queue.shift() : { status: 200, headers: {}, body: '{}' };
    if (next instanceof Error) throw next;
    return next;
  };
  const gitCredential = async () => { notifications.github += 1; return { username: 'probe', password: 'token-value' }; };
  const readNetlifyToken = async () => { notifications.netlify += 1; return 'netlify-token-value'; };
  return {
    calls,
    notifications,
    run: args => runServiceRead(Object.assign({
      arguments: args,
      httpGet,
      gitCredential,
      readNetlifyToken,
    }, options.extra || {})),
  };
}

function fakeResponse(status, headers, chunks) {
  const response = new EventEmitter();
  response.statusCode = status;
  response.headers = headers || {};
  response.resume = () => {};
  setImmediate(() => {
    for (const chunk of chunks || []) response.emit('data', Buffer.from(chunk));
    response.emit('end');
  });
  return response;
}

/* ------------------------------------------------------------- contract --- */

test('serviceSchema is the single bounded read tool', () => {
  assert.equal(TOOL_NAME, 'service_read');
  assert.equal(serviceSchema.title, 'service_read');
  assert.equal(serviceSchema.type, 'object');
  assert.equal(serviceSchema.additionalProperties, false);
  assert.deepEqual(serviceSchema.required, ['service', 'operation']);
  assert.deepEqual(serviceSchema.properties.service.enum, ['github', 'netlify']);
  assert.equal(serviceSchema.properties.repository.maxLength, 200);
  assert.equal(serviceSchema.properties.path.maxLength, 512);
  assert.equal(serviceSchema.properties.limit.minimum, 1);
  assert.equal(serviceSchema.properties.limit.maximum, DEFAULTS.maxLimit);
  // No write-shaped operation is reachable through the enum.
  for (const operation of serviceSchema.properties.operation.enum) {
    // `deploy` is the netlify read-only deploy-status lookup; the write verbs are absent.
    assert.equal(/upload|create|update|delete|merge|write|post|trigger|build/i.test(operation), false, operation);
  }
});

const SCOPE = [
  [{ service: 'github', operation: 'repo', repository: 'o/r' }, GITHUB_HOST, '/repos/o/r'],
  [{ service: 'github', operation: 'issues', repository: 'o/r' }, GITHUB_HOST, '/repos/o/r/issues?state=all&per_page=30'],
  [{ service: 'github', operation: 'issue', repository: 'o/r', number: 7 }, GITHUB_HOST, '/repos/o/r/issues/7'],
  [{ service: 'github', operation: 'issue_comments', repository: 'o/r', number: 7 }, GITHUB_HOST, '/repos/o/r/issues/7/comments?per_page=30'],
  [{ service: 'github', operation: 'file', repository: 'o/r', path: 'a/b.txt' }, GITHUB_HOST, '/repos/o/r/contents/a/b.txt'],
  [{ service: 'github', operation: 'commits', repository: 'o/r' }, GITHUB_HOST, '/repos/o/r/commits?per_page=30'],
  [{ service: 'github', operation: 'compare', repository: 'o/r', base: 'main', head: 'dev' }, GITHUB_HOST, '/repos/o/r/compare/main...dev'],
  [{ service: 'github', operation: 'pull_requests', repository: 'o/r' }, GITHUB_HOST, '/repos/o/r/pulls?state=all&per_page=30'],
  [{ service: 'github', operation: 'pull_request', repository: 'o/r', number: 7 }, GITHUB_HOST, '/repos/o/r/pulls/7'],
  [{ service: 'github', operation: 'pull_request_checks', repository: 'o/r', number: 7, ref: 'a'.repeat(40) }, GITHUB_HOST, '/repos/o/r/commits/' + 'a'.repeat(40) + '/check-runs?per_page=30'],
  [{ service: 'netlify', operation: 'sites' }, NETLIFY_HOST, '/api/v1/sites?per_page=30'],
  [{ service: 'netlify', operation: 'site', siteId: 's1' }, NETLIFY_HOST, '/api/v1/sites/s1'],
  [{ service: 'netlify', operation: 'deploys', siteId: 's1' }, NETLIFY_HOST, '/api/v1/sites/s1/deploys?per_page=30'],
  [{ service: 'netlify', operation: 'deploy', siteId: 's1', deployId: 'd1' }, NETLIFY_HOST, '/api/v1/sites/s1/deploys/d1'],
];

test('every operation plans one GET against its pinned host and exact path', () => {
  for (const [args, host, expectedPath] of SCOPE) {
    const plan = planRequest(valid(args));
    assert.equal(plan.host, host, JSON.stringify(args));
    assert.equal(plan.path, expectedPath, JSON.stringify(args));
    assert.equal(plan.method, 'GET', JSON.stringify(args));
    assert.equal(plan.provider, args.service, JSON.stringify(args));
    // Nothing in a plan can name a URL, a second host or a protocol.
    assert.equal(plan.path.includes('://'), false);
    assert.equal(plan.path.startsWith('//'), false);
    assert.equal(plan.path.includes('\\'), false);
  }
});

test('runServiceRead issues exactly one GET per call and picks the right host', async () => {
  for (const [args, host] of SCOPE) {
    const test1 = harness({ responses: [{ status: 200, headers: {}, body: JSON.stringify(args.service === 'netlify' ? [] : {}) }] });
    const result = await test1.run(args);
    assert.equal(test1.calls.length, 1, JSON.stringify(args));
    assert.equal(test1.calls[0].host, host, JSON.stringify(args));
    assert.equal(test1.calls[0].method, 'GET', JSON.stringify(args));
    assert.equal(result.provider, args.service);
    assert.equal(result.kind, args.operation);
    assert.equal(result.status, 200);
  }
});

test('a github call never reads the Netlify config and a netlify call never runs GCM', async () => {
  const github = harness({ responses: [{ status: 200, headers: {}, body: '{}' }] });
  await github.run({ service: 'github', operation: 'repo', repository: 'o/r' });
  assert.equal(github.notifications.github, 1);
  assert.equal(github.notifications.netlify, 0);

  const netlify = harness({ responses: [{ status: 200, headers: {}, body: '[]' }] });
  await netlify.run({ service: 'netlify', operation: 'sites' });
  assert.equal(netlify.notifications.netlify, 1);
  assert.equal(netlify.notifications.github, 0);
});
/* ----------------------------------------------------------- validation --- */

test('validation rejects unknown providers, operations, keys and wrong-provider fields', () => {
  invalid({ service: 'gitlab', operation: 'repo' }, 'invalid_service');
  invalid({ service: 'github', operation: 'destroy' }, 'invalid_operation');
  invalid({ service: 'github', operation: 'repo', repository: 'o/r', token: 'x' }, 'unknown_field');
  invalid({ service: 'github', operation: 'repo', repository: 'o/r', siteId: 's1' }, 'field_not_allowed');
  invalid({ service: 'netlify', operation: 'sites', repository: 'o/r' }, 'field_not_allowed');
  invalid({ service: 'github', operation: 'deploy', siteId: 's1' }, 'operation_not_allowed');
  invalid(null, 'invalid_arguments');
  invalid([], 'invalid_arguments');
});

test('validation enforces per-operation required fields', () => {
  invalid({ service: 'github', operation: 'repo' }, 'missing_field');
  invalid({ service: 'github', operation: 'issue', repository: 'o/r' }, 'missing_field');
  invalid({ service: 'github', operation: 'issue_comments', repository: 'o/r' }, 'missing_field');
  invalid({ service: 'github', operation: 'file', repository: 'o/r' }, 'missing_field');
  invalid({ service: 'github', operation: 'compare', repository: 'o/r', base: 'main' }, 'missing_field');
  invalid({ service: 'netlify', operation: 'site' }, 'missing_field');
  invalid({ service: 'netlify', operation: 'deploys' }, 'missing_field');
  invalid({ service: 'netlify', operation: 'deploy', siteId: 's1' }, 'missing_field');
  // The optional-field operations still validate without extras.
  assert.equal(valid({ service: 'netlify', operation: 'sites' }).limit, 30);
});

test('validation bounds every string, id and numeric field', () => {
  invalid({ service: 'github', operation: 'repo', repository: 'noslash' }, 'invalid_repository');
  invalid({ service: 'github', operation: 'repo', repository: 'https://evil.example/o/r' }, 'invalid_repository');
  invalid({ service: 'github', operation: 'repo', repository: 'a/../b' }, 'invalid_repository');
  invalid({ service: 'github', operation: 'repo', repository: 'o/r' , number: 0 }, 'invalid_number');
  invalid({ service: 'github', operation: 'issue', repository: 'o/r', number: -3 }, 'invalid_number');
  invalid({ service: 'github', operation: 'issue', repository: 'o/r', number: 'seven' }, 'invalid_number');
  invalid({ service: 'github', operation: 'repo', repository: 'o/r', limit: 0 }, 'invalid_limit');
  invalid({ service: 'github', operation: 'repo', repository: 'o/r', limit: 101 }, 'invalid_limit');
  invalid({ service: 'netlify', operation: 'site', siteId: 'a/b' }, 'invalid_siteId');
  invalid({ service: 'netlify', operation: 'site', siteId: '../etc' }, 'invalid_siteId');
  invalid({ service: 'netlify', operation: 'deploy', siteId: 's1', deployId: 'a b' }, 'invalid_deployId');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: 'a/b', ref: 'main;rm -rf /' }, 'invalid_ref');
  invalid({ service: 'github', operation: 'compare', repository: 'o/r', base: 'a..b', head: 'dev' }, 'invalid_base');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: 'a/b', ref: 'x'.repeat(201) }, 'invalid_ref');
});

test('path injection and traversal are refused before any URL is built', () => {
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: '/etc/passwd' }, 'invalid_path');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: 'a/../../etc/passwd' }, 'invalid_path');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: 'a/./b' }, 'invalid_path');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: '..\\windows' }, 'invalid_path');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: 'C:/secrets' }, 'invalid_path');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: '' }, 'invalid_path');
  invalid({ service: 'github', operation: 'file', repository: 'o/r', path: 'a/b?x=1' === 'a/b?x=1' ? 'a/b\u0000c' : 'a/b' }, 'invalid_path');
});

test('deniedPathReason refuses environment files, keys, credential stores and binaries', () => {
  for (const value of ['.env', '.env.local', 'config/.env.production', 'keys/id_rsa', 'deploy/id_ed25519', 'server.pem', 'cert.key', 'store.p12', 'secrets/service-account.json', '.npmrc', '.netrc', '.git-credentials', '.ssh/config', '.aws/credentials', 'assets/logo.png', 'bin/tool.exe', 'lib/native.so', 'archive.zip']) {
    assert.ok(deniedPathReason(value), 'expected refusal for ' + value);
  }
  for (const value of ['src/index.js', 'docs/README.md', 'tests/run_all.py', 'app/main.pyc'.replace('.pyc', '.py')]) {
    assert.equal(deniedPathReason(value), null, 'expected allow for ' + value);
  }
});

test('a refused path never reaches the transport', async () => {
  const engine = harness();
  const result = await engine.run({ service: 'github', operation: 'file', repository: 'o/r', path: '.env' });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'path_denied');
  assert.equal(engine.calls.length, 0);
});
/* ----------------------------------------------------------- transport --- */

// A transport whose request records destroy() and answers from a responder.
function inspectingTransport(responder) {
  const record = { destroyed: 0, aborted: 0 };
  const transport = {
    request(options, onResponse) {
      const request = new EventEmitter();
      request.destroy = () => { record.destroyed += 1; };
      request.end = () => {
        const response = responder(options);
        if (response) onResponse(response);
      };
      return request;
    },
  };
  return { transport, record };
}

test('defaultHttpGet refuses a redirect instead of following it off the pinned host', async () => {
  const { transport } = inspectingTransport(() => fakeResponse(302, { location: 'https://evil.example/' }, []));
  await assert.rejects(
    defaultHttpGet({ host: GITHUB_HOST, path: '/x', headers: {}, maxBytes: 1024, timeoutMs: 1000, transport }),
    error => error && error.code === 'redirect_blocked',
  );
});

test('defaultHttpGet aborts a response that crosses the byte ceiling', async () => {
  const big = 'x'.repeat(4096);
  const { transport, record } = inspectingTransport(() => fakeResponse(200, {}, [big, big, big]));
  await assert.rejects(
    defaultHttpGet({ host: GITHUB_HOST, path: '/x', headers: {}, maxBytes: 8192, timeoutMs: 1000, transport }),
    error => error && error.code === 'response_too_large',
  );
  assert.equal(record.destroyed >= 1, true, 'the oversized request must be destroyed');
});

test('defaultHttpGet cleans a finished request: the abort listener is removed', async () => {
  const controller = new AbortController();
  const { transport } = inspectingTransport(() => fakeResponse(200, {}, ['{"ok":true}']));
  const response = await defaultHttpGet({
    host: GITHUB_HOST, path: '/x', headers: {}, maxBytes: 4096, timeoutMs: 1000,
    transport, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'no abort listener may outlive the call');
});

test('defaultHttpGet on an already-aborted signal destroys the request and never leaks a listener', async () => {
  const controller = new AbortController();
  controller.abort();
  const { transport, record } = inspectingTransport(() => fakeResponse(200, {}, ['{}']));
  await assert.rejects(
    defaultHttpGet({
      host: GITHUB_HOST, path: '/x', headers: {}, maxBytes: 4096, timeoutMs: 1000,
      transport, signal: controller.signal,
    }),
    error => error && error.code === 'aborted',
  );
  assert.equal(record.destroyed >= 1, true, 'a pre-aborted request must be torn down');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'the listener is never attached');
});

/* --------------------------------------------------------------- bounds --- */

test('boundText measures UTF-8 bytes, so a multibyte body still honours the 48 KiB ceiling', () => {
  // 40k two-byte characters: 80k UTF-8 bytes, but only 40k JS code units, so a
  // naive `.length` ceiling would have let it through.
  const payload = {
    service: 'github',
    operation: 'issues',
    kind: 'github.issues',
    items: Array.from({ length: 4 }, () => ({ body: '\u00e9'.repeat(10000) })),
  };
  const text = boundText(payload);
  assert.equal(Buffer.byteLength(text, 'utf8') <= DEFAULTS.maxTextBytes, true);
  assert.doesNotThrow(() => JSON.parse(text), 'the bounded text must stay valid JSON');
});

test('boundText drops list items instead of slicing the encoded string', () => {
  const items = Array.from({ length: 64 }, (_, index) => ({ n: index, blob: 'a'.repeat(2000) }));
  const text = boundText({ service: 'github', operation: 'commits', kind: 'github.commits', count: items.length, items });
  assert.equal(Buffer.byteLength(text, 'utf8') <= DEFAULTS.maxTextBytes, true);
  const parsed = JSON.parse(text);
  // The envelope survives; the item array is trimmed, not corrupted mid-object.
  assert.equal(parsed.service, 'github');
  assert.equal(Array.isArray(parsed.items), true);
  assert.equal(parsed.items.length < items.length, true);
  assert.equal(parsed.items[0].n, 0);
});
/* ------------------------------------------------------------- secrets --- */

test('selectNetlifyToken chooses the current user by userId, never the first account', () => {
  const parsed = {
    userId: 'user-b',
    users: {
      'user-a': { auth: { token: 'token-a' } },
      'user-b': { auth: { token: 'token-b' } },
    },
  };
  assert.equal(selectNetlifyToken(parsed), 'token-b');
});

test('selectNetlifyToken fails ambiguous when several accounts carry no current user', () => {
  const parsed = {
    users: {
      'user-a': { auth: { token: 'token-a' } },
      'user-b': { auth: { token: 'token-b' } },
    },
  };
  assert.throws(() => selectNetlifyToken(parsed), error => error.code === 'netlify_token_ambiguous');
});

test('selectNetlifyToken accepts a single account and refuses a tokenless current user', () => {
  assert.equal(selectNetlifyToken({ users: { only: { auth: { token: 'solo' } } } }), 'solo');
  assert.throws(
    () => selectNetlifyToken({ userId: 'user-a', users: { 'user-a': { auth: {} } } }),
    error => error.code === 'netlify_token_unavailable',
  );
});

test('defaultReadNetlifyToken reports a missing config without leaking a path', () => {
  assert.throws(
    () => defaultReadNetlifyToken({ configPath: path.join(os.tmpdir(), 'atlas-no-such-netlify-config.json') }),
    error => error.code === 'netlify_token_unavailable' && !/atlas-no-such/.test(error.message),
  );
});

test('defaultGitCredential never echoes raw git stderr or the child error', async () => {
  const secret = 'ghp_' + 'A'.repeat(36);
  const spawnFake = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    child.kill = () => {};
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('fatal: ' + secret + ' leaked at C:\\Users\\someone\\.gitconfig'));
      child.emit('close', 128);
    });
    return child;
  };
  await assert.rejects(
    defaultGitCredential({ host: 'github.com', spawn: spawnFake }),
    error => error.code === 'credential_failed'
      && !error.message.includes(secret)
      && !/Users|gitconfig|fatal/i.test(error.message),
  );
});

test('defaultGitCredential pins the credential host to github.com', async () => {
  await assert.rejects(
    defaultGitCredential({ host: 'gitlab.com' }),
    error => error.code === 'host_not_pinned',
  );
});
/* ------------------------------------------------------------ run folds --- */

test('runServiceRead refuses an error status and a non-JSON body', async () => {
  const denied = harness({ responses: [{ status: 404, headers: {}, body: '{"message":"Not Found"}' }] });
  const deniedResult = await denied.run({ service: 'github', operation: 'repo', repository: 'o/r' });
  assert.equal(deniedResult.isError, true);
  assert.equal(deniedResult.status, 404);
  assert.equal(JSON.parse(deniedResult.text).error.code, 'http_error');

  const junk = harness({ responses: [{ status: 200, headers: {}, body: '<html>not json</html>' }] });
  const junkResult = await junk.run({ service: 'netlify', operation: 'sites' });
  assert.equal(junkResult.isError, true);
  assert.equal(JSON.parse(junkResult.text).error.code, 'bad_response');
});

test('runServiceRead returns bounded, provider-labelled text for a normal read', async () => {
  const engine = harness({ responses: [{ status: 200, headers: {}, body: JSON.stringify({ full_name: 'o/r', private: true }) }] });
  const result = await engine.run({ service: 'github', operation: 'repo', repository: 'o/r' });
  assert.equal(result.isError, undefined);
  assert.equal(result.provider, 'github');
  assert.equal(result.kind, 'repo');
  assert.equal(result.status, 200);
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.kind, 'github.repository');
  assert.equal(parsed.item.fullName, 'o/r');
  assert.equal(Buffer.byteLength(result.text, 'utf8') <= DEFAULTS.maxTextBytes, true);
  // The Authorization header carries the credential, but the bare token never
  // appears in the returned text.
  assert.match(engine.calls[0].headers.Authorization, /^Bearer /);
  assert.equal(result.text.includes('token-value'), false);
});

test('runServiceRead resolves a caller whose signal is already aborted without touching the transport', async () => {
  const controller = new AbortController();
  controller.abort();
  const engine = harness({ extra: { signal: controller.signal } });
  const result = await engine.run({ service: 'netlify', operation: 'sites' });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'aborted');
  assert.equal(engine.calls.length, 0);
});

test('runServiceRead resolves an abort raised while the request is in flight', async () => {
  const controller = new AbortController();
  let seenSignal = null;
  const httpGet = request => {
    seenSignal = request.signal;
    return new Promise((resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new Error('in-flight abort')), { once: true });
    });
  };
  const pending = runServiceRead({
    arguments: { service: 'netlify', operation: 'sites' },
    httpGet,
    gitCredential: async () => ({ password: 'x' }),
    readNetlifyToken: async () => 'tok',
    signal: controller.signal,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(seenSignal, 'the transport must receive the internal abort signal');
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'aborted');
});

test('sanitizeMessage strips credential shapes from any surfaced detail', () => {
  const bearer = sanitizeMessage('Authorization: Bearer ghp_' + 'A'.repeat(36));
  assert.equal(bearer.includes('ghp_'), false);
  assert.match(bearer, /<redacted>/);
  assert.equal(sanitizeMessage('token=abcdef123456').includes('abcdef123456'), false);
});

/* ============================================== new reads: pull requests === */

test('the read schema exposes the pull-request review operations but no write verb', () => {
  for (const operation of ['pull_requests', 'pull_request', 'pull_request_checks']) {
    assert.equal(serviceSchema.properties.operation.enum.includes(operation), true, operation);
  }
  assert.equal(serviceSchema.properties.operation.enum.includes('pull_request_create'), false);
});

test('runServiceRead resolves a pull-request head sha when ref is omitted (two bounded GETs)', async () => {
  const engine = harness({
    responses: [
      { status: 200, headers: {}, body: JSON.stringify({ number: 7, head: { sha: HEAD_SHA, ref: 'feat' } }) },
      { status: 200, headers: {}, body: JSON.stringify({ total_count: 1, check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }) },
    ],
  });
  const result = await engine.run({ service: 'github', operation: 'pull_request_checks', repository: 'o/r', number: 7 });
  assert.equal(engine.calls.length, 2);
  assert.equal(engine.calls[0].path, '/repos/o/r/pulls/7');
  assert.equal(engine.calls[1].path, '/repos/o/r/commits/' + HEAD_SHA + '/check-runs?per_page=30');
  assert.equal(engine.calls[1].method, 'GET');
  assert.equal(result.isError, undefined);
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.kind, 'github.pull_request_checks');
  assert.equal(parsed.item.totalCount, 1);
  assert.equal(parsed.item.checkRuns[0].conclusion, 'success');
});

test('pull-request reads sanitize the fields an orchestrator reviews before merge', async () => {
  const payload = {
    number: 12,
    title: 'Harden writes',
    state: 'open',
    draft: false,
    merged: false,
    html_url: 'https://github.com/o/r/pull/12',
    head: { ref: 'feat/writes', sha: HEAD_SHA },
    base: { ref: 'main', sha: 'b'.repeat(40) },
    user: { login: 'octocat' },
    mergeable_state: 'clean',
  };
  const engine = harness({ responses: [{ status: 200, headers: {}, body: JSON.stringify(payload) }] });
  const result = await engine.run({ service: 'github', operation: 'pull_request', repository: 'o/r', number: 12 });
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.kind, 'github.pull_request');
  assert.equal(parsed.item.number, 12);
  assert.equal(parsed.item.head.sha, HEAD_SHA);
  assert.equal(parsed.item.url, 'https://github.com/o/r/pull/12');
  assert.equal(parsed.item.mergeableState, 'clean');
});

test('a head-sha resolution failure is a read error, never a checks request', async () => {
  const engine = harness({ responses: [{ status: 404, headers: {}, body: '{"message":"Not Found"}' }] });
  const result = await engine.run({ service: 'github', operation: 'pull_request_checks', repository: 'o/r', number: 999 });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'pull_request_unavailable');
  assert.equal(engine.calls.length, 1, 'the checks GET must not run after a failed resolution');
});

/* =================================================== writes: contract === */

function validWrite(args) {
  const outcome = validateServiceWriteArgs(args);
  assert.equal(outcome.ok, true, 'expected valid write args: ' + JSON.stringify(outcome));
  return outcome.value;
}

function invalidWrite(args, code) {
  const outcome = validateServiceWriteArgs(args);
  assert.equal(outcome.ok, false, 'expected invalid write args: ' + JSON.stringify(outcome));
  assert.equal(outcome.error.code, code);
  return outcome.error;
}

/*
 * A recording harness for runServiceWrite. It counts credential lookups and
 * records the exact method/path/body handed to the transport seam.
 */
function writeHarness(options = {}) {
  const calls = [];
  const queue = (options.responses || []).slice();
  const notifications = { github: 0, netlify: 0 };
  const httpWrite = async request => {
    calls.push(request);
    const next = queue.length > 0 ? queue.shift() : { status: 200, headers: {}, body: '{}' };
    if (next instanceof Error) throw next;
    return next;
  };
  const gitCredential = async () => { notifications.github += 1; return { username: 'probe', password: 'token-value' }; };
  const readNetlifyToken = async () => { notifications.netlify += 1; return 'netlify-token-value'; };
  return {
    calls,
    notifications,
    httpWrite,
    gitCredential,
    readNetlifyToken,
    run: (args, extra = {}) => runServiceWrite(Object.assign({
      arguments: args,
      approved: true,
      httpWrite,
      gitCredential,
      readNetlifyToken,
    }, options.extra || {}, extra)),
  };
}

test('serviceWriteSchema is a tiny gated write surface', () => {
  assert.equal(TOOL_WRITE_NAME, 'service_write');
  assert.equal(serviceWriteSchema.title, 'service_write');
  assert.equal(serviceWriteSchema.additionalProperties, false);
  assert.deepEqual(serviceWriteSchema.required, ['service', 'operation', 'operationId']);
  assert.deepEqual(serviceWriteSchema.properties.operation.enum, ['pull_request_create', 'pull_request_update', 'pull_request_merge', 'build_create']);
  assert.deepEqual(serviceWriteSchema.properties.merge_method.enum, ['merge', 'squash', 'rebase']);
  // No delete, secret, settings, protection or admin verb is reachable.
  for (const operation of serviceWriteSchema.properties.operation.enum) {
    assert.equal(/delete|secret|setting|protect|admin|upload|deploy(?!\b.*build)/i.test(operation), false, operation);
  }
});

test('write validation rejects unknown and forbidden fields, including a smuggled approved', () => {
  const base = { service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' };
  invalidWrite(Object.assign({}, base, { approved: true }), 'unknown_field');
  invalidWrite(Object.assign({}, base, { admin: true }), 'unknown_field');
  invalidWrite(Object.assign({}, base, { bypass: true }), 'unknown_field');
  invalidWrite(Object.assign({}, base, { method: 'DELETE' }), 'unknown_field');
  invalidWrite(Object.assign({}, base, { url: 'https://evil.example/' }), 'unknown_field');
  invalidWrite(Object.assign({}, base, { merge_method: 'merge' }), 'field_not_allowed');
  invalidWrite({ service: 'github', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1' }, 'operation_not_allowed');
  invalidWrite({ service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, repository: 'o/r' }, 'field_not_allowed');
  invalidWrite(Object.assign({}, base, { operationId: 'not-a-uuid' }), 'invalid_operationId');
  const noId = Object.assign({}, base); delete noId.operationId;
  invalidWrite(noId, 'invalid_operationId');
});

test('write validation enforces required fields, sha shape, merge method and update shape', () => {
  const create = { service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' };
  assert.equal(validWrite(create).operationId, OPERATION_ID);

  invalidWrite({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r' }, 'missing_field');
  invalidWrite({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7 }, 'missing_field');
  invalidWrite({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: 'abc' }, 'invalid_sha');
  invalidWrite({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA, merge_method: 'fast-forward' }, 'invalid_merge_method');
  // Update needs at least one real change.
  invalidWrite({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7 }, 'missing_field');
  // `draft` is not an official PATCH field: it is create-only.
  assert.equal(validWrite({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, title: 'new' }).title, 'new');
  invalidWrite({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, draft: true }, 'field_not_allowed');
  invalidWrite({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, draft: false, title: 't' }, 'field_not_allowed');
  assert.equal(validWrite({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't', draft: true }).draft, true);
  invalidWrite({ service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1', clear_cache: 'yes' }, 'invalid_clear_cache');
});

test('every write plans a fixed method, a pinned path and a body without the operationId', () => {
  const cases = [
    [
      { service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't', body: 'b', draft: true },
      'POST', GITHUB_HOST, '/repos/o/r/pulls', { title: 't', head: 'feat', base: 'main', body: 'b', draft: true },
    ],
    [
      { service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, title: 'new' },
      'PATCH', GITHUB_HOST, '/repos/o/r/pulls/7', { title: 'new' },
    ],
    [
      { service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA, merge_method: 'squash' },
      'PUT', GITHUB_HOST, '/repos/o/r/pulls/7/merge', { sha: HEAD_SHA, merge_method: 'squash' },
    ],
    [
      { service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1', clear_cache: true },
      // clear_cache is an official QUERY parameter, not a body field.
      'POST', NETLIFY_HOST, '/api/v1/sites/s1/builds?clear_cache=true', {},
    ],
    [
      { service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1' },
      'POST', NETLIFY_HOST, '/api/v1/sites/s1/builds', {},
    ],
  ];
  for (const [args, method, host, expectedPath, expectedBody] of cases) {
    const plan = planWriteRequest(validWrite(args));
    assert.equal(plan.method, method, JSON.stringify(args));
    assert.equal(plan.host, host, JSON.stringify(args));
    assert.equal(plan.path, expectedPath, JSON.stringify(args));
    assert.deepEqual(JSON.parse(plan.body), expectedBody, JSON.stringify(args));
    assert.equal(plan.path.includes('://'), false);
    assert.equal(/operationId|approved/.test(plan.body), false, 'neither the id nor the approval may reach the provider');
  }
});

test('clear_cache serializes to an exact query value and is never sent in the body', () => {
  const cases = [
    [true, '/api/v1/sites/s1/builds?clear_cache=true'],
    [false, '/api/v1/sites/s1/builds?clear_cache=false'],
    [undefined, '/api/v1/sites/s1/builds'],
  ];
  for (const [clearCache, expectedPath] of cases) {
    const args = { service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1' };
    if (clearCache !== undefined) args.clear_cache = clearCache;
    const plan = planWriteRequest(validWrite(args));
    assert.equal(plan.path, expectedPath);
    assert.deepEqual(JSON.parse(plan.body), {}, 'the body must not carry clear_cache');
    assert.match(plan.approvalNote, /default production build/);
  }
});

test('pull_request_merge omits unsupported optional fields and only sends the official ones', () => {
  const plan = planWriteRequest(validWrite({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA }));
  assert.deepEqual(JSON.parse(plan.body), { sha: HEAD_SHA });
});

/* ==================================================== writes: gating === */

test('runServiceWrite refuses without trusted approval before any credential or network', async () => {
  const engine = writeHarness();
  const result = await runServiceWrite({
    arguments: { service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' },
    httpWrite: engine.httpWrite,
    gitCredential: engine.gitCredential,
    readNetlifyToken: engine.readNetlifyToken,
  });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'approval_required');
  assert.equal(engine.calls.length, 0);
  assert.equal(engine.notifications.github, 0);
  assert.equal(engine.notifications.netlify, 0);
});

test('runServiceWrite rejects invalid arguments before any credential or network', async () => {
  const engine = writeHarness();
  const result = await engine.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't', approved: true });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'unknown_field');
  assert.equal(engine.calls.length, 0);
});

/* =================================================== writes: execution == */

test('runServiceWrite issues exactly one exact-method request and confirms the pull request', async () => {
  const engine = writeHarness({
    responses: [{ status: 201, headers: {}, body: JSON.stringify({ number: 9, html_url: 'https://github.com/o/r/pull/9', state: 'open', draft: true, head: { sha: HEAD_SHA, ref: 'feat' } }) }],
  });
  const result = await engine.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' });
  assert.equal(engine.calls.length, 1, 'a write is never retried');
  assert.equal(engine.calls[0].method, 'POST');
  assert.equal(engine.calls[0].host, GITHUB_HOST);
  assert.equal(engine.calls[0].path, '/repos/o/r/pulls');
  assert.deepEqual(JSON.parse(engine.calls[0].body), { title: 't', head: 'feat', base: 'main' });
  assert.match(engine.calls[0].headers.Authorization, /^Bearer /);
  assert.equal(result.isError, undefined);
  assert.equal(result.operationId, OPERATION_ID);
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.kind, 'github.pull_request');
  assert.equal(parsed.item.number, 9);
  assert.equal(parsed.item.headSha, HEAD_SHA);
  assert.equal(parsed.item.url, 'https://github.com/o/r/pull/9');
  assert.equal(result.text.includes('token-value'), false);
});

test('runServiceWrite triggers a Netlify build with clear_cache and surfaces the deploy URL', async () => {
  const engine = writeHarness({
    responses: [{ status: 201, headers: {}, body: JSON.stringify({ id: 'b1', deploy_id: 'd1', done: false, sha: HEAD_SHA, ssl_url: 'https://site.netlify.app' }) }],
  });
  const result = await engine.run({ service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1', clear_cache: true });
  assert.equal(engine.notifications.netlify, 1);
  assert.equal(engine.notifications.github, 0);
  assert.equal(engine.calls[0].method, 'POST');
  assert.equal(engine.calls[0].path, '/api/v1/sites/s1/builds?clear_cache=true');
  assert.deepEqual(JSON.parse(engine.calls[0].body), {});
  assert.equal(result.approvalNote, 'default production build (branch omitted, clear_cache query)');
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.kind, 'netlify.build');
  assert.equal(parsed.item.id, 'b1');
  assert.equal(parsed.item.deployId, 'd1');
  assert.equal(parsed.item.deployUrl, 'https://site.netlify.app');
  assert.equal(parsed.item.production, true);
  assert.match(parsed.note, /default production build/);
});

test('a 2xx merge with merged:false is a failure, and merged:true is a completion', async () => {
  const notMerged = writeHarness({ responses: [{ status: 200, headers: {}, body: JSON.stringify({ merged: false, message: 'Pull Request is not mergeable' }) }] });
  const failure = await notMerged.run({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA });
  assert.equal(failure.isError, true);
  assert.equal(failure.outcomeUnknown, false, 'a definite "not mergeable" is not an unknown outcome');
  assert.equal(JSON.parse(failure.text).error.code, 'merge_not_completed');

  const merged = writeHarness({ responses: [{ status: 200, headers: {}, body: JSON.stringify({ merged: true, sha: HEAD_SHA }) }] });
  const success = await merged.run({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA });
  assert.equal(success.isError, undefined);
  const plan = JSON.parse(merged.calls[0].body);
  assert.equal(plan.sha, HEAD_SHA, 'the expected head sha guard is always sent');
  assert.equal(JSON.parse(success.text).item.merged, true);
});

test('a wrong expected sha (409) is a definitive failure, not an unknown outcome', async () => {
  const engine = writeHarness({ responses: [{ status: 409, headers: {}, body: '{"message":"Head branch was modified"}' }] });
  const result = await engine.run({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: 'c'.repeat(40) });
  assert.equal(result.isError, true);
  assert.equal(result.outcomeUnknown, false);
  assert.equal(result.status, 409);
  assert.equal(JSON.parse(result.text).error.code, 'http_error');
});

test('a lost/timed-out/5xx write reports an unknown outcome, one attempt only', async () => {
  const thrown = writeHarness({ responses: [new Error('socket hang up')] });
  const lost = await thrown.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' });
  assert.equal(lost.isError, true);
  assert.equal(lost.outcomeUnknown, true);
  assert.equal(JSON.parse(lost.text).error.code, 'write_outcome_unknown');
  assert.match(JSON.parse(lost.text).error.message, /remote state/i);
  assert.equal(thrown.calls.length, 1);

  const fivexx = writeHarness({ responses: [{ status: 502, headers: {}, body: 'bad gateway' }] });
  const server = await fivexx.run({ service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1' });
  assert.equal(server.outcomeUnknown, true);
  assert.equal(JSON.parse(server.text).error.code, 'write_outcome_unknown');
  assert.equal(fivexx.calls.length, 1);
});

test('a 2xx write with an unreadable body is unknown, not an assumed success', async () => {
  const engine = writeHarness({ responses: [{ status: 200, headers: {}, body: '<html>not json</html>' }] });
  const result = await engine.run({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, title: 'new' });
  assert.equal(result.outcomeUnknown, true);
  assert.equal(JSON.parse(result.text).error.code, 'write_outcome_unknown');
});

test('a write aborted mid-flight reports an unknown outcome', async () => {
  const controller = new AbortController();
  const httpWrite = request => new Promise((resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error('in-flight abort')), { once: true });
  });
  const pending = runServiceWrite({
    arguments: { service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' },
    approved: true,
    httpWrite,
    gitCredential: async () => ({ password: 'x' }),
    readNetlifyToken: async () => 'tok',
    signal: controller.signal,
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const result = await pending;
  assert.equal(result.outcomeUnknown, true);
  assert.equal(JSON.parse(result.text).error.code, 'write_outcome_unknown');
});

test('a write error message is redacted and never echoes the credential', async () => {
  const engine = writeHarness({ responses: [new Error('Authorization: Bearer ghp_' + 'A'.repeat(36) + ' leaked')] });
  const result = await engine.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' });
  assert.equal(result.text.includes('ghp_'), false);
  assert.match(result.text, /<redacted>/);
});

/* =================================================== writes: transport === */

test('defaultHttpSend sends the body and refuses a redirect instead of following it', async () => {
  const seen = [];
  const { transport } = inspectingTransport(options => {
    seen.push(options);
    return fakeResponse(302, { location: 'https://evil.example/' }, []);
  });
  await assert.rejects(
    defaultHttpSend({ host: GITHUB_HOST, path: '/x', method: 'POST', body: '{"a":1}', headers: {}, maxBytes: 1024, timeoutMs: 1000, transport }),
    error => error && error.code === 'redirect_blocked',
  );
  assert.equal(seen[0].method, 'POST');
});

test('defaultHttpSend cleans a finished write: the abort listener is removed', async () => {
  const controller = new AbortController();
  const { transport } = inspectingTransport(() => fakeResponse(201, {}, ['{"ok":true}']));
  const response = await defaultHttpSend({
    host: GITHUB_HOST, path: '/x', method: 'POST', body: '{}', headers: {}, maxBytes: 4096, timeoutMs: 1000,
    transport, signal: controller.signal,
  });
  assert.equal(response.status, 201);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'no abort listener may outlive the write');
});

/* ================================= corrections: update draft + ack + guards === */

test('a draft-only pull_request_update refuses before any credential or network', async () => {
  const engine = writeHarness();
  const result = await engine.run({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, draft: true });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'field_not_allowed');
  assert.equal(engine.calls.length, 0);
  assert.equal(engine.notifications.github, 0);
});

test('an update body never carries draft, only official PATCH fields', () => {
  const plan = planWriteRequest(validWrite({ service: 'github', operation: 'pull_request_update', operationId: OPERATION_ID, repository: 'o/r', number: 7, title: 't', body: 'b', base: 'main' }));
  assert.equal(plan.method, 'PATCH');
  assert.deepEqual(JSON.parse(plan.body), { title: 't', body: 'b', base: 'main' });
  assert.equal(/draft/.test(plan.body), false);
});

test('a 2xx without an operation-specific acknowledgement is unknown, never a fake success', async () => {
  const shapes = [
    ['null body', 'null'],
    ['array body', '[]'],
    ['empty object', '{}'],
    ['object without head sha', JSON.stringify({ number: 3, html_url: 'https://github.com/o/r/pull/3' })],
  ];
  for (const [label, body] of shapes) {
    const engine = writeHarness({ responses: [{ status: 201, headers: {}, body }] });
    const result = await engine.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' });
    assert.equal(result.isError, true, label);
    assert.equal(result.outcomeUnknown, true, label);
    assert.equal(JSON.parse(result.text).error.code, 'write_outcome_unknown', label);
  }
});

test('a 2xx build without an id and a 2xx merge without a clear result are unknown', async () => {
  const build = writeHarness({ responses: [{ status: 201, headers: {}, body: '{}' }] });
  const buildResult = await build.run({ service: 'netlify', operation: 'build_create', operationId: OPERATION_ID, siteId: 's1' });
  assert.equal(buildResult.outcomeUnknown, true);
  assert.equal(JSON.parse(buildResult.text).error.code, 'write_outcome_unknown');

  const merge = writeHarness({ responses: [{ status: 200, headers: {}, body: '{}' }] });
  const mergeResult = await merge.run({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA });
  assert.equal(mergeResult.outcomeUnknown, true);
  assert.equal(JSON.parse(mergeResult.text).error.code, 'write_outcome_unknown');

  const noSha = writeHarness({ responses: [{ status: 200, headers: {}, body: JSON.stringify({ merged: true }) }] });
  const noShaResult = await noSha.run({ service: 'github', operation: 'pull_request_merge', operationId: OPERATION_ID, repository: 'o/r', number: 7, sha: HEAD_SHA });
  assert.equal(noShaResult.outcomeUnknown, true);
});

test('tool arguments cannot exfiltrate headers and the outbound headers are the fixed set', async () => {
  // A header-shaped argument is an unknown field and never reaches the request.
  const rejected = writeHarness();
  const result = await rejected.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't', headers: { 'X-Evil': '1' } });
  assert.equal(JSON.parse(result.text).error.code, 'unknown_field');
  assert.equal(rejected.calls.length, 0);

  const engine = writeHarness({ responses: [{ status: 201, headers: {}, body: JSON.stringify({ number: 1, html_url: 'https://github.com/o/r/pull/1', head: { sha: HEAD_SHA } }) }] });
  await engine.run({ service: 'github', operation: 'pull_request_create', operationId: OPERATION_ID, repository: 'o/r', head: 'feat', base: 'main', title: 't' });
  assert.deepEqual(
    Object.keys(engine.calls[0].headers).sort(),
    ['Accept', 'Authorization', 'Content-Length', 'Content-Type', 'User-Agent', 'X-GitHub-Api-Version'],
  );
});

test('the exported defaultHttpSend validates host, method and path itself', async () => {
  const { transport } = inspectingTransport(() => fakeResponse(200, {}, ['{}']));
  const base = { path: '/x', body: '{}', headers: {}, maxBytes: 1024, timeoutMs: 1000, transport };
  await assert.rejects(defaultHttpSend(Object.assign({}, base, { host: 'evil.example', method: 'POST' })), error => error.code === 'host_not_pinned');
  await assert.rejects(defaultHttpSend(Object.assign({}, base, { host: GITHUB_HOST, method: 'GET' })), error => error.code === 'bad_method');
  await assert.rejects(defaultHttpSend(Object.assign({}, base, { host: GITHUB_HOST, method: 'DELETE' })), error => error.code === 'bad_method');
  await assert.rejects(defaultHttpSend(Object.assign({}, base, { host: GITHUB_HOST, method: 'POST', path: '//evil.example/x' })), error => error.code === 'bad_path');
  await assert.rejects(defaultHttpSend(Object.assign({}, base, { host: GITHUB_HOST, method: 'POST', path: '/a\\b' })), error => error.code === 'bad_path');
  await assert.rejects(defaultHttpSend(Object.assign({}, base, { host: GITHUB_HOST, method: 'POST', path: 'https://evil.example/x' })), error => error.code === 'bad_path');
});
