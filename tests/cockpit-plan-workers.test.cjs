'use strict';
// Hermetic suite for the read-only plan workers. Every case injects its own `request` seam, so the
// suite never contacts DeepSeek and never spends a token: the seam returns scripted completions and
// the assertions inspect both the returned record and the exact requests the engine made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  runFlashInspection,
  MODEL,
  PROVIDER,
  ENDPOINT,
  REASONING_EFFORT,
  MAX_TOKENS,
  RETRY_MAX_TOKENS,
  VERIFIED_EVIDENCE_BYTE_LIMIT,
  WORKTREE_TOOL_NAME,
  MAX_TOOL_ITERATIONS,
  MAX_TOOL_CALLS_PER_TURN,
  RUN_TIMEOUT_MS,
  BYTE_LIMIT,
  SEARCH_MAX_FILES,
  TOOL_DEFINITIONS,
  EXCLUDED_DIRS,
  SOURCE_EXTENSIONS,
  BANNED_BASENAMES,
  TOOLING_SOURCE_ALLOWLIST,
  looksLikeToolMarkup,
  renderVerifiedEvidence,
} = require('../src/workers/cockpit-plan-workers.cjs');

const KEY_SENTINEL = 'sk-plan-suite-secret-never-sent';

/** A throwaway worktree on disk; the caller removes it with the returned root. */
function makeWorktree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plan-workers-'));
  const write = (relative, content) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, write };
}

/** A scripted transport seam recording every descriptor the engine sent. */
function scripted(responses) {
  const calls = [];
  const fn = async descriptor => {
    calls.push(descriptor);
    const entry = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof entry === 'function' ? entry(descriptor, calls.length) : entry;
  };
  fn.calls = calls;
  return fn;
}

const toolCall = (name, args, id = 'call_1') => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});

const completion = (message, usage, model = MODEL) => ({
  statusCode: 200,
  body: { model, choices: [{ index: 0, message }], usage },
});

const final = (content, usage) => completion({ role: 'assistant', content, tool_calls: [] }, usage);
const wantsTool = (name, args, usage, id) => completion(
  { role: 'assistant', content: '', tool_calls: [toolCall(name, args, id)] }, usage);
// A completion that also pins `finish_reason`, so a truncated turn can be asserted.
const completionR = (message, usage, finishReason) => ({
  statusCode: 200,
  body: { model: MODEL, choices: [{ index: 0, message, finish_reason: finishReason }], usage },
});
test('exposes one pinned endpoint and four read-only model tools', () => {
  assert.equal(ENDPOINT, 'https://api.deepseek.com/chat/completions');
  assert.equal(MODEL, 'deepseek-flash');
  assert.equal(PROVIDER, 'deepseek');
  assert.equal(REASONING_EFFORT, 'low');
  const names = TOOL_DEFINITIONS.map(tool => tool.function.name).sort();
  assert.deepEqual(names, ['artifact_inspect', 'read_file', 'search_code', WORKTREE_TOOL_NAME]);
  for (const tool of TOOL_DEFINITIONS) assert.equal(tool.type, 'function');
});

test('refuses a missing prompt or a worktree that is not a directory', async () => {
  const request = scripted([final('never reached')]);
  const noPrompt = await runFlashInspection({ prompt: '   ', worktree: os.tmpdir(), request, apiKey: KEY_SENTINEL });
  assert.equal(noPrompt.status, 'error');
  assert.equal(noPrompt.kind, 'prompt_required');
  assert.equal(noPrompt.model, MODEL);
  assert.equal(noPrompt.provider, PROVIDER);
  assert.deepEqual(request.calls, [], 'no request is made for an invalid prompt');

  const noRoot = await runFlashInspection({ prompt: 'inspect', worktree: path.join(os.tmpdir(), 'does-not-exist-xyz'), request, apiKey: KEY_SENTINEL });
  assert.equal(noRoot.kind, 'worktree_invalid');

  // The runner falls back to DEEPSEEK_API_KEY from the environment; a developer
  // machine with a real key set would otherwise turn this into a live request.
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const noKey = await runFlashInspection({ prompt: 'inspect', worktree: os.tmpdir() });
    assert.equal(noKey.kind, 'no_credentials');
  } finally {
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
  }
});

test('runs a real search-then-read analysis and reports the final text', async () => {
  const { root, write } = makeWorktree(test);
  write('src/app.js', ['// header', 'const marker = "NEEDLE_ALPHA";', 'module.exports = marker;', ''].join('\n'));
  write('docs/readme.md', 'NEEDLE_ALPHA is documented here.\n');

  const events = [];
  const request = scripted([
    wantsTool('search_code', { query: 'NEEDLE_ALPHA' }, { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 5 }),
    descriptor => {
      // The second turn must carry the first turn's search result back to the model.
      const results = descriptor.body.messages.filter(message => message.role === 'tool');
      assert.equal(results.length, 1);
      assert.match(results[0].content, /src\/app\.js:2:/);
      return wantsTool('read_file', { path: 'src/app.js', startLine: 1, maxLines: 5 }, { input_tokens: 10, output_tokens: 4 });
    },
    descriptor => {
      const results = descriptor.body.messages.filter(message => message.role === 'tool');
      assert.equal(results.length, 2);
      assert.match(results[1].content, /NEEDLE_ALPHA/);
      return final('The marker NEEDLE_ALPHA is defined in src/app.js:2.', { input_tokens: 7, output_tokens: 3 });
    },
  ]);

  const result = await runFlashInspection({
    prompt: 'Where is NEEDLE_ALPHA defined?',
    worktree: root,
    request,
    apiKey: KEY_SENTINEL,
    onEvent: event => events.push(event),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.kind, null);
  assert.equal(result.model, MODEL);
  assert.equal(result.provider, PROVIDER);
  assert.match(result.text, /NEEDLE_ALPHA/);

  // Every request pins the endpoint, the model, the low effort and a non-streaming JSON body.
  assert.equal(request.calls.length, 3);
  for (const call of request.calls) {
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.body.model, 'deepseek-flash');
    assert.equal(call.body.reasoning_effort, 'low');
    assert.equal(call.body.stream, false);
    assert.equal(call.body.max_tokens, MAX_TOKENS);
    assert.equal(call.headers.authorization, `Bearer ${KEY_SENTINEL}`);
    assert.ok(call.timeoutMs > 0 && call.timeoutMs <= RUN_TIMEOUT_MS);
  }
  assert.deepEqual(request.calls[0].body.tools, TOOL_DEFINITIONS);
  assert.equal(request.calls[0].body.tool_choice, 'auto');

  // Tool events name the tool and describe the outcome, and thinking events mark each pass.
  const toolEvents = events.filter(event => event.phase === 'tool');
  assert.deepEqual(toolEvents.map(event => event.name), ['search_code', 'read_file']);
  for (const event of toolEvents) {
    assert.equal(event.status, 'ok');
    assert.equal(event.model, MODEL);
    assert.equal(event.provider, PROVIDER);
    assert.deepEqual(Object.keys(event).sort(),
      ['model', 'name', 'phase', 'provider', 'status', 'summary'].sort());
    assert.ok(!event.summary.includes('\n'));
    assert.ok(event.summary.length <= 200);
  }
  assert.ok(events.some(event => event.phase === 'thinking'));
  // The credential never leaks into any event payload.
  assert.ok(!JSON.stringify(events).includes(KEY_SENTINEL));
  assert.ok(!result.text.includes(KEY_SENTINEL));
});

test('accumulates actual token usage and never invents a zero for a missing count', async () => {
  const { root } = makeWorktree(test);
  const withUsage = scripted([
    wantsTool('search_code', { query: 'x' }, { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 5 }),
    final('done', { input_tokens: 10, output_tokens: 4 }),
  ]);
  const accumulated = await runFlashInspection({ prompt: 'inspect', worktree: root, request: withUsage, apiKey: KEY_SENTINEL });
  assert.deepEqual(accumulated.usage, { input: 110, output: 24, cached: 5 });

  const withoutUsage = scripted([final('done')]);
  const bare = await runFlashInspection({ prompt: 'inspect', worktree: root, request: withoutUsage, apiKey: KEY_SENTINEL });
  assert.equal(bare.usage, null, 'a provider that reports nothing yields null, never a fake zero');
});

test('never searches or reads excluded, banned or non-source paths', async () => {
  const { root, write } = makeWorktree(test);
  write('src/real.js', 'const value = "VISIBLE_MARK";\n');
  write('node_modules/pkg/index.js', 'const value = "VISIBLE_MARK";\n');
  write('.env', 'SECRET_VALUE=VISIBLE_MARK\n');
  write('config/credentials.json', '{"token":"VISIBLE_MARK"}\n');
  write('data/agent_config.json', '{"note":"VISIBLE_MARK"}\n');
  write('assets/logo.png', 'VISIBLE_MARK'); // non-source extension
  write('runtime/state.json', '{"note":"VISIBLE_MARK"}\n');
  write('.handoff-runtime/notes.md', 'VISIBLE_MARK\n');

  const request = scripted([
    wantsTool('search_code', { query: 'VISIBLE_MARK' }, null),
    descriptor => {
      const results = descriptor.body.messages.filter(message => message.role === 'tool');
      const text = results[0].content;
      assert.match(text, /src\/real\.js:1:/);
      assert.ok(!text.includes('node_modules'), 'dependency tree is not searched');
      assert.ok(!text.includes('.env'), 'a dotenv file is not searched');
      assert.ok(!text.includes('credentials'), 'a credentials file is not searched');
      assert.ok(!text.includes('agent_config'), 'the runtime agent config is not searched');
      assert.ok(!text.includes('runtime/'), 'the runtime state root is not searched');
      return final('only src/real.js matched', null);
    },
  ]);
  const result = await runFlashInspection({ prompt: 'search', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed');

  // Direct reads of each banned path are refused with a coded error result, not content.
  for (const banned of ['src/../.env', 'data/agent_config.json', 'config/credentials.json', 'node_modules/pkg/index.js', 'assets/logo.png']) {
    const readRequest = scripted([
      wantsTool('read_file', { path: banned }, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /);
        assert.ok(!tool.content.includes('VISIBLE_MARK'));
        return final('refused', null);
      },
    ]);
    const refused = await runFlashInspection({ prompt: 'read', worktree: root, request: readRequest, apiKey: KEY_SENTINEL });
    assert.equal(refused.status, 'completed');
  }
});

test('hides private assistant, dashboard-build and credential files while keeping ordinary source', async () => {
  // The directory and extension boundary is asserted directly, so a rename of the exported sets
  // cannot quietly re-admit a private tree without failing here.
  for (const dir of ['.dashboard-build', '.codex', '.claude', '.agents']) {
    assert.ok(EXCLUDED_DIRS.has(dir), `${dir} stays excluded`);
  }
  assert.ok(!SOURCE_EXTENSIONS.has('.npmrc'), 'the package-registry token extension is not source');
  for (const name of ['.npmrc', '.netrc', '_netrc', '.git-credentials', '.pgpass', '.htpasswd',
    'kubeconfig', 'service-account.json', 'service_account.json']) {
    assert.ok(BANNED_BASENAMES.has(name), `${name} is refused by name`);
  }

  const { root, write } = makeWorktree(test);
  const PRIVATE_MARK = 'PRIVATE_MARK_NEVER_SENT';
  // Ordinary source and docs stay readable, including the two the parent smoke relies on.
  write('src/keep.js', `const marker = "${PRIVATE_MARK}";\n`);
  write('docs/keep.md', `${PRIVATE_MARK} is documented here.\n`);
  write('AGENTS.md', `# Guide\n${PRIVATE_MARK}\n`);
  write('package.json', `{\n  "note": "${PRIVATE_MARK}"\n}\n`);
  // Private prompt/test logs an assistant runtime left behind.
  write('.dashboard-build/operations-reconnect.test.cjs', `// ${PRIVATE_MARK}\n`);
  write('.dashboard-build/prompt.txt', `${PRIVATE_MARK}\n`);
  write('.codex/config.toml', `note = "${PRIVATE_MARK}"\n`);
  write('.claude/settings.json', `{"note":"${PRIVATE_MARK}"}\n`);
  write('.agents/skills/thing/SKILL.md', `${PRIVATE_MARK}\n`);
  // Credential-shaped basenames the extension allowlist would otherwise admit.
  write('.npmrc', `//registry.example/:_authToken=${PRIVATE_MARK}\n`);
  write('nested/deploy.npmrc', `token=${PRIVATE_MARK}\n`);
  write('.netrc', `machine example login u password ${PRIVATE_MARK}\n`);
  write('_netrc', `machine example password ${PRIVATE_MARK}\n`);
  write('.git-credentials', `https://u:${PRIVATE_MARK}@example.com\n`);
  write('.pgpass', `host:5432:db:user:${PRIVATE_MARK}\n`);
  write('.htpasswd', `user:${PRIVATE_MARK}\n`);
  write('kubeconfig', `password: ${PRIVATE_MARK}\n`);
  write('service-account.json', `{"private_key":"${PRIVATE_MARK}"}\n`);
  write('service_account.json', `{"private_key":"${PRIVATE_MARK}"}\n`);

  const exposed = ['src/keep.js', 'docs/keep.md', 'AGENTS.md', 'package.json'];
  const hidden = [
    '.dashboard-build/operations-reconnect.test.cjs', '.dashboard-build/prompt.txt',
    '.codex/config.toml', '.claude/settings.json', '.agents/skills/thing/SKILL.md',
    '.npmrc', 'nested/deploy.npmrc', '.netrc', '_netrc', '.git-credentials', '.pgpass',
    '.htpasswd', 'kubeconfig', 'service-account.json', 'service_account.json',
  ];
  for (const relative of hidden) {
    assert.ok(fs.existsSync(path.join(root, relative)), `${relative} was written for the probe`);
  }

  const request = scripted([
    wantsTool('search_code', { query: PRIVATE_MARK }, null),
    descriptor => {
      const text = descriptor.body.messages.filter(message => message.role === 'tool')[0].content;
      for (const relative of exposed) {
        assert.match(text, new RegExp(relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      }
      for (const relative of hidden) {
        assert.ok(!text.includes(relative), `${relative} is not searched`);
      }
      return final('only the ordinary files matched', null);
    },
  ]);
  const searched = await runFlashInspection({ prompt: 'search', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(searched.status, 'completed');

  // A direct read is refused for each private path with a coded error, never with its content.
  for (const relative of hidden) {
    const readRequest = scripted([
      wantsTool('read_file', { path: relative }, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /, `${relative} is refused`);
        assert.ok(!tool.content.includes(PRIVATE_MARK), `${relative} never returns its content`);
        return final('refused', null);
      },
    ]);
    const refused = await runFlashInspection({ prompt: 'read', worktree: root, request: readRequest, apiKey: KEY_SENTINEL });
    assert.equal(refused.status, 'completed');
  }
});

test('rejects absolute paths and traversal before any file touches the model', async () => {
  const { root, write } = makeWorktree(test);
  const outside = path.join(root, '..', `outside-${Date.now()}.js`);
  write('src/inside.js', 'const inside = true;\n');
  fs.writeFileSync(outside, 'const leaked = "OUTSIDE_MARK";\n');
  test.after(() => fs.rmSync(outside, { force: true }));

  const attempts = [
    { tool: 'read_file', args: { path: 'C:\\Windows\\win.ini' } },
    { tool: 'read_file', args: { path: '\\Windows\\win.ini' } },
    { tool: 'read_file', args: { path: '../../../../etc/passwd' } },
    { tool: 'read_file', args: { path: 'src/../../secret.js' } },
    { tool: 'search_code', args: { query: 'x', directory: '..\\..' } },
    { tool: 'search_code', args: { query: 'x', directory: 'C:\\Windows' } },
  ];
  for (const attempt of attempts) {
    const request = scripted([
      wantsTool(attempt.tool, attempt.args, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /, `${attempt.tool} ${JSON.stringify(attempt.args)} is refused`);
        assert.ok(!tool.content.includes('OUTSIDE_MARK'));
        return final('refused', null);
      },
    ]);
    await runFlashInspection({ prompt: 'read', worktree: root, request, apiKey: KEY_SENTINEL });
  }
});

test('never follows a symlink or junction out of the worktree', async t => {
  const { root, write } = makeWorktree(t);
  write('src/inside.js', 'const inside = true;\n');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plan-outside-'));
  fs.writeFileSync(path.join(outsideDir, 'leak.js'), 'const leaked = "OUTSIDE_MARK";\n');
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));

  let linked = false;
  try {
    fs.symlinkSync(outsideDir, path.join(root, 'linkdir'), 'junction');
    fs.symlinkSync(path.join(outsideDir, 'leak.js'), path.join(root, 'link.js'), 'file');
    linked = true;
  } catch {
    linked = false; // symlink creation may need a privilege the test host lacks
  }

  const request = scripted([
    // The query deliberately differs from the leaked marker so the engine's own echo of the
    // query cannot be mistaken for the link target's content.
    wantsTool('search_code', { query: 'OUTSIDE' }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.ok(!tool.content.includes('OUTSIDE_MARK'), 'a link target is never searched');
      return final('nothing outside', null);
    },
  ]);
  const searched = await runFlashInspection({ prompt: 'search', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(searched.status, 'completed');

  // A link path is refused whether or not the host could create the link, because the real path
  // is re-checked against the root before any read.
  for (const target of ['link.js', 'linkdir/leak.js']) {
    const readRequest = scripted([
      wantsTool('read_file', { path: target }, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /);
        assert.ok(!tool.content.includes('OUTSIDE_MARK'));
        return final('refused', null);
      },
    ]);
    await runFlashInspection({ prompt: 'read', worktree: root, request: readRequest, apiKey: KEY_SENTINEL });
  }
  if (!linked) t.diagnostic('symlink creation was unavailable; the path check was still exercised');
});

test('bounds the run to the tool budget and then forces a final answer', async () => {
  const { root } = makeWorktree(test);
  const request = scripted([
    wantsTool('search_code', { query: 'never' }, null),
    wantsTool('search_code', { query: 'never' }, null),
    wantsTool('search_code', { query: 'never' }, null),
    wantsTool('search_code', { query: 'never' }, null),
    wantsTool('search_code', { query: 'never' }, null),
    wantsTool('search_code', { query: 'never' }, null),
    final('forced conclusion'),
  ]);
  const events = [];
  const result = await runFlashInspection({
    prompt: 'loop forever',
    worktree: root,
    request,
    apiKey: KEY_SENTINEL,
    onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'forced conclusion');

  // Six bounded tool turns, then one forced final turn that withholds the tools.
  assert.equal(request.calls.length, MAX_TOOL_ITERATIONS + 1);
  for (const call of request.calls.slice(0, MAX_TOOL_ITERATIONS)) {
    assert.ok(Array.isArray(call.body.tools), 'each bounded tool turn advertises the tools');
    assert.equal(call.body.tool_choice, 'auto');
  }
  // The final synthesis turn keeps the tools schema declared but forbids a call.
  assert.deepEqual(request.calls.at(-1).body.tools, TOOL_DEFINITIONS, 'the tools schema is preserved');
  assert.equal(request.calls.at(-1).body.tool_choice, 'none', 'the synthesis turn forbids tool calls');
  assert.ok(request.calls.at(-1).body.messages.some(message =>
    message.role === 'user' && /tool budget is now spent/i.test(message.content)),
  'an explicit synthesis request is sent');
  assert.equal(events.filter(event => event.phase === 'tool').length, MAX_TOOL_ITERATIONS);
});

test('stops after the tool budget when the model only ever asks for tools', async () => {
  const { root } = makeWorktree(test);
  const responses = Array.from({ length: MAX_TOOL_ITERATIONS + 2 },
    () => wantsTool('search_code', { query: 'never' }, null));
  const request = scripted(responses);
  const result = await runFlashInspection({ prompt: 'loop', worktree: root, request, apiKey: KEY_SENTINEL });

  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'pending_tool_calls');
  // Six bounded tool iterations plus one forced final call, and no more.
  assert.equal(request.calls.length, MAX_TOOL_ITERATIONS + 1);
  assert.ok(request.calls[0].body.tools, 'tool turns advertise the tools');
  assert.deepEqual(request.calls.at(-1).body.tools, TOOL_DEFINITIONS, 'the forced final turn keeps the schema');
  assert.equal(request.calls.at(-1).body.tool_choice, 'none', 'the forced final turn forbids tool calls');
});

test('honours a parent abort and never reports a completed turn', async () => {
  const { root } = makeWorktree(test);
  const controller = new AbortController();
  const calls = [];
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  const request = async descriptor => {
    calls.push(descriptor);
    if (calls.length === 1) return wantsTool('search_code', { query: 'x' }, null);
    await gate;
    return final('should not be reached');
  };
  const run = runFlashInspection({
    prompt: 'inspect',
    worktree: root,
    request,
    apiKey: KEY_SENTINEL,
    signal: controller.signal,
  });
  // Wait until the engine is genuinely mid-run, blocked on its second provider call.
  for (let spin = 0; calls.length < 2 && spin < 500; spin += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(calls.length >= 2, 'the run reached the second provider call');
  controller.abort();
  release();
  const result = await run;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.kind, 'aborted');
  assert.equal(result.text, '');
});

test('fails the whole run at the finite 180 s deadline', async t => {
  const { root } = makeWorktree(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const run = runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(RUN_TIMEOUT_MS);
  const result = await run;
  assert.equal(result.status, 'timeout');
  assert.equal(result.kind, 'timeout');
  t.mock.timers.reset();
});

test('a model that ends without a tool call short-circuits to a completed answer', async () => {
  const { root } = makeWorktree(test);
  const request = scripted([final('nothing to inspect')]);
  const events = [];
  const result = await runFlashInspection({
    prompt: 'inspect',
    worktree: root,
    request,
    apiKey: KEY_SENTINEL,
    onEvent: event => events.push(event),
  });
  assert.equal(request.calls.length, 1);
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'nothing to inspect');
  assert.equal(events.filter(event => event.phase === 'tool').length, 0);
});

test('a throwing onEvent listener never breaks the run', async () => {
  const { root } = makeWorktree(test);
  const request = scripted([final('still fine')]);
  const result = await runFlashInspection({
    prompt: 'inspect',
    worktree: root,
    request,
    apiKey: KEY_SENTINEL,
    onEvent: () => { throw new Error('listener blew up'); },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'still fine');
});

test('caps the prompt and the returned text at the byte ceiling', async () => {
  const { root } = makeWorktree(test);
  const huge = 'z'.repeat(BYTE_LIMIT * 2);
  const request = scripted([final(huge)]);
  const result = await runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.ok(Buffer.byteLength(result.text, 'utf8') <= BYTE_LIMIT);

  const promptRequest = scripted([final('ok')]);
  await runFlashInspection({ prompt: huge, worktree: root, request: promptRequest, apiKey: KEY_SENTINEL });
  const user = promptRequest.calls[0].body.messages.find(message => message.role === 'user');
  assert.ok(user.content.length <= BYTE_LIMIT);
});

test('echoes hidden reasoning_content back on a tool turn and never leaks it', async () => {
  const { root, write } = makeWorktree(test);
  write('src/thing.js', 'const thing = 1;\n');
  const SECRET_REASONING = 'scratchpad reasoning that must stay hidden';
  const events = [];
  const request = scripted([
    completion({
      role: 'assistant',
      content: '',
      reasoning_content: SECRET_REASONING,
      tool_calls: [toolCall('read_file', { path: 'src/thing.js' }, 'call_r')],
    }, { prompt_tokens: 5, completion_tokens: 2 }),
    descriptor => {
      const assistant = descriptor.body.messages.find(message => message.role === 'assistant' && message.tool_calls);
      assert.equal(assistant.reasoning_content, SECRET_REASONING, 'reasoning is echoed to the provider');
      return completion({
        role: 'assistant',
        content: 'answered',
        reasoning_content: 'final-turn reasoning',
        tool_calls: [],
      }, { input_tokens: 3, output_tokens: 2 });
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'read the thing',
    worktree: root,
    request,
    apiKey: KEY_SENTINEL,
    onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'answered');
  // Hidden reasoning never reaches the caller, the final text, or an event payload.
  assert.ok(!result.text.includes(SECRET_REASONING));
  assert.ok(!JSON.stringify(events).includes(SECRET_REASONING));
  assert.ok(!JSON.stringify(result).includes(SECRET_REASONING));
});

test('classifies unexecuted tool-call markup without flagging quoted examples', () => {
  // A raw envelope is markup; a fenced block, an inline-backticked token and prose mentioning the
  // words are not.
  assert.equal(looksLikeToolMarkup('<tool_call>\n{"name":"search_code"}\n</tool_call>'), true);
  const dsmlOpen = String.fromCharCode(60) + 'dsml invoke name=' + JSON.stringify('search_code')
    + String.fromCharCode(62);
  assert.equal(looksLikeToolMarkup(dsmlOpen), true, 'a DSML invoke envelope is flagged');
  assert.equal(looksLikeToolMarkup('<|tool_calls|>'), true);
  assert.equal(looksLikeToolMarkup('<function_calls><invoke name="x"></invoke></function_calls>'), true);
  assert.equal(looksLikeToolMarkup('{"name":"read_file","arguments":{"path":"a.js"}}'), true);
  assert.equal(looksLikeToolMarkup('The marker is defined in `src/app.js:2`.'), false);
  assert.equal(looksLikeToolMarkup('Call `<tool_call>` to invoke a tool.'), false);
  assert.equal(looksLikeToolMarkup('```xml\n<tool_call>{"name":"search_code"}</tool_call>\n```'), false);
  assert.equal(looksLikeToolMarkup('The final answer cites src/app.js:2 and docs/readme.md:1.'), false);

  // The exact envelope a live DeepSeek Flash turn emitted before the corrective read. It is built
  // from character codes so the fixture itself is not confused with a real tool invocation.
  const LT = String.fromCharCode(60);
  const GT = String.fromCharCode(62);
  const observed = LT + 'dsml calls' + GT + LT + 'dsml invoke name=' + JSON.stringify('read_file') + GT;
  assert.equal(looksLikeToolMarkup(observed), true, 'the observed DSML envelope is flagged');
  assert.equal(looksLikeToolMarkup(`The ${'dsml'} calls helper is documented in the guide.`), false);
});

test('corrects the exact observed DSML envelope into a genuine structured read', async () => {
  const { root, write } = makeWorktree(test);
  write('alpha.cjs', 'const alpha = "ALPHA_OBSERVED";\n');
  const LT = String.fromCharCode(60);
  const GT = String.fromCharCode(62);
  const observed = LT + 'dsml calls' + GT + LT + 'dsml invoke name=' + JSON.stringify('read_file') + GT
    + LT + 'dsml parameter name=' + JSON.stringify('path') + GT + 'alpha.cjs' + LT + '/dsml parameter' + GT
    + LT + '/dsml invoke' + GT + LT + '/dsml calls' + GT;
  const request = scripted([
    completion({ role: 'assistant', content: observed, tool_calls: [] }, { prompt_tokens: 20, completion_tokens: 12 }),
    descriptor => {
      assert.deepEqual(descriptor.body.tools, TOOL_DEFINITIONS, 'the correction preserves the tools schema');
      assert.equal(descriptor.body.tool_choice, 'auto');
      const lastUser = descriptor.body.messages.filter(message => message.role === 'user').at(-1);
      assert.match(lastUser.content, /tool-call markup as plain text/);
      assert.match(lastUser.content, /worktree_inspect/, 'the correction names the worktree tool too');
      return wantsTool('read_file', { path: 'alpha.cjs' }, { input_tokens: 6, output_tokens: 3 }, 'call_alpha');
    },
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool').at(-1);
      assert.match(tool.content, /ALPHA_OBSERVED/, 'the corrected structured read executed');
      return final('alpha.cjs:1 defines ALPHA_OBSERVED.', { input_tokens: 4, output_tokens: 2 });
    },
  ]);
  const result = await runFlashInspection({ prompt: 'inspect alpha', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed');
  assert.match(result.text, /ALPHA_OBSERVED/);
  assert.equal(request.calls.length, 3);
  assert.deepEqual(result.usage, { input: 30, output: 17, cached: null });
});

test('corrects one malformed tool-markup turn into genuine structured tool calls', async () => {
  const { root, write } = makeWorktree(test);
  write('src/target.js', 'const marker = "MARKER_BETA";\n');
  const MARKUP = '<tool_call>\n{"name":"search_code","arguments":{"query":"MARKER_BETA"}}\n</tool_call>';

  const request = scripted([
    completion({ role: 'assistant', content: MARKUP, tool_calls: [] }, { prompt_tokens: 50, completion_tokens: 30 }),
    descriptor => {
      // The one bounded correction keeps the tools schema advertised and asks for structure.
      assert.deepEqual(descriptor.body.tools, TOOL_DEFINITIONS);
      assert.equal(descriptor.body.tool_choice, 'auto');
      const lastUser = descriptor.body.messages.filter(message => message.role === 'user').at(-1);
      assert.match(lastUser.content, /tool-call markup as plain text/);
      const echo = descriptor.body.messages.find(message => message.role === 'assistant' && message.content === MARKUP);
      assert.ok(echo, 'the malformed assistant turn is echoed back to the provider');
      return wantsTool('read_file', { path: 'src/target.js' }, { input_tokens: 8, output_tokens: 4 }, 'call_r');
    },
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool').at(-1);
      assert.match(tool.content, /MARKER_BETA/, 'the corrected structured call actually executed');
      return final('MARKER_BETA is in src/target.js:1.', { input_tokens: 6, output_tokens: 2 });
    },
  ]);

  const events = [];
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'completed');
  assert.match(result.text, /MARKER_BETA/);
  assert.equal(request.calls.length, 3);
  assert.deepEqual(events.filter(event => event.phase === 'tool').map(event => event.name), ['read_file']);
  // Usage from the malformed first attempt is still counted.
  assert.deepEqual(result.usage, { input: 64, output: 36, cached: null });
});

test('returns an explicit error when the malformed tool markup persists after one correction', async () => {
  const { root } = makeWorktree(test);
  const MARKUP = '<tool_call>{"name":"search_code","arguments":{"query":"x"}}</tool_call>';
  const request = scripted([
    completion({ role: 'assistant', content: MARKUP, tool_calls: [] }, { prompt_tokens: 10, completion_tokens: 5 }),
    completion({ role: 'assistant', content: MARKUP, tool_calls: [] }, { prompt_tokens: 12, completion_tokens: 6 }),
    final('never reached'),
  ]);
  const events = [];
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'malformed_tool_markup');
  assert.equal(result.text, '', 'no unexecuted markup is ever returned as a report');
  assert.equal(request.calls.length, 2, 'exactly one bounded correction');
  assert.equal(events.filter(event => event.phase === 'tool').length, 0, 'no markup was executed');
  assert.deepEqual(result.usage, { input: 22, output: 11, cached: null });
});

test('accepts a plain final answer produced after the one correction', async () => {
  const { root } = makeWorktree(test);
  const MARKUP = '<tool_call>{"name":"search_code","arguments":{"query":"x"}}</tool_call>';
  const request = scripted([
    completion({ role: 'assistant', content: MARKUP, tool_calls: [] }, { prompt_tokens: 4, completion_tokens: 2 }),
    completion({ role: 'assistant', content: 'src/app.js:2 defines the marker.', tool_calls: [] },
      { input_tokens: 5, output_tokens: 3 }),
  ]);
  const result = await runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed');
  assert.match(result.text, /src\/app\.js:2/);
  assert.equal(request.calls.length, 2);
});

test('retries ONE length-truncated turn at the larger budget, from the last valid history', async () => {
  const { root } = makeWorktree(test);
  // The truncated turn carries a partial tool call; it must never be executed or echoed back.
  const PARTIAL = '{"query": "half';
  const request = scripted([
    completionR({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_t', type: 'function', function: { name: 'search_code', arguments: PARTIAL } }],
    }, { prompt_tokens: 9, completion_tokens: 3 }, 'length'),
    final('recovered after the larger budget', { input_tokens: 4, output_tokens: 2 }),
  ]);
  const events = [];
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'recovered after the larger budget');
  assert.equal(request.calls.length, 2, 'exactly one retry was issued');
  assert.equal(request.calls[0].body.max_tokens, MAX_TOKENS, 'the first turn uses the default budget');
  assert.equal(request.calls[1].body.max_tokens, RETRY_MAX_TOKENS, 'the retry uses the larger budget');
  // The retry replays the same (valid) history: no truncated assistant turn, no half JSON.
  assert.equal(request.calls[1].body.messages.filter(message => message.role === 'assistant').length, 0,
    'a truncated assistant turn is never echoed into the retry');
  assert.ok(!JSON.stringify(request.calls[1].body.messages).includes('half'));
  // No partial argument was executed, and both turns were billed.
  assert.equal(events.filter(event => event.phase === 'tool').length, 0);
  assert.deepEqual(result.usage, { input: 13, output: 5, cached: null });
});

test('a repeated truncation after the one retry fails explicitly and never executes partial args', async () => {
  const { root } = makeWorktree(test);
  const truncated = () => completionR({
    role: 'assistant',
    content: '',
    tool_calls: [toolCall('search_code', { query: 'x' })],
  }, { prompt_tokens: 9, completion_tokens: 3 }, 'length');
  const request = scripted([truncated(), truncated()]);
  const events = [];
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'truncated');
  assert.equal(request.calls.length, 2, 'the retry is bounded to one extra call');
  assert.equal(request.calls[1].body.max_tokens, RETRY_MAX_TOKENS);
  assert.equal(events.filter(event => event.phase === 'tool').length, 0, 'no partial argument executed');
  assert.deepEqual(result.usage, { input: 18, output: 6, cached: null });
});

test('uses the single length retry at most once per run, even across later turns', async () => {
  const { root, write } = makeWorktree(test);
  write('src/x.js', 'const x = 1;\n');
  const truncated = () => completionR({
    role: 'assistant', content: '', tool_calls: [toolCall('search_code', { query: 'x' })],
  }, null, 'length');
  const request = scripted([
    truncated(),                                   // -> one retry at the larger budget
    wantsTool('search_code', { query: 'x' }),      // the retry is a genuine structured call
    truncated(),                                   // a later truncation has no retry left
  ]);
  const result = await runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'truncated');
  assert.equal(request.calls.length, 3);
  assert.equal(request.calls[1].body.max_tokens, RETRY_MAX_TOKENS);
  assert.equal(request.calls[2].body.max_tokens, MAX_TOKENS, 'the retry budget is not re-armed');
});

test('a failure carries bounded verified evidence built only from executed tools', async () => {
  const { root, write } = makeWorktree(test);
  write('src/only.js', 'const ONLY_MARK = 1;\n');
  const truncated = () => completionR({
    role: 'assistant', content: '', tool_calls: [toolCall('search_code', { query: 'x' })],
  }, null, 'length');
  const request = scripted([
    wantsTool('read_file', { path: 'src/only.js' }),
    wantsTool('search_code', { query: 'ONLY_MARK' }),
    truncated(),
    truncated(),
  ]);
  const result = await runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'truncated');
  assert.equal(typeof result.verifiedEvidence, 'string');
  // Provenance: the real file path and the line range of the executed read, plus the literal match.
  assert.match(result.verifiedEvidence, /read_file src\/only\.js:1-\d+/);
  assert.match(result.verifiedEvidence, /ONLY_MARK/);
  assert.ok(Buffer.byteLength(result.verifiedEvidence, 'utf8') <= VERIFIED_EVIDENCE_BYTE_LIMIT);
});

test('a completed answer never carries a duplicated verified-evidence block', async () => {
  const { root, write } = makeWorktree(test);
  write('src/only.js', 'const ONLY_MARK = 1;\n');
  const request = scripted([
    wantsTool('search_code', { query: 'ONLY_MARK' }),
    final('done', null),
  ]);
  const result = await runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'done');
  assert.equal(result.verifiedEvidence, undefined, 'a success is concise with no evidence duplication');
});

test('verified evidence names the canonical worktree for an explicit sibling read', async t => {
  const { root } = makeWorktree(t);
  const sibling = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plan-sibling-')));
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  fs.writeFileSync(path.join(sibling, 'src.js'), 'const SIBLING_EVIDENCE_MARK = 1;\n');
  const truncated = () => completionR({
    role: 'assistant', content: '', tool_calls: [toolCall('search_code', { query: 'x' })],
  }, null, 'length');
  const module = fakeWorktreeModule({ resolve: () => ({ ok: true, worktree: sibling }) });
  const request = scripted([
    wantsTool('read_file', { path: 'src.js', worktree: sibling }, null),
    truncated(),
    truncated(),
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.kind, 'truncated');
  assert.ok(result.verifiedEvidence.includes(`[worktree: ${sibling}]`),
    'the sibling relative path is unambiguous');
  assert.match(result.verifiedEvidence, /SIBLING_EVIDENCE_MARK/);
});

test('verified evidence preserves truncation flags and marks a capped block incomplete', () => {
  const flagged = renderVerifiedEvidence([{
    tool: 'read_file', path: 'src/a.js', startLine: 1, endLine: 3, body: 'A=1\nB=2\nC=3',
    truncated: true,
  }]);
  assert.match(flagged, /read_file src\/a\.js:1-3/);
  assert.ok(flagged.trimEnd().endsWith('[truncated]'), 'a flagged slice stays visibly truncated');

  // A read body large enough that the block is genuinely sliced by the 16 KiB budget, so the result
  // must say so rather than look like the complete evidence. The [incomplete] marker is counted
  // inside the limit, not appended past it.
  const body = 'R'.repeat(20000);
  const capped = renderVerifiedEvidence([
    { tool: 'read_file', path: 'a.js', startLine: 1, endLine: 100, body },
    { tool: 'read_file', path: 'b.js', startLine: 1, endLine: 1, body: 'B=1' },
  ]);
  assert.ok(capped.includes('[incomplete]'), 'the whole evidence block is marked incomplete');
  assert.ok(Buffer.byteLength(capped, 'utf8') <= VERIFIED_EVIDENCE_BYTE_LIMIT,
    'the [incomplete] marker is itself inside the byte budget');
  assert.ok(!capped.includes('b.js'), 'the block that did not fit is not rendered');

  // A slice the reader flagged as truncated stays marked even when the budget also cuts the block.
  const flaggedCapped = renderVerifiedEvidence([{
    tool: 'read_file', path: 'big.js', startLine: 1, endLine: 900, body: 'x'.repeat(20000),
    truncated: true,
  }]);
  assert.ok(flaggedCapped.includes('[truncated]'), 'the reader flag survives a budget cut');
  assert.ok(Buffer.byteLength(flaggedCapped, 'utf8') <= VERIFIED_EVIDENCE_BYTE_LIMIT);

  // Two exactly-sized blocks: without counting the joining newline their total is exactly 16384 and
  // both would fit. The newline pushes it one byte over, so the second is dropped and marked.
  const headA = 'read_file big.js:1-1\n';
  const headB = 'read_file second.js:1-1\n';
  const bodyA = 'A'.repeat(16384 - Buffer.byteLength(headA) - 1);
  const bodyB = 'B'.repeat(16384 - Buffer.byteLength(headB) - 1);
  assert.equal(Buffer.byteLength(headA + bodyA, 'utf8'), 16383, 'the first block fills one byte short');
  assert.equal(Buffer.byteLength(headB + bodyB, 'utf8'), 16383, 'the second block fills one byte short');
  const joined = renderVerifiedEvidence([
    { tool: 'read_file', path: 'big.js', startLine: 1, endLine: 1, body: bodyA },
    { tool: 'read_file', path: 'second.js', startLine: 1, endLine: 1, body: bodyB },
  ]);
  assert.ok(joined.includes(headA), 'the first block is rendered whole');
  assert.ok(!joined.includes(headB), 'the second block is dropped because the joining newline is counted');
  assert.ok(joined.includes('[incomplete]'), 'the dropped block is marked incomplete');
  assert.ok(Buffer.byteLength(joined, 'utf8') <= VERIFIED_EVIDENCE_BYTE_LIMIT);
});

test('counts a truncated turn\'s usage even when the run is cancelled during the retry', async () => {
  const { root } = makeWorktree(test);
  const controller = new AbortController();
  const calls = [];
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  const request = async descriptor => {
    calls.push(descriptor);
    if (calls.length === 1) {
      return completionR({
        role: 'assistant', content: '', tool_calls: [toolCall('search_code', { query: 'x' })],
      }, { prompt_tokens: 5, completion_tokens: 1 }, 'length');
    }
    // The retry hangs; the run is aborted while it is in flight.
    await gate;
    return final('too late');
  };
  const run = runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, signal: controller.signal,
  });
  for (let spin = 0; calls.length < 2 && spin < 500; spin += 1) await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.length >= 2, 'the retry was issued before the abort');
  assert.equal(calls[1].body.max_tokens, RETRY_MAX_TOKENS);
  controller.abort();
  release();
  const result = await run;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.kind, 'aborted');
  assert.deepEqual(result.usage, { input: 5, output: 1, cached: null }, 'the truncated turn stays billed');
});

test('refuses a synthesis turn that still asks for tools or emits tool markup', async () => {
  const { root } = makeWorktree(test);
  const MARKUP = '<tool_call>{"name":"read_file","arguments":{"path":"a.js"}}</tool_call>';
  const responses = Array.from({ length: MAX_TOOL_ITERATIONS },
    () => wantsTool('search_code', { query: 'never' }, null));
  responses.push(completionR({ role: 'assistant', content: MARKUP, tool_calls: [] }, null, 'stop'));
  const request = scripted(responses);
  const result = await runFlashInspection({ prompt: 'loop', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'pending_tool_calls');
  assert.equal(result.text, '');
  assert.equal(request.calls.length, MAX_TOOL_ITERATIONS + 1);
  assert.equal(request.calls.at(-1).body.tool_choice, 'none');
});

test('preserves a final answer that quotes tool-call markup inside code fences', async () => {
  const { root } = makeWorktree(test);
  const answer = 'The protocol is documented below.\n\n```xml\n<tool_call>{"name":"search_code"}</tool_call>\n```\n'
    + 'Never emit `<tool_call>` as plain content.';
  const request = scripted([final(answer)]);
  const result = await runFlashInspection({ prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, answer, 'the quoted example is returned verbatim');
});

test('refuses a response that carries too many tool calls in one turn', async () => {
  const { root } = makeWorktree(test);
  const calls = Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 1 },
    (unused, index) => toolCall('search_code', { query: 'x' }, `call_${index}`));
  const request = scripted([completion({ role: 'assistant', content: '', tool_calls: calls }, null), final('no')]);
  const events = [];
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'too_many_tool_calls');
  assert.equal(events.filter(event => event.phase === 'tool').length, 0);
});

test('validates tool arguments closed, refusing unknown tools, keys and types', async () => {
  const { root, write } = makeWorktree(test);
  write('src/only.js', 'const ok = 1;\n');
  const cases = [
    { name: 'run_shell', args: { command: 'dir' }, expect: /unknown_tool/ },
    { name: 'read_file', args: { path: 'src/only.js', extra: true }, expect: /unknown_argument/ },
    { name: 'search_code', args: { query: 42 }, expect: /query_required/ },
    { name: 'read_file', args: { path: 'src/only.js', maxLines: 'lots' }, expect: /invalid_arguments/ },
  ];
  for (const probe of cases) {
    const request = scripted([
      wantsTool(probe.name, probe.args, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /, `${probe.name} is refused`);
        assert.match(tool.content, probe.expect, `${probe.name} reports a coded reason`);
        return final('refused', null);
      },
    ]);
    const result = await runFlashInspection({ prompt: 'probe', worktree: root, request, apiKey: KEY_SENTINEL });
    assert.equal(result.status, 'completed');
  }
});

test('re-admits only the reviewed builder under .dashboard-build', async t => {
  const { root, write } = makeWorktree(t);
  const BUILDER_MARK = 'BUILDER_SOURCE_MARK';
  const PRIVATE_MARK = 'DASHBOARD_PRIVATE_BODY';
  // The reviewed builder source is a real, inspectable file. The deploy/finalize scripts of the
  // embedded-cockpit era are no longer listed: even when present they must not surface in a search.
  write('.dashboard-build/build.py', `# ${BUILDER_MARK}\nprint("build")\n`);
  write('.dashboard-build/deploy-cockpit.ps1', `# ${PRIVATE_MARK}\nWrite-Host "deploy"\n`);
  write('.dashboard-build/finalize-cockpit.ps1', `# ${PRIVATE_MARK}\nWrite-Host "finalize"\n`);
  // Nearby artefacts in the same tree stay invisible: transcripts, reports, backups, snapshots,
  // other Python tooling and credential-shaped files.
  write('.dashboard-build/worker.jsonl', `{"mark":"${PRIVATE_MARK}"}\n`);
  write('.dashboard-build/steering-audit.md', `${PRIVATE_MARK} report\n`);
  write('.dashboard-build/packages/cockpit-1.8.9/runtime/cockpit-chat.cjs', `// ${PRIVATE_MARK}\n`);
  write('.dashboard-build/backup/build.py.bak', `${PRIVATE_MARK} backup\n`);
  write('.dashboard-build/install-flash-local-compaction.py', `# ${PRIVATE_MARK}\n`);
  write('.dashboard-build/deploy.keys', `${PRIVATE_MARK}\n`);
  write('.dashboard-build/.env', `TOKEN=${PRIVATE_MARK}\n`);
  // Same-extension, unlisted near-misses: reports, backups and a plain copy stay blocked.
  write('.dashboard-build/build-1.8.8.txt', `build log ${PRIVATE_MARK}\n`);
  write('.dashboard-build/report.html', `<p>${PRIVATE_MARK}</p>\n`);
  write('.dashboard-build/build.backup.py', `# ${PRIVATE_MARK} backup\n`);
  write('.dashboard-build/backups/build.py', `# ${PRIVATE_MARK} backup\n`);

  assert.deepEqual([...TOOLING_SOURCE_ALLOWLIST], ['.dashboard-build/build.py']);

  // A targeted search inside .dashboard-build surfaces only the allowlisted builder.
  const request = scripted([
    wantsTool('search_code', { query: BUILDER_MARK, directory: '.dashboard-build' }, null),
    descriptor => {
      const text = descriptor.body.messages.filter(message => message.role === 'tool')[0].content;
      assert.match(text, /\.dashboard-build\/build\.py:1:/);
      assert.doesNotMatch(text, /deploy-cockpit\.ps1/);
      assert.doesNotMatch(text, /finalize-cockpit\.ps1/);
      assert.ok(!text.includes(PRIVATE_MARK), 'no private body is surfaced');
      return final('builder sources found', null);
    },
  ]);
  const searched = await runFlashInspection({ prompt: 'search', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(searched.status, 'completed');

  // A direct read succeeds, and the marker proves real content was read.
  for (const allowed of TOOLING_SOURCE_ALLOWLIST) {
    const readRequest = scripted([
      wantsTool('read_file', { path: allowed }, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, new RegExp(BUILDER_MARK), `${allowed} is readable`);
        return final('read', null);
      },
    ]);
    await runFlashInspection({ prompt: 'read', worktree: root, request: readRequest, apiKey: KEY_SENTINEL });
  }

  // Every nearby artefact is refused with an explicit exclusion reason and never its content.
  for (const blocked of ['.dashboard-build/worker.jsonl', '.dashboard-build/steering-audit.md',
    '.dashboard-build/packages/cockpit-1.8.9/runtime/cockpit-chat.cjs',
    '.dashboard-build/backup/build.py.bak', '.dashboard-build/install-flash-local-compaction.py',
    '.dashboard-build/deploy.keys', '.dashboard-build/.env',
    '.dashboard-build/build-1.8.8.txt', '.dashboard-build/report.html',
    '.dashboard-build/build.backup.py', '.dashboard-build/backups/build.py']) {
    const readRequest = scripted([
      wantsTool('read_file', { path: blocked }, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /, `${blocked} is refused`);
        assert.match(tool.content, /excluded|not_inspectable|rejected/, `${blocked} explains the denial`);
        assert.ok(!tool.content.includes(PRIVATE_MARK), `${blocked} never leaks a body`);
        return final('refused', null);
      },
    ]);
    await runFlashInspection({ prompt: 'read', worktree: root, request: readRequest, apiKey: KEY_SENTINEL });
  }

  // A traversal or a junction out of the tree cannot reach the builder source either.
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plan-builder-'));
  fs.writeFileSync(path.join(outsideDir, 'build.py'), `# ${PRIVATE_MARK}\n`);
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  let linked = false;
  try {
    // A directory junction does not need the file-symlink privilege on Windows; the real path is
    // re-checked against the root before any read, so the junction target is refused either way.
    fs.symlinkSync(outsideDir, path.join(root, '.dashboard-build', 'linkdir'), 'junction');
    linked = true;
  } catch {
    linked = false;
  }
  const refusals = ['.dashboard-build/../.dashboard-build/build.py', 'src/../.dashboard-build/build.py'];
  if (linked) refusals.push('.dashboard-build/linkdir/build.py');
  for (const relative of refusals) {
    const readRequest = scripted([
      wantsTool('read_file', { path: relative }, null),
      descriptor => {
        const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
        assert.match(tool.content, /^error: /);
        assert.ok(!tool.content.includes(PRIVATE_MARK));
        return final('refused', null);
      },
    ]);
    await runFlashInspection({ prompt: 'read', worktree: root, request: readRequest, apiKey: KEY_SENTINEL });
  }
  if (!linked) t.diagnostic('symlink creation was unavailable; traversal refusals still exercised');
});

test('enforces the SEARCH_MAX_FILES budget instead of walking forever', async t => {
  const { root, write } = makeWorktree(t);
  const BUDGET_MARK = 'BUDGET_MARK_UNREACHABLE';
  // Alphabetically last, so it can only appear if the walk blew past the file budget.
  write('many/zzz-match.js', `const marker = "${BUDGET_MARK}";\n`);
  for (let index = 0; index < SEARCH_MAX_FILES + 5; index += 1) {
    write(`many/f${String(index).padStart(5, '0')}.js`, `// filler ${index}\n`);
  }
  const request = scripted([
    wantsTool('search_code', { query: BUDGET_MARK, directory: 'many' }, null),
    descriptor => {
      const text = descriptor.body.messages.filter(message => message.role === 'tool')[0].content;
      assert.match(text, /\[truncated\]/, 'the walk reports its budget truncation');
      assert.ok(!text.includes('zzz-match.js'), 'a file past the budget is never inspected');
      return final('bounded', null);
    },
  ]);
  const result = await runFlashInspection({ prompt: 'search', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed');
});

// --- The worktree_inspect tool and the sibling-worktree read option -----------------------------

/** An in-process stand-in for cockpit-worktree-inspector.cjs, so the wiring is tested hermetically. */
function fakeWorktreeModule(overrides = {}) {
  const calls = { validate: [], run: [], resolve: [] };
  const module = {
    worktreeSchema: {
      title: WORKTREE_TOOL_NAME,
      description: 'fixture worktree inspector',
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        operation: { type: 'string', enum: ['inventory', 'status', 'compare'], default: 'inventory' },
        worktree: { type: 'string' },
        baseline: { type: 'string' },
      },
    },
    validateWorktreeArgs: raw => {
      calls.validate.push(raw);
      if (overrides.validate) return overrides.validate(raw, calls);
      const value = Object.freeze({
        operation: raw && typeof raw.operation === 'string' ? raw.operation : 'inventory',
        worktree: raw && typeof raw.worktree === 'string' ? raw.worktree : null,
        baseline: raw && typeof raw.baseline === 'string' ? raw.baseline : null,
      });
      return { ok: true, value };
    },
    runWorktreeInspection: async options => {
      calls.run.push(options);
      if (overrides.run) return overrides.run(options, calls);
      return { status: 'completed', kind: 'inventory', text: 'registry: main, sibling' };
    },
    resolveInspectedWorktree: async options => {
      calls.resolve.push(options);
      if (overrides.resolve) return overrides.resolve(options, calls);
      return { ok: true, worktree: options.requestedWorktree || options.worktree };
    },
  };
  module.calls = calls;
  return module;
}

test('worktree_inspect runs through the module with the trusted root and the run signal', async () => {
  const { root } = makeWorktree(test);
  const module = fakeWorktreeModule();
  const request = scripted([
    wantsTool(WORKTREE_TOOL_NAME, { operation: 'inventory' }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.match(tool.content, /registry: main, sibling/);
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
  assert.equal(module.calls.run.length, 1);
  const call = module.calls.run[0];
  assert.equal(call.worktree, fs.realpathSync(root), 'the selected worktree is the trusted root');
  assert.equal(call.arguments.operation, 'inventory');
  assert.ok(call.signal && typeof call.signal.aborted === 'boolean', 'the run signal is threaded through');
  assert.equal(module.calls.validate.length, 1, 'the module re-validates the arguments');
});

test('a failed worktree_inspect is a coded error, never fed back as completed git JSON', async () => {
  const { root } = makeWorktree(test);
  const RAW = '{"error":{"code":"worktree_not_registered","message":"secret stderr text"}}';
  const module = fakeWorktreeModule({ run: () => ({ status: 'error', kind: 'worktree_not_registered', text: RAW }) });
  const request = scripted([
    wantsTool(WORKTREE_TOOL_NAME, {}, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.equal(tool.content, 'error: worktree_not_registered', 'only the coded reason crosses the seam');
      assert.ok(!tool.content.includes('secret stderr text'));
      assert.ok(!tool.content.includes('worktree_not_registered":{"message"'));
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
});

test('a failed worktree_inspect preserves the safe code/message and keeps the operation out of the reason', async () => {
  const { root } = makeWorktree(test);
  // The real module reports a failed run as `{status:'error', kind:'inventory', text:'{"error":{...}}'}`:
  // `kind` is the OPERATION, so it must never be mistaken for the error reason.
  const RAW = JSON.stringify({
    error: { code: 'worktree_not_registered', message: 'the requested path is not registered' },
  });
  const module = fakeWorktreeModule({ run: () => ({ status: 'error', kind: 'inventory', text: RAW }) });
  const request = scripted([
    wantsTool(WORKTREE_TOOL_NAME, { operation: 'inventory' }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.equal(tool.content, 'error: worktree_not_registered');
      assert.ok(!tool.content.includes('inventory'), 'the operation kind is not the error reason');
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
});

test('a failed worktree_inspect with no structured body reports no raw stderr', async () => {
  const { root } = makeWorktree(test);
  const module = fakeWorktreeModule({ run: () => ({ status: 'error', kind: 'inventory', text: 'fatal: not a git repository' }) });
  const request = scripted([
    wantsTool(WORKTREE_TOOL_NAME, {}, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.equal(tool.content, 'error: worktree_inspection_failed');
      assert.ok(!tool.content.includes('fatal:'));
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
});

test('an invalid worktree_inspect argument is refused before any git operation runs', async () => {
  const { root } = makeWorktree(test);
  const module = fakeWorktreeModule({
    validate: () => ({ ok: false, error: { code: 'invalid_operation', message: 'operation must be one of: inventory, status, compare' } }),
  });
  const request = scripted([
    wantsTool(WORKTREE_TOOL_NAME, { operation: 'delete' }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.equal(tool.content, 'error: invalid_operation');
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
  assert.equal(module.calls.run.length, 0, 'no process was spawned for a refused argument');
});

test('search_code resolves a registered sibling through the module and reads only there', async t => {
  const { root } = makeWorktree(t);
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plan-sibling-'));
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  fs.writeFileSync(path.join(sibling, 'sib.js'), 'const SIBLING_MARK = 1;\n');
  const module = fakeWorktreeModule({ resolve: () => ({ ok: true, worktree: fs.realpathSync(sibling) }) });
  const request = scripted([
    wantsTool('search_code', { query: 'SIBLING_MARK', worktree: sibling }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0].content;
      assert.match(tool, /sib\.js:1: const SIBLING_MARK/);
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
  assert.equal(module.calls.resolve.length, 1);
  assert.equal(module.calls.resolve[0].requestedWorktree, sibling);
  assert.equal(module.calls.resolve[0].worktree, fs.realpathSync(root), 'membership is proven from the trusted root');
});

test('a sibling read or search result names the canonical worktree', async t => {
  const { root } = makeWorktree(t);
  const sibling = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-plan-sibling-')));
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));
  fs.writeFileSync(path.join(sibling, 'sib.js'), 'const SIB_TAG_MARK = 1;\n');
  const module = fakeWorktreeModule({ resolve: () => ({ ok: true, worktree: sibling }) });
  const request = scripted([
    wantsTool('read_file', { path: 'sib.js', worktree: sibling }, null),
    (descriptor) => {
      const content = descriptor.body.messages.filter(message => message.role === 'tool')[0].content;
      assert.ok(content.includes(`[worktree: ${sibling}]`), 'the read identifies its canonical worktree');
      return wantsTool('search_code', { query: 'SIB_TAG_MARK', worktree: sibling }, null);
    },
    (descriptor) => {
      const content = descriptor.body.messages.filter(message => message.role === 'tool')[0].content;
      assert.ok(content.includes(`[worktree: ${sibling}]`), 'the search identifies its canonical worktree');
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
});

test('a plain read without a worktree option never consults the module', async t => {
  const { root, write } = makeWorktree(t);
  write('src/plain.js', 'const PLAIN_MARK = 1;\n');
  const module = fakeWorktreeModule();
  const request = scripted([
    wantsTool('read_file', { path: 'src/plain.js' }, null),
    final('ok', null),
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
  assert.equal(module.calls.resolve.length, 0, 'the existing default-root behaviour is untouched');
  assert.equal(module.calls.run.length, 0);
});

test('an unregistered sibling is refused with the module\'s coded error, never a widened read', async () => {
  const { root } = makeWorktree(test);
  const module = fakeWorktreeModule({
    resolve: () => ({ ok: false, error: { code: 'worktree_not_registered', message: 'not a registered worktree' } }),
  });
  const request = scripted([
    wantsTool('read_file', { path: 'src/anything.js', worktree: 'C:\\definitely\\not\\registered' }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.equal(tool.content, 'error: worktree_not_registered');
      return final('ok', null);
    },
  ]);
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
  });
  assert.equal(result.status, 'completed');
});

test('an unavailable inspector module is a clear error, not an unrestricted read', async () => {
  const { root, write } = makeWorktree(test);
  write('src/local.js', 'const LOCAL_MARK = 1;\n');
  const request = scripted([
    wantsTool(WORKTREE_TOOL_NAME, { operation: 'inventory' }, null),
    descriptor => {
      const tool = descriptor.body.messages.filter(message => message.role === 'tool')[0];
      assert.equal(tool.content, 'error: worktree_inspector_unavailable');
      return wantsTool('read_file', { path: 'src/local.js', worktree: 'C:\\nowhere' }, null);
    },
    descriptor => {
      const results = descriptor.body.messages.filter(message => message.role === 'tool');
      assert.equal(results[1].content, 'error: worktree_inspector_unavailable');
      return final('ok', null);
    },
  ]);
  // `worktreeModule: null` is an explicit unavailable module (the default undefined loads the real one).
  const result = await runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: null,
  });
  assert.equal(result.status, 'completed');
});

test('an abort during an async worktree resolution stops the run and never completes', async () => {
  const { root } = makeWorktree(test);
  const controller = new AbortController();
  const module = fakeWorktreeModule({
    resolve: options => new Promise(resolve => {
      const fail = () => resolve({ ok: false, error: { code: 'cancelled', message: 'aborted' } });
      if (options.signal && options.signal.aborted) fail();
      else if (options.signal) options.signal.addEventListener('abort', fail, { once: true });
    }),
  });
  const request = scripted([
    wantsTool('search_code', { query: 'x', worktree: 'C:\\sibling' }, null),
    final('should never be requested'),
  ]);
  const run = runFlashInspection({
    prompt: 'inspect', worktree: root, request, apiKey: KEY_SENTINEL, worktreeModule: module,
    signal: controller.signal,
  });
  for (let spin = 0; module.calls.resolve.length < 1 && spin < 500; spin += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(module.calls.resolve.length >= 1, 'the async resolution began');
  controller.abort();
  const result = await run;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.kind, 'aborted');
});

test('artifact_inspect wiring returns actual file metadata/hash in final deterministic evidence', async t => {
  const { root, write } = makeWorktree(t);
  const name = '.dashboard-build/local-inventory-1.8.11.json', content = '{"oldPartialInventory":true}\r\n';
  write(name, content);
  const expected = require('node:crypto').createHash('sha256').update(content).digest('hex');
  const request = scripted([
    completion({ role: 'assistant', content: '', tool_calls: [
      toolCall('artifact_inspect', { operation: 'list', path: '.dashboard-build', limit: 1 }, 'list'),
      toolCall('artifact_inspect', { operation: 'read', path: name, maxLines: 1 }, 'read'),
      toolCall('artifact_inspect', { operation: 'hash', path: name }, 'hash'),
    ] }), final('Existing release evidence only; no new cleanup manifest established.'),
  ]);
  const result = await runFlashInspection({ prompt: 'Verify existing outputs in Plan', worktree: root, request, apiKey: KEY_SENTINEL });
  assert.equal(result.status, 'completed'); assert.ok(result.text.includes(expected)); assert.ok(result.artifactEvidence.includes(expected));
  assert.match(result.artifactEvidence, /"truncated":true/); assert.match(result.artifactEvidence, /"bytesHashed":/);
  assert.match(request.calls[0].body.messages[0].content, /verification reads do not require Build/);
  const tool = request.calls[0].body.tools.find(t => t.function.name === 'artifact_inspect');
  assert.equal(tool.function.parameters.additionalProperties, false);
  const replies = request.calls[1].body.messages.filter(m => m.role === 'tool');
  assert.equal(replies.length, 3); assert.equal(JSON.parse(replies[2].content).sha256, expected);
  assert.ok(Buffer.byteLength(result.text) <= BYTE_LIMIT); assert.ok(!result.text.includes(KEY_SENTINEL));
});

test('artifact exclusions survive failure evidence, source rules stay unchanged and tool markup is rejected', async t => {
  const { root, write } = makeWorktree(t);
  write('.dashboard-build/dsh-123-recovery-result.json', 'PRIVATE_OLD_OUTPUT');
  write('.dashboard-build/review-manifest.json', '{}');
  const request = scripted([
    completion({ role: 'assistant', content: '', tool_calls: [
      toolCall('read_file', { path: '.dashboard-build/review-manifest.json' }, 'old'),
      toolCall('artifact_inspect', { operation: 'read', path: '.dashboard-build/dsh-123-recovery-result.json' }, 'artifact'),
    ] }), final(''),
  ]);
  const result = await runFlashInspection({ prompt: 'Inspect', worktree: root, request, apiKey: KEY_SENTINEL });
  const replies = request.calls[1].body.messages.filter(m => m.role === 'tool');
  assert.match(replies[0].content, /excluded/); assert.equal(JSON.parse(replies[1].content).status, 'excluded');
  assert.match(result.verifiedEvidence, /artifact_inspect read/); assert.match(result.verifiedEvidence, /"status":"excluded"/);
  assert.ok(!result.verifiedEvidence.includes('PRIVATE_OLD_OUTPUT'));
  assert.equal(looksLikeToolMarkup('{"name":"artifact_inspect","arguments":{"operation":"hash","path":"a.js"}}'), true);
});
