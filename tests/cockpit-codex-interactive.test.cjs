'use strict';
// Hermetic suite for the cockpit Codex interactive adapter. A fake spawn seam
// stands in for `codex app-server`: the suite writes JSON-RPC newline frames to
// a PassThrough stdin and reads what the adapter writes back, so the real
// protocol path is exercised without a paid CLI, a provider, or the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const {
  runCodexInteractive, buildArgs, GUARD_INSTRUCTIONS, DEFAULT_TIMEOUT_MS,
  TRAJECTORY_HEARTBEAT_MS,
  STEER_TEXT_CAP, STEER_ID_CAP,
  PLANNING_GUARD_INSTRUCTIONS, PLANNING_MCP_ENABLED_TOOLS, PLANNING_URL_PATH,
  PLANNING_BUILD_GUARD_INSTRUCTIONS, PLANNING_MCP_BUILD_ENABLED_TOOLS,
  validPlanningTools, buildSpawnEnv, planningMcpOverride,
} = require('../src/workers/cockpit-codex-interactive.cjs');

const WORKTREE = 'C:/dev/.audit-worktrees/feat-dashboard';
// A bounded loopback planning seam exactly as the trusted backend supplies it. The token is a
// canary: it must never appear in argv, a protocol payload, a prompt, a result or telemetry.
const PLANNING_URL = `http://127.0.0.1:4000${PLANNING_URL_PATH}`;
const PLANNING_TOKEN = 'plan-canary-token-ABCDEF0123456789._-';

/**
 * A fake `codex app-server`. `handler(message, api)` is called for every frame
 * the adapter writes; replies use the same ids the adapter chose.
 */
function fakeAppServer(handler) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = signal => {
    child.signalCode = signal || 'SIGTERM';
    child.emit('exit', null, child.signalCode);
    return true;
  };

  const spawnCalls = [];
  const spawnFn = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    if (command === 'taskkill') return new EventEmitter();
    return child;
  };

  const requests = [];
  const notifications = [];
  const responses = [];
  const waiters = [];

  const api = {
    child,
    spawnCalls,
    spawnFn,
    requests,
    notifications,
    responses,
    send: message => child.stdout.write(`${JSON.stringify(message)}\n`),
    reply: (id, result) => api.send({ id, result }),
    notify: (method, params) => api.send(params === undefined ? { method } : { method, params }),
    /** A server -> client request; resolves with the client's JSON-RPC reply. */
    ask: (id, method, params) => {
      const settled = new Promise(resolve => waiters.push({ id: String(id), resolve }));
      api.send({ id, method, params });
      return settled;
    },
    seen: method => requests.find(request => request.method === method) || null,
  };

  child.stdin.setEncoding('utf8');
  let buffer = '';
  child.stdin.on('data', chunk => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        const message = JSON.parse(line);
        if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
          responses.push(message);
          const waiter = waiters.find(entry => entry.id === String(message.id));
          if (waiter) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(message);
          }
        } else if (typeof message.method === 'string' && message.id !== undefined) {
          requests.push(message);
        } else if (typeof message.method === 'string') {
          notifications.push(message);
        }
        Promise.resolve(handler(message, api)).catch(() => {});
      }
      index = buffer.indexOf('\n');
    }
  });

  return api;
}

/** The standard handshake every scripted turn starts from. */
function handshake(api, message, extra) {
  if (message.method === 'initialize') return api.reply(message.id, {});
  if (message.method === 'thread/start') return api.reply(message.id, { thread: { id: 'th-1' }, model: 'gpt-6-astra' });
  if (message.method === 'thread/resume') {
    const threadId = message.params && message.params.threadId;
    return api.reply(message.id, { thread: { id: threadId }, model: 'gpt-6-astra' });
  }
  if (message.method === 'turn/start') {
    api.reply(message.id, { turn: { id: 'tu-1' } });
    if (extra) return extra();
  }
  return undefined;
}

// `complete` is the scripted turn's terminal notification. `threadId` keeps the
// legacy started-thread id by default; a durable-session case passes its own id,
// because the adapter ignores a completion whose threadId is not the session's.
const complete = (api, status = 'completed', error, threadId = 'th-1') => api.notify('turn/completed', {
  threadId,
  turn: { id: 'tu-1', status, ...(error ? { error } : {}) },
});

async function runTurn(handler, options = {}) {
  const fake = fakeAppServer(handler);
  const texts = [];
  const interactions = [];
  const result = await runCodexInteractive({
    executable: 'codex.exe',
    prompt: 'Plan the resolver work',
    model: 'gpt-6-astra',
    effort: 'high',
    worktree: WORKTREE,
    // Hermetic scripted turns finish in milliseconds. A bounded deadline turns a
    // future fake/protocol mismatch into a fast failure instead of a 30-minute hang.
    timeoutMs: 2000,
    spawnFn: fake.spawnFn,
    onText: chunk => texts.push(chunk),
    onInteraction: options.onInteraction || (async payload => {
      interactions.push(payload);
      return options.answer === undefined ? null : options.answer;
    }),
    ...(options.overrides || {}),
  });
    return { result, fake, texts, interactions };
  }

/**
 * Collects `unhandledRejection` events for the duration of one adapter run, so a
 * lifecycle settle that leaked a rejection fails the test instead of the process
 * it is running in.
 */
async function withRejectionTrap(run) {
  const rejections = [];
  const trap = reason => { rejections.push(reason); };
  process.on('unhandledRejection', trap);
  try {
    const value = await run();
    await new Promise(resolve => setTimeout(resolve, 20));
    return { value, rejections };
  } finally {
    process.removeListener('unhandledRejection', trap);
  }
}

/** A session that dies during `initialize`: the fake answers nothing at all. */
function silentStartup() {
  return fakeAppServer(() => undefined);
}

function startupRun(fake, overrides = {}) {
  return runCodexInteractive({
    executable: 'codex.exe',
    prompt: 'Plan the resolver work',
    model: 'gpt-6-astra',
    mode: 'plan',
    worktree: WORKTREE,
    spawnFn: fake.spawnFn,
    timeoutMs: 1000,
    ...overrides,
  });
}

test('starts app-server stdio with isolated config and a read-only plan turn', async () => {
  let threadParams = null;
  let turnParams = null;
  const { result, fake, interactions } = await runTurn((message, api) => {
    if (message.method === 'thread/start') {
      threadParams = message.params;
      return api.reply(message.id, { thread: { id: 'th-1' }, model: 'gpt-6-astra' });
    }
    return handshake(api, message, () => {
      turnParams = api.seen('turn/start').params;
      complete(api);
    });
  });

  assert.equal(result.kind, 'ok');
  assert.equal(interactions.length, 0);

  const [{ command, args, options }] = fake.spawnCalls;
  assert.equal(command, 'codex.exe');
  assert.deepEqual(args, buildArgs());
  assert.deepEqual(args.slice(-2), ['app-server', '--stdio']);
  // Config isolation: no inherited MCP servers, hooks, nested agents, or search.
  assert.deepEqual(args.slice(0, 8), [
    '-c', 'mcp_servers={}', '-c', 'hooks={}',
    '-c', 'features.multi_agent=false', '-c', 'tools.web_search=false',
  ]);
  assert.equal(options.cwd, WORKTREE);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);

  // initialize -> initialized, before any thread work.
  assert.equal(fake.requests[0].method, 'initialize');
  assert.equal(fake.requests[0].params.clientInfo.name, 'wayfarer-cockpit');
  assert.deepEqual(fake.notifications[0], { method: 'initialized' });

  // Plan mode is request_user_input driven, so the session must stay read-only.
  assert.equal(threadParams.sandbox, 'read-only');
  assert.equal(threadParams.approvalPolicy, 'on-request');
  assert.equal(threadParams.approvalsReviewer, 'user');
  assert.equal(threadParams.cwd, WORKTREE);
  assert.match(threadParams.developerInstructions, /read-only session/);
  assert.match(threadParams.developerInstructions, new RegExp(GUARD_INSTRUCTIONS.slice(0, 40)));
  // Durable native sessions: the started thread is persisted, not ephemeral.
  assert.equal(threadParams.ephemeral, false);
  assert.equal(result.nativeSessionId, 'th-1');

  assert.deepEqual(turnParams.input, [{ type: 'text', text: 'Plan the resolver work' }]);
  assert.deepEqual(turnParams.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(turnParams.approvalsReviewer, 'user');
  assert.notEqual(turnParams.approvalsReviewer, 'auto_review');
  assert.deepEqual(turnParams.collaborationMode, {
    mode: 'plan',
    settings: { model: 'gpt-6-astra', reasoning_effort: 'high', developer_instructions: null },
  });
  assert.equal(result.model, 'gpt-6-astra');
});

test('build mode uses the default collaboration mode and stays read-only', async () => {
  let turnParams = null;
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    turnParams = api.seen('turn/start').params;
    complete(api);
  }), { overrides: { mode: 'build' } });

  assert.equal(result.kind, 'ok');
  assert.equal(turnParams.collaborationMode.mode, 'default');
  assert.equal(turnParams.collaborationMode.settings.model, 'gpt-6-astra');
  assert.deepEqual(turnParams.sandboxPolicy, { type: 'readOnly', networkAccess: false });
});

// ---- planning seam -------------------------------------------------------

test('without planningTools the guard, argv and env keep the previous behavior exactly', async () => {
  let threadParams = null;
  let turnParams = null;
  const { result, fake, texts } = await runTurn((message, api) => {
    if (message.method === 'thread/start') threadParams = message.params;
    return handshake(api, message, () => {
      turnParams = api.seen('turn/start').params;
      api.notify('item/agentMessage/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', delta: 'ok' });
      complete(api);
    });
  });

  assert.equal(result.kind, 'ok');
  // The original guard is used verbatim: no planning policy leaks in.
  assert.equal(threadParams.developerInstructions, GUARD_INSTRUCTIONS);
  assert.doesNotMatch(threadParams.developerInstructions, /wayfarer_plan/);
  // No owned MCP server and no planning env var is added.
  assert.deepEqual(fake.spawnCalls[0].args, buildArgs());
  assert.equal(fake.spawnCalls[0].args.some(arg => typeof arg === 'string' && arg.includes('wayfarer_plan')), false);
  assert.equal(fake.spawnCalls[0].options.env, process.env);
  assert.equal(Object.prototype.hasOwnProperty.call(fake.spawnCalls[0].options.env, 'WAYFARER_PLAN_TOKEN'), false);
  // Read-only and approval posture is unchanged.
  assert.equal(threadParams.sandbox, 'read-only');
  assert.equal(threadParams.approvalsReviewer, 'user');
  assert.deepEqual(turnParams.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.deepEqual(fake.seen('turn/start').params.input, [{ type: 'text', text: 'Plan the resolver work' }]);
  assert.equal(texts.join(''), 'ok');
});

test('planningTools pins one owned read-only MCP server and the delegation guard', async () => {
  let threadParams = null;
  let turnParams = null;
  const events = [];
  const { result, fake, texts } = await runTurn((message, api) => {
    if (message.method === 'thread/start') threadParams = message.params;
    return handshake(api, message, () => {
      turnParams = api.seen('turn/start').params;
      api.notify('item/agentMessage/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', delta: 'planned' });
      complete(api);
    });
  }, {
    overrides: {
      planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
      onTrajectory: event => events.push(event),
    },
  });

  assert.equal(result.kind, 'ok');
  // The guard is the read-only guard plus the named delegation policy.
  assert.equal(threadParams.developerInstructions, PLANNING_GUARD_INSTRUCTIONS);
  assert.match(threadParams.developerInstructions, /mcp__wayfarer_plan__flash_inspect/);
  assert.match(threadParams.developerInstructions, /mcp__wayfarer_plan__agy_research/);
  assert.match(threadParams.developerInstructions, /mcp__wayfarer_plan__service_read/);
  assert.match(threadParams.developerInstructions, /mcp__wayfarer_plan__claude_review/);
  assert.match(threadParams.developerInstructions, /read-only authenticated GitHub/);
  assert.match(threadParams.developerInstructions, /deploy status/);
  assert.match(threadParams.developerInstructions, /never call any other MCP/);
  assert.match(threadParams.developerInstructions, /never edit with them/);
  // The guard does not loosen the read-only posture or the human reviewer.
  assert.equal(threadParams.sandbox, 'read-only');
  assert.equal(threadParams.approvalsReviewer, 'user');
  assert.deepEqual(turnParams.sandboxPolicy, { type: 'readOnly', networkAccess: false });

  // Exactly one extra override pair names the owned MCP server, after the isolation overrides.
  const args = fake.spawnCalls[0].args;
  const base = args.slice(0, 8);
  assert.deepEqual(base, [
    '-c', 'mcp_servers={}', '-c', 'hooks={}',
    '-c', 'features.multi_agent=false', '-c', 'tools.web_search=false',
  ]);
  assert.deepEqual(args.slice(-2), ['app-server', '--stdio']);
  const mcpIdx = args.indexOf('mcp_servers.wayfarer_plan=' + planningMcpOverride());
  assert.ok(mcpIdx > 0, 'the owned planning override must be present between the base overrides');
  assert.equal(args[mcpIdx - 1], '-c');
  // The override names exactly the owned Plan tools (the read-only helpers plus the safe artifact
  // opener) with the short timers.
  const overrideValue = args[mcpIdx];
  assert.match(overrideValue, /enabled_tools = \['chat_list', 'chat_read', 'chat_send', 'flash_inspect', 'agy_research', 'service_read', 'open_artifact', 'claude_review', 'worker_dispatch', 'workspace_inspect'\]/);
  // The Plan bound must outlast a 30-minute review, exactly like the Build approval wait.
  assert.match(overrideValue, /tool_timeout_sec = 1860/);
  assert.match(overrideValue, /startup_timeout_sec = 10/);
  // The mode is pinned as a literal, non-secret env entry (authoritative for the child) AND named in
  // env_vars, so the codex app-server forwards it to the MCP child instead of dropping it. The URL
  // and token stay on the env_vars passthrough path only.
  assert.match(overrideValue, /env = \{ WAYFARER_PLAN_MODE = 'plan' \}/);
  assert.match(overrideValue, /env_vars = \['WAYFARER_PLAN_URL', 'WAYFARER_PLAN_TOKEN', 'WAYFARER_PLAN_MODE'\]/);
  assert.match(overrideValue, /command = /);
  assert.match(overrideValue, /cockpit-plan-mcp\.cjs/);
  assert.deepEqual(PLANNING_MCP_ENABLED_TOOLS,
    ['chat_list', 'chat_read', 'chat_send', 'flash_inspect', 'agy_research', 'service_read', 'open_artifact', 'claude_review', 'worker_dispatch', 'workspace_inspect']);

  // The SEAM: the token reaches only the spawned child's env, never argv.
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_URL, PLANNING_URL);
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_TOKEN, PLANNING_TOKEN);
  assert.equal(JSON.stringify(args).includes(PLANNING_TOKEN), false, 'the token must never be in argv');
  assert.equal(JSON.stringify(fake.requests).includes(PLANNING_TOKEN), false, 'the token must never be in a client request');
  assert.equal(JSON.stringify(fake.responses).includes(PLANNING_TOKEN), false, 'the token must never be in a response');
  assert.equal(JSON.stringify(events).includes(PLANNING_TOKEN), false, 'the token must never be in telemetry');
  assert.equal(JSON.stringify(turnParams).includes(PLANNING_TOKEN), false, 'the token must never be in the turn payload');
  assert.equal(JSON.stringify(result).includes(PLANNING_TOKEN), false, 'the token must never be in the result');
  assert.equal(JSON.stringify(events).includes(PLANNING_URL), false, 'the planning URL stays out of telemetry');
  assert.equal(texts.join(''), 'planned');
});

test('planningTools sends the requested policy on thread/resume without proving persistence', async () => {
  const seen = [];
  // A canonical durable id, local to this test so the planning block stays self-contained.
  const planningNativeId = '01a08df0-cccc-7ad1-8b5a-da26d4fbd424';
  const { result, fake } = await runTurn(
    (message, api) => handshake(api, message, () => complete(api, 'completed', undefined, planningNativeId)),
    {
      overrides: {
        nativeSessionId: planningNativeId,
        planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
        onSession: async sessionId => { seen.push(sessionId); },
      },
    },
  );

  assert.equal(result.kind, 'ok');
  const resume = fake.seen('thread/resume');
  assert.ok(resume, 'a nativeSessionId must resume');
  assert.equal(fake.seen('thread/start'), null);
  // The new policy is delivered on resume, so the existing durable thread adopts it without a fork.
  assert.equal(resume.params.developerInstructions, PLANNING_GUARD_INSTRUCTIONS);
  assert.match(resume.params.developerInstructions, /mcp__wayfarer_plan__flash_inspect/);
  assert.match(resume.params.developerInstructions, /mcp__wayfarer_plan__service_read/);
  assert.equal(resume.params.sandbox, 'read-only');
  assert.equal(resume.params.approvalsReviewer, 'user');
  // The owned MCP server is still configured for the resumed session.
  const args = fake.spawnCalls[0].args;
  assert.ok(args.some(arg => typeof arg === 'string' && arg.includes('mcp_servers.wayfarer_plan=')));
  assert.equal(JSON.stringify(args).includes(PLANNING_TOKEN), false);
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_TOKEN, PLANNING_TOKEN);
  assert.deepEqual(seen, [planningNativeId]);
});

test('validPlanningTools accepts only the exact loopback seam and rejects the rest', () => {
  // The documented seam.
  assert.deepEqual(validPlanningTools({ url: PLANNING_URL, token: PLANNING_TOKEN }), {
    url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'plan',
  });
  // A Build seam is the same bounded shape plus the explicit `build` mode; anything else is `plan`.
  assert.deepEqual(validPlanningTools({ url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' }), {
    url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build',
  });
  assert.deepEqual(validPlanningTools({ url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'yolo' }), {
    url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'plan',
  });
  // Malformed or out-of-policy values are refused.
  const rejected = [
    { url: 'http://127.0.0.1:4000/dashboard/api/chat/planning-tool/', token: PLANNING_TOKEN }, // trailing slash
    { url: 'http://127.0.0.1:4000/dashboard/api/chat/planning-tool?x=1', token: PLANNING_TOKEN }, // query
    { url: 'http://127.0.0.1:4000/dashboard/api/chat/planning-tool#frag', token: PLANNING_TOKEN }, // fragment
    { url: 'http://127.0.0.1/dashboard/api/chat/planning-tool', token: PLANNING_TOKEN }, // no port
    { url: 'http://localhost:4000/dashboard/api/chat/planning-tool', token: PLANNING_TOKEN }, // not loopback literal
    { url: 'http://127.0.0.1:4000/dashboard/api/chat/other', token: PLANNING_TOKEN }, // wrong path
    { url: 'https://127.0.0.1:4000/dashboard/api/chat/planning-tool', token: PLANNING_TOKEN }, // wrong scheme
    { url: 'http://user:pass@127.0.0.1:4000/dashboard/api/chat/planning-tool', token: PLANNING_TOKEN }, // credentials
    { url: PLANNING_URL, token: '' }, // empty token
    { url: PLANNING_URL, token: 'a'.repeat(4097) }, // oversized token
    { url: PLANNING_URL, token: 'bad token with spaces' }, // not opaque
    { url: PLANNING_URL, token: 'line\nbreak' }, // control character
    { url: PLANNING_URL }, // missing token
    { token: PLANNING_TOKEN }, // missing url
    { url: PLANNING_URL, token: 42 }, // wrong token type
    null,
    'http://127.0.0.1:4000/dashboard/api/chat/planning-tool',
  ];
  for (const value of rejected) {
    assert.equal(validPlanningTools(value), null, `expected rejection for ${JSON.stringify(value)}`);
  }
});

test('an out-of-policy planningTools seam is refused before spawn', async () => {
  let spawned = false;
  const spawnFn = () => { spawned = true; return null; };
  const base = { executable: 'codex.exe', prompt: 'hi', model: 'gpt-6-astra', spawnFn };

  const badUrl = await runCodexInteractive({ ...base, planningTools: { url: 'http://127.0.0.1:4000/other', token: PLANNING_TOKEN } });
  const noPort = await runCodexInteractive({ ...base, planningTools: { url: 'http://127.0.0.1/dashboard/api/chat/planning-tool', token: PLANNING_TOKEN } });
  const badToken = await runCodexInteractive({ ...base, planningTools: { url: PLANNING_URL, token: 'has space' } });
  const sharp = await runCodexInteractive({ ...base, planningTools: 'http://127.0.0.1:4000/dashboard/api/chat/planning-tool' });

  for (const result of [badUrl, noPort, badToken, sharp]) {
    assert.equal(result.kind, 'error');
    assert.match(result.error, /planningTools/);
  }
  assert.equal(spawned, false, 'an invalid planning seam must never spawn the app-server');
});

test('buildSpawnEnv preserves gitEnv exactly and only adds the three owned variables', () => {
  const gitEnv = { PATH: 'C:/git/helpers', GIT_AUTHOR_NAME: 'Cockpit' };
  // Absent planning seam: the exact object is preserved, never copied or merged.
  assert.equal(buildSpawnEnv(gitEnv, undefined), gitEnv);
  assert.equal(buildSpawnEnv(gitEnv, { url: 'http://127.0.0.1:4000/other', token: PLANNING_TOKEN }), gitEnv);
  // A valid seam returns a NEW object that keeps the git env entries and adds only the three vars.
  const merged = buildSpawnEnv(gitEnv, { url: PLANNING_URL, token: PLANNING_TOKEN });
  assert.notEqual(merged, gitEnv);
  assert.equal(merged.PATH, 'C:/git/helpers');
  assert.equal(merged.GIT_AUTHOR_NAME, 'Cockpit');
  assert.equal(merged.WAYFARER_PLAN_URL, PLANNING_URL);
  assert.equal(merged.WAYFARER_PLAN_TOKEN, PLANNING_TOKEN);
  // The mode is set to the trusted value for a Plan seam too, so a stale ambient Build cannot leak.
  assert.equal(merged.WAYFARER_PLAN_MODE, 'plan');
  // The source object is untouched.
  assert.deepEqual(gitEnv, { PATH: 'C:/git/helpers', GIT_AUTHOR_NAME: 'Cockpit' });
  // A stale ambient Build is overwritten by the trusted Plan value.
  const stale = buildSpawnEnv({ ...gitEnv, WAYFARER_PLAN_MODE: 'build' }, { url: PLANNING_URL, token: PLANNING_TOKEN });
  assert.equal(stale.WAYFARER_PLAN_MODE, 'plan');
  // A Build seam carries the trusted Build value.
  const build = buildSpawnEnv(gitEnv, { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' });
  assert.equal(build.WAYFARER_PLAN_MODE, 'build');
  // Omitted base falls back to the inherited environment.
  assert.equal(buildSpawnEnv(null, undefined), process.env);
});

test('streams agent text once even when item/completed repeats it', async () => {
  const { result, texts } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/agentMessage/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', delta: 'Hello' });
    api.notify('item/agentMessage/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', delta: ' world' });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1', item: { id: 'i1', type: 'agentMessage', text: 'Hello world' } });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1', item: { id: 'i2', type: 'agentMessage', text: 'Second' } });
    api.notify('thread/tokenUsage/updated', {
      threadId: 'th-1',
      tokenUsage: { total: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, reasoningOutputTokens: 1, totalTokens: 14 } },
    });
    complete(api);
  }));

  assert.equal(result.kind, 'ok');
  assert.deepEqual(texts, ['Hello', ' world', 'Second']);
  assert.equal(result.text, 'Hello world\n\nSecond');
  assert.equal(result.usage.cached_tokens, 2);
  assert.equal(result.usage.output_tokens, 4);
  assert.equal(result.usage.total_tokens, 14);
});

test('streams the plan body once, from item/plan/delta and completed plan items', async () => {
  const { result, texts } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/plan/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'p1', delta: '1. Read the router.' });
    api.notify('item/plan/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'p1', delta: '2. Propose the seam.' });
    // The completed plan item repeats the same body: it must not be added twice.
    api.notify('item/completed', {
      threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'p1', type: 'plan', text: '1. Read the router.2. Propose the seam.' },
    });
    // A plan item delivered only as item/completed still counts, exactly once.
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1', item: { id: 'p2', type: 'plan', text: '3. Wait for approval.' } });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1', item: { id: 'i3', type: 'reasoning', text: 'ignored' } });
    complete(api);
  }));

  assert.equal(result.kind, 'ok');
  assert.deepEqual(texts, ['1. Read the router.', '2. Propose the seam.', '3. Wait for approval.']);
  assert.equal(result.text, '1. Read the router.2. Propose the seam.\n\n3. Wait for approval.');
  assert.ok(!result.text.includes('ignored'));
});

test('reports the cached counter under the backend usage contract', async () => {
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('thread/tokenUsage/updated', {
      threadId: 'th-1',
      tokenUsage: {
        modelContextWindow: 258400,
        total: {
          inputTokens: 100, cachedInputTokens: 40, outputTokens: 20,
          reasoningOutputTokens: 5, totalTokens: 120,
        },
      },
    });
    complete(api);
  }));

  assert.equal(result.kind, 'ok');
  // `cachedInputTokens` arrives from the app-server; the dispatcher's `tokensOf`
  // only knows `cached_tokens` / `cache_read_*`, so this shape is the contract.
  assert.deepEqual(result.usage, {
    input_tokens: 100,
    cached_tokens: 40,
    output_tokens: 20,
    reasoning_output_tokens: 5,
    total_tokens: 120,
    context_window: 258400,
  });
});

test('matches answers to the request question ids and drops unknown ids', async () => {
  const answers = [];
  const interactions = [];
  const { result } = await runTurn((message, api) => handshake(api, message, async () => {
    const reply = await api.ask('srv-1', 'item/tool/requestUserInput', {
      threadId: 'th-1',
      turnId: 'tu-1',
      itemId: 'i1',
      isBlocking: true,
      questions: [
        { id: 'q1', header: 'Approach', question: 'Which approach?', options: [{ label: 'Alpha', description: 'first' }] },
        { id: 'q2', header: 'Scope', question: 'How far?' },
      ],
    });
    answers.push(reply);
    complete(api);
  }), {
    onInteraction: async payload => {
      interactions.push(payload);
      return { answers: { q1: { answers: ['Alpha'] }, q2: ['Free form'], q9: { answers: ['nope'] } } };
    },
  });

  assert.equal(result.kind, 'ok');
  assert.equal(interactions.length, 1);
  assert.equal(interactions[0].kind, 'question');
  assert.equal(interactions[0].provider, 'codex');
  assert.equal(interactions[0].nativeId, 'srv-1');
  assert.deepEqual(interactions[0].questions.map(question => question.id), ['q1', 'q2']);
  assert.equal(interactions[0].questions[0].options[0].label, 'Alpha');
  assert.deepEqual(answers[0].result, {
    answers: { q1: { answers: ['Alpha'] }, q2: { answers: ['Free form'] } },
  });
});

test('answers questions with an empty map when no interaction handler is registered', async () => {
  let reply = null;
  const { result } = await runTurn((message, api) => handshake(api, message, async () => {
    reply = await api.ask('srv-1', 'item/tool/requestUserInput', {
      threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', isBlocking: true,
      questions: [{ id: 'q1', header: 'Approach', question: 'Which?' }],
    });
    complete(api);
  }), { overrides: { onInteraction: undefined } });

  assert.equal(result.kind, 'ok');
  assert.deepEqual(reply.result, { answers: {} });
});

test('denies an escalation beyond read-only even when the UI answers allow', async () => {
  let reply = null;
  const { result, interactions } = await runTurn((message, api) => handshake(api, message, async () => {
    reply = await api.ask('srv-2', 'item/permissions/requestApproval', {
      threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', cwd: WORKTREE, startedAtMs: 1,
      permissions: { fileSystem: { write: ['C:/dev/.audit-worktrees/feat-dashboard'] } },
    });
    complete(api);
  }), { answer: { decision: 'allow' } });

  assert.equal(result.kind, 'ok');
  assert.equal(interactions.length, 1);
  assert.equal(interactions[0].kind, 'approval');
  assert.equal(interactions[0].action, 'permissions');
  assert.equal(interactions[0].details.escalation, true);
  // An empty profile is the documented "grant nothing" answer.
  assert.deepEqual(reply.result, { permissions: {} });
});

test('fails closed on command approvals when no handler is registered', async () => {
  let reply = null;
  const { result } = await runTurn((message, api) => handshake(api, message, async () => {
    reply = await api.ask('srv-3', 'item/commandExecution/requestApproval', {
      threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', startedAtMs: 1,
      command: 'git commit -am wip', cwd: WORKTREE,
      commandActions: [{ type: 'unknown', command: 'git commit -am wip' }],
    });
    complete(api);
  }), { overrides: { onInteraction: undefined } });

  assert.equal(result.kind, 'ok');
  assert.deepEqual(reply.result, { decision: 'decline' });
});

test('passes a read-only command approval through to the UI', async () => {
  let reply = null;
  const { result, interactions } = await runTurn((message, api) => handshake(api, message, async () => {
    reply = await api.ask('srv-4', 'item/commandExecution/requestApproval', {
      threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', startedAtMs: 1,
      command: 'rg -n resolver agent_core', cwd: WORKTREE,
      commandActions: [{ type: 'search', command: 'rg -n resolver agent_core', query: 'resolver' }],
    });
    complete(api);
  }), { answer: { decision: 'allow' } });

  assert.equal(result.kind, 'ok');
  assert.equal(interactions[0].details.escalation, false);
  assert.deepEqual(reply.result, { decision: 'accept' });
});

test('cancellation interrupts the owned turn and tears down the owned process', async () => {
  const controller = new AbortController();
  let started = null;
  const startedPromise = new Promise(resolve => { started = resolve; });

  const run = runTurn((message, api) => {
    if (message.method === 'turn/interrupt') {
      api.reply(message.id, {});
      complete(api, 'interrupted');
      return undefined;
    }
    return handshake(api, message, () => {
      // The adapter assigns its turn id in the microtask after this reply, so
      // release the abort one macrotask later.
      setTimeout(started, 0);
    });
  }, { overrides: { signal: controller.signal } });

  await startedPromise;
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort();
  const { result, fake } = await run;

  assert.equal(result.kind, 'rejected');
  assert.equal(result.error, 'aborted');
  assert.ok(fake.seen('turn/interrupt'), 'expected turn/interrupt for the owned turn');
  const interrupt = fake.seen('turn/interrupt').params;
  assert.deepEqual(interrupt, { threadId: 'th-1', turnId: 'tu-1' });
  assert.ok(fake.spawnCalls.some(call => call.command === 'taskkill'
    && call.args.includes(String(fake.child.pid))), 'expected an owned-pid taskkill');
  // Never a name-based/global kill.
  assert.ok(!fake.spawnCalls.some(call => call.args.some(arg => /\.exe$/i.test(arg))));
});

test('classifies a usage-limit turn failure as quota', async () => {
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    complete(api, 'failed', { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' });
  }));

  assert.equal(result.kind, 'quota');
  assert.match(result.error, /usage limit/i);
});

test('fails closed when the app-server exits before the turn completes', async () => {
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    setTimeout(() => {
      api.child.exitCode = 3;
      api.child.emit('exit', 3, null);
    }, 0);
  }));

  assert.equal(result.kind, 'error');
  assert.match(result.error, /exited early \(code 3\)/);
});

test('enforces the deadline as an error, not a hang', async () => {
  const stuck = fakeAppServer((message, api) => handshake(api, message, () => {}));
  const timed = await runCodexInteractive({
    executable: 'codex.exe',
    prompt: 'Plan the resolver work',
    model: 'gpt-6-astra',
    mode: 'plan',
    worktree: WORKTREE,
    spawnFn: stuck.spawnFn,
    timeoutMs: 1000,
  });
  assert.equal(timed.kind, 'error');
  assert.match(timed.error, /timed out after 1000 ms/);
});

test('a spawn error before initialize settles startup with a structured error', async () => {
  const fake = silentStartup();
  const { value: result, rejections } = await withRejectionTrap(async () => {
    setTimeout(() => fake.child.emit('error', new Error('spawn codex.exe ENOENT')), 0);
    return startupRun(fake);
  });

  assert.equal(result.kind, 'error');
  assert.match(result.error, /failed: spawn codex\.exe ENOENT/);
  assert.ok(fake.seen('initialize'), 'the initialize RPC was already in flight');
  assert.equal(fake.seen('thread/start'), null);
  assert.deepEqual(rejections, []);
});

test('an app-server exit before initialize settles startup with a structured error', async () => {
  const fake = silentStartup();
  const { value: result, rejections } = await withRejectionTrap(async () => {
    setTimeout(() => {
      fake.child.stderr.write('unexpected argument --stdio\n');
      setImmediate(() => {
        fake.child.exitCode = 3;
        fake.child.emit('exit', 3, null);
      });
    }, 0);
    return startupRun(fake);
  });

  assert.equal(result.kind, 'error');
  assert.match(result.error, /exited early \(code 3\)/);
  assert.match(result.error, /unexpected argument --stdio/);
  assert.equal(fake.seen('thread/start'), null);
  assert.deepEqual(rejections, []);
});

test('a startup RPC that never answers is settled by the deadline', async () => {
  const stuck = silentStartup();
  const started = Date.now();
  const { value: result, rejections } = await withRejectionTrap(() => startupRun(stuck));

  assert.equal(result.kind, 'error');
  assert.match(result.error, /timed out after 1000 ms/);
  assert.ok(Date.now() - started < 5000, 'the deadline must settle, not hang');
  assert.ok(stuck.seen('initialize'), 'the initialize RPC was already in flight');
  assert.equal(stuck.seen('thread/start'), null);
  assert.deepEqual(rejections, []);
});

test('cancelling during initialize settles startup and tears down the owned process', async () => {
  const controller = new AbortController();
  const fake = silentStartup();
  const { value: result, rejections } = await withRejectionTrap(async () => {
    const run = startupRun(fake, { signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fake.seen('initialize'), 'the initialize RPC was already in flight');
    controller.abort();
    return run;
  });

  assert.equal(result.kind, 'rejected');
  assert.equal(result.error, 'aborted');
  assert.equal(fake.seen('thread/start'), null);
  assert.equal(fake.seen('turn/interrupt'), null, 'there is no owned turn to interrupt');
  assert.ok(fake.spawnCalls.some(call => call.command === 'taskkill'
    && call.args.includes(String(fake.child.pid))), 'expected an owned-pid taskkill');
  assert.deepEqual(rejections, []);
});

test('an already-aborted signal settles before anything is spawned', async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = false;
  const result = await runCodexInteractive({
    executable: 'codex.exe',
    prompt: 'Plan the resolver work',
    model: 'gpt-6-astra',
    mode: 'plan',
    worktree: WORKTREE,
    signal: controller.signal,
    spawnFn: () => { spawned = true; return null; },
  });

  assert.equal(result.kind, 'rejected');
  assert.equal(result.error, 'aborted');
  assert.equal(spawned, false);
});

test('rejects invalid arguments before spawning anything', async () => {
  let spawned = false;
  const spawnFn = () => { spawned = true; return null; };
  const missingPrompt = await runCodexInteractive({ executable: 'codex.exe', prompt: '  ', model: 'gpt-6-astra', spawnFn });
  const missingModel = await runCodexInteractive({ executable: 'codex.exe', prompt: 'hi', model: '', spawnFn });
  const badMode = await runCodexInteractive({
    executable: 'codex.exe', prompt: 'hi', model: 'gpt-6-astra', mode: 'yolo', spawnFn,
  });

  assert.equal(missingPrompt.kind, 'error');
  assert.equal(missingModel.kind, 'error');
  assert.equal(badMode.kind, 'error');
  assert.equal(spawned, false);
  assert.ok(DEFAULT_TIMEOUT_MS >= 30 * 60 * 1000);
});

test('a completed command with a nonzero exit code renders as failed, never done', async () => {
  const seen = [];
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'rg -n missing', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'rg -n missing', cwd: WORKTREE, commandActions: [],
        status: 'completed', exitCode: 2, aggregatedOutput: 'boom' } });
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  assert.equal(result.kind, 'ok');
  const toolEvents = seen.filter(event => event.tool && event.tool.id === 'c1');
  // start, then the completion must be an error because the shell exited nonzero.
  assert.deepEqual(toolEvents.map(event => event.tool.status), ['start', 'error']);
  assert.equal(toolEvents.some(event => event.tool.status === 'end'), false);
});

test('a credential split across command output deltas is redacted even when a tail slice would drop its label', async () => {
  const seen = [];
  // A monotonic clock that always advances past the throttle, so both deltas publish a preview.
  let clock = 1_000_000;
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'printenv', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    // The key label arrives first, then the value with a long filler. The combined tail is longer
    // than the bounded preview, so the label sits exactly outside a tail-slice window while the
    // 10-character value sits fully inside it: slicing before scrubbing would drop the label and
    // leak the whole value. Scrubbing the whole accumulation first removes it.
    api.notify('item/commandExecution/outputDelta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'c1',
      delta: 'ANTHROPIC_API_KEY=' });
    api.notify('item/commandExecution/outputDelta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'c1',
      delta: `LEAKME1234${'Y'.repeat(1990)}` });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'printenv', cwd: WORKTREE, commandActions: [], status: 'completed', exitCode: 0 } });
    complete(api);
  }), { overrides: { now: () => { clock += TRAJECTORY_HEARTBEAT_MS + 1; return clock; }, onTrajectory: event => seen.push(event) } });

  assert.equal(result.kind, 'ok');
  const payload = JSON.stringify(seen);
  assert.equal(payload.includes('LEAKME1234'), false, 'the split secret must not survive the preview');
  assert.match(payload, /\[redacted\]/);
});

test('a command that reads a credential file publishes no preview at all', async () => {
  const seen = [];
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'cat ~/.ssh/id_rsa', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    api.notify('item/commandExecution/outputDelta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'c1',
      delta: 'SECRET-FILE-CONTENTS' });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'cat ~/.ssh/id_rsa', cwd: WORKTREE, commandActions: [],
        status: 'completed', exitCode: 0, aggregatedOutput: 'SECRET-FILE-CONTENTS' } });
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  assert.equal(result.kind, 'ok');
  const start = seen.find(event => event.tool && event.tool.id === 'c1');
  assert.equal(start.summary, 'commandExecution');
  assert.equal(start.detail, null);
  const payload = JSON.stringify(seen);
  assert.equal(payload.includes('SECRET-FILE-CONTENTS'), false);
  assert.equal(payload.includes('id_rsa'), false);
});

// ---- durable native sessions ----------------------------------------------

const NATIVE_ID = '01a08df0-cc70-7ad1-8b5a-da26d4fbd424';
// The durable cases run against the fake server, so a mismatch must surface as a
// failure in seconds: the runner timeout bounds each test and `runTurn`'s adapter
// deadline bounds the session, so no future edit can hang verification for 30
// minutes the way an ignored `threadId: 'th-1'` completion used to.
const NATIVE_CASE_TIMEOUT_MS = 5000;

test('creates a durable native session and reports its id before the turn runs', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const events = [];
  let turnSeenAtSession = null;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'thread/start') {
      assert.equal(message.params.ephemeral, false, 'a durable thread must not be ephemeral');
      return api.reply(message.id, { thread: { id: NATIVE_ID }, model: 'gpt-6-astra' });
    }
    if (message.method === 'turn/start') {
      turnSeenAtSession = events.slice();
      // Complete on the durable id: the adapter drops a completion for another id.
      return handshake(api, message, () => complete(api, 'completed', undefined, NATIVE_ID));
    }
    return handshake(api, message);
  }, {
    overrides: {
      onSession: async sessionId => {
        // Awaited: the handler resolves only after an async persistence step.
        await new Promise(resolve => setTimeout(resolve, 5));
        events.push(`session:${sessionId}`);
      },
    },
  });

  assert.equal(result.kind, 'ok');
  assert.equal(result.nativeSessionId, NATIVE_ID);
  assert.deepEqual(events, [`session:${NATIVE_ID}`]);
  // The callback was awaited before turn/start, so a backend has the handle
  // persisted before any turn can be attributed to the session.
  assert.deepEqual(turnSeenAtSession, [`session:${NATIVE_ID}`]);
  assert.equal(fake.seen('thread/resume'), null);
});

test('resumes the requested native session and keeps the same id', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const seen = [];
  const { result, fake } = await runTurn((message, api) => handshake(api, message, () => complete(api, 'completed', undefined, NATIVE_ID)), {
    overrides: {
      nativeSessionId: NATIVE_ID,
      onSession: async sessionId => { seen.push(sessionId); },
    },
  });

  assert.equal(result.kind, 'ok');
  const resume = fake.seen('thread/resume');
  assert.ok(resume, 'a nativeSessionId must resume, never start');
  assert.equal(fake.seen('thread/start'), null);
  assert.equal(resume.params.threadId, NATIVE_ID);
  // Resumed runs still pin the read-only sandbox and the human reviewer.
  assert.equal(resume.params.sandbox, 'read-only');
  assert.equal(resume.params.approvalPolicy, 'on-request');
  assert.equal(resume.params.approvalsReviewer, 'user');
  assert.equal(result.nativeSessionId, NATIVE_ID);
  assert.deepEqual(seen, [NATIVE_ID]);
  assert.equal(fake.seen('turn/start').params.threadId, NATIVE_ID);
});

test('fails explicitly when the native session does not exist and never starts a replacement', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const absent = '01a08df0-0000-7000-8000-000000000000';
  const { result, fake, interactions } = await runTurn((message, api) => {
    if (message.method === 'thread/resume') {
      return api.send({ id: message.id, error: { code: -32600, message: `no rollout found for thread id ${absent}` } });
    }
    return handshake(api, message);
  }, { overrides: { nativeSessionId: absent } });

  assert.equal(result.kind, 'error');
  assert.match(result.error, /could not resume native session/);
  assert.match(result.error, /no rollout found/);
  assert.equal(result.nativeSessionId, absent);
  // No silent fallback: creating a fresh thread here would orphan the id.
  assert.equal(fake.seen('thread/start'), null);
  assert.equal(fake.seen('turn/start'), null);
  assert.equal(interactions.length, 0);
});

test('refuses a resume that returns a different id instead of forking the thread', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const other = '01a08df0-1111-7000-8000-000000000000';
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'thread/resume') {
      return api.reply(message.id, { thread: { id: other }, model: 'gpt-6-astra' });
    }
    return handshake(api, message);
  }, { overrides: { nativeSessionId: NATIVE_ID } });

  assert.equal(result.kind, 'error');
  assert.match(result.error, /resumed a different thread/);
  assert.equal(result.nativeSessionId, other);
  assert.equal(fake.seen('turn/start'), null, 'a forked thread must not run a turn');
});

test('reports a throwing onSession handler instead of swallowing it', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const { result, fake } = await runTurn((message, api) => handshake(api, message, () => complete(api)), {
    overrides: { onSession: async () => { throw new Error('handle store is full'); } },
  });

  assert.equal(result.kind, 'error');
  assert.match(result.error, /handle store is full/);
  // The turn is not started: a session nobody recorded must not look successful.
  assert.equal(fake.seen('turn/start'), null);
});

test('rejects a malformed or oversized nativeSessionId before spawning', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  let spawned = false;
  const spawnFn = () => { spawned = true; return null; };
  const base = { executable: 'codex.exe', prompt: 'hi', model: 'gpt-6-astra', spawnFn };

  const wrongShape = await runCodexInteractive({ ...base, nativeSessionId: 'not-a-uuid' });
  const upperCase = await runCodexInteractive({ ...base, nativeSessionId: NATIVE_ID.toUpperCase() });
  const oversized = await runCodexInteractive({ ...base, nativeSessionId: `${NATIVE_ID}${'0'.repeat(40)}` });
  const blank = await runCodexInteractive({ ...base, nativeSessionId: '   ' });

  for (const result of [wrongShape, upperCase, oversized, blank]) {
    assert.equal(result.kind, 'error');
    assert.match(result.error, /nativeSessionId must be/);
  }
  assert.equal(spawned, false, 'a malformed id must be refused before spawn');
});

// ---- live trajectory telemetry --------------------------------------------

const TRAJECTORY_KEYS = ['seq', 'phase', 'at', 'elapsedMs', 'heartbeat', 'model', 'tool',
  'summary', 'detail', 'parentId', 'outcome'];

test('publishes a provider-normalized command lifecycle, bounded output and a real completion', async () => {
  const seen = [];
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('turn/started', { threadId: 'th-1', turn: { id: 'tu-1', status: 'inProgress' } });
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1', startedAtMs: 1,
      item: { id: 'c1', type: 'commandExecution', command: 'rg -n resolver agent_core',
        cwd: WORKTREE, commandActions: [{ type: 'search' }], status: 'inProgress' } });
    api.notify('item/commandExecution/outputDelta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'c1',
      delta: 'Authorization: Bearer sk-abcdef0123456789abcdef\n3 files' });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c1', type: 'commandExecution', command: 'rg -n resolver agent_core', cwd: WORKTREE,
        commandActions: [{ type: 'search' }], status: 'completed', exitCode: 0, aggregatedOutput: '3 files' } });
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  assert.equal(result.kind, 'ok');
  assert.equal(seen[0].phase, 'starting');
  assert.equal(seen[seen.length - 1].phase, 'completed');
  assert.equal(seen[seen.length - 1].outcome, 'ok');
  const start = seen.find(event => event.tool && event.tool.status === 'start');
  assert.deepEqual(start.tool, { name: 'commandExecution', id: 'c1', status: 'start' });
  assert.equal(start.summary, 'rg -n resolver agent_core');
  assert.equal(start.detail, 'rg -n resolver agent_core');
  const end = seen.filter(event => event.tool && event.tool.status === 'end').at(-1);
  assert.equal(end.detail, 'rg -n resolver agent_core');
  // The command output delta is bounded, scrubbed of the bearer token and marked as a scrubbed preview.
  const delta = seen.find(event => event.detail && event.detail.includes('3 files'));
  assert.ok(delta, 'the command output delta is published');
  assert.equal(delta.detail.includes('sk-abcdef0123456789abcdef'), false);
  assert.match(delta.detail, /\[redacted\]/);
  // Every published event carries the bounded, fixed shape.
  for (const event of seen) {
    assert.deepEqual(Object.keys(event), TRAJECTORY_KEYS);
    assert.equal(typeof event.seq === 'number' && event.seq >= 1, true);
    assert.equal(typeof event.at === 'number' && event.at > 0, true);
  }
});

test('exposes the provider reasoning summary but never the raw reasoning stream', async () => {
  const seen = [];
  await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1', item: { id: 'r1', type: 'reasoning' } });
    api.notify('item/reasoning/summaryTextDelta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'r1', summaryIndex: 0,
      delta: 'Checked the router wiring.' });
    // The raw reasoning channel must never be surfaced.
    api.notify('item/reasoning/textDelta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'r1', delta: 'SECRET-RAW-REASONING' });
    api.notify('item/completed', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'r1', type: 'reasoning', summary: ['Checked the router wiring.'],
        content: ['SECRET-RAW-REASONING'], signature: 'SECRET-SIGNATURE' } });
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  assert.ok(seen.some(event => event.phase === 'thinking' && event.summary === 'Checked the router wiring.'));
  const payload = JSON.stringify(seen);
  assert.equal(payload.includes('SECRET-RAW-REASONING'), false);
  assert.equal(payload.includes('SECRET-SIGNATURE'), false);
});

test('links a collab agent call to its sender but never publishes the subagent prompt', async () => {
  const seen = [];
  await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'a1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress',
        senderThreadId: 'th-1', receiverThreadIds: ['th-child'], agentsStates: {}, prompt: 'SECRET-SUBAGENT-PROMPT' } });
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  const call = seen.find(event => event.tool && event.tool.status === 'start');
  assert.ok(call, 'the collab call is published');
  assert.equal(call.parentId, 'th-1');
  assert.equal(call.summary, 'collab spawnAgent');
  assert.equal(JSON.stringify(seen).includes('SECRET-SUBAGENT-PROMPT'), false);
  assert.equal(JSON.stringify(seen).includes('th-child'), false);
});

test('never attributes a trajectory event from another thread or turn to this session', async () => {
  const seen = [];
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    // Wrong thread: rejected before it can be adopted.
    api.notify('item/started', { threadId: 'th-OTHER', turnId: 'tu-1',
      item: { id: 'x1', type: 'commandExecution', command: 'WRONG-THREAD', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    // Wrong turn on the owned thread: the turn id was adopted synchronously from the turn/start reply.
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-OTHER',
      item: { id: 'x2', type: 'commandExecution', command: 'WRONG-TURN', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    api.notify('item/commandExecution/outputDelta', { threadId: 'th-OTHER', turnId: 'tu-1', itemId: 'x1', delta: 'LEAK' });
    // A same-thread, same-turn item is attributed.
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'ok1', type: 'commandExecution', command: 'allowed', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  assert.equal(result.kind, 'ok');
  assert.ok(seen.some(event => event.tool && event.tool.id === 'ok1'), 'the owned item is published');
  assert.equal(seen.some(event => event.tool && (event.tool.id === 'x1' || event.tool.id === 'x2')), false);
  const payload = JSON.stringify(seen);
  assert.equal(payload.includes('WRONG-THREAD'), false);
  assert.equal(payload.includes('WRONG-TURN'), false);
  assert.equal(payload.includes('LEAK'), false);
});

test('a long turn keeps publishing live events past the consumer ring size', async () => {
  const seen = [];
  await runTurn((message, api) => handshake(api, message, () => {
    for (let index = 0; index < 130; index += 1) {
      api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
        item: { id: `t${index}`, type: 'commandExecution', command: `step ${index}`, cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    }
    complete(api);
  }), { overrides: { onTrajectory: event => seen.push(event) } });

  assert.ok(seen.length > 100, 'the emitter must not stop at 100 events');
  assert.deepEqual(seen.map(event => event.seq), seen.map((_, index) => index + 1));
  assert.equal(seen[seen.length - 1].phase, 'completed');
});

test('a throwing onTrajectory can never fail the turn', async () => {
  const { result } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
      item: { id: 'c9', type: 'commandExecution', command: 'x', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
    complete(api);
  }), { overrides: { onTrajectory: () => { throw new Error('telemetry exploded'); } } });

  assert.equal(result.kind, 'ok');
});

// ---- active-turn steering -------------------------------------------------

test('steers the acknowledged native turn with the required params and reports acceptance', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const controls = [];
  let steerPromise = null;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/steer') {
      api.reply(message.id, { turnId: 'tu-1' });
      complete(api);
      return undefined;
    }
    return handshake(api, message);
  }, {
    overrides: {
      onControl: handed => {
        controls.push(handed);
        steerPromise = handed.steer({ text: '  keep it read-only  ', id: 'steer-1' });
      },
    },
  });

  assert.equal(result.kind, 'ok');
  assert.equal(controls.length, 1, 'the control seam is published exactly once');
  assert.ok(steerPromise, 'the control seam exposes a steer method');
  const accepted = await steerPromise;
  assert.deepEqual(accepted, { status: 'accepted', id: 'steer-1', provider: 'codex', turnId: 'tu-1' });

  const steer = fake.seen('turn/steer');
  assert.ok(steer, 'the steer is written as a native turn/steer request');
  assert.deepEqual(steer.params, {
    threadId: 'th-1',
    input: [{ type: 'text', text: 'keep it read-only' }],
    expectedTurnId: 'tu-1',
  });
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/start').length, 1, 'steering never starts a second turn');
  assert.equal(fake.seen('turn/interrupt'), null);
});

test('explicitly rejects a steer the app-server refuses for the wrong turn', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  let steerPromise = null;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/steer') {
      api.send({ id: message.id, error: { code: -32602, message: 'expectedTurnId does not match the active turn' } });
      complete(api);
      return undefined;
    }
    return handshake(api, message);
  }, {
    overrides: { onControl: handed => { steerPromise = handed.steer({ text: 'stale turn', id: 's2' }); } },
  });

  assert.equal(result.kind, 'ok');
  assert.ok(steerPromise);
  const error = await steerPromise.then(() => null, value => value);
  assert.ok(error, 'a refused steer must reject explicitly');
  assert.match(error.message, /refused the steer/);
  assert.match(error.message, /does not match the active turn/);
  assert.equal(error.code, 'cockpit_steer_unavailable');
  // The refusal is never replayed, never escalated to an interrupt and never a new turn.
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/steer').length, 1);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/start').length, 1);
  assert.equal(fake.seen('turn/interrupt'), null);
});

test('reports a child close after the steer write as indeterminate, unlike a native refusal', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  let steerPromise = null;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/steer') {
      // The frame reached the child, but the process dies before the RPC reply:
      // delivery may already have happened, so this must not be an unavailable refusal.
      setTimeout(() => {
        api.child.exitCode = 3;
        api.child.emit('exit', 3, null);
      }, 0);
      return undefined;
    }
    return handshake(api, message);
  }, { overrides: { onControl: handed => { steerPromise = handed.steer({ text: 'ambiguous', id: 's5' }); } } });

  assert.equal(result.kind, 'error');
  assert.match(result.error, /exited early \(code 3\)/);
  assert.ok(steerPromise, 'the control seam is published for the live turn');
  const error = await steerPromise.then(() => null, value => value);
  assert.ok(error, 'a steer ending with the child must reject explicitly');
  assert.equal(error.code, 'cockpit_steer_indeterminate');
  assert.match(error.message, /indeterminate/);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/steer').length, 1);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/start').length, 1, 'no automatic turn/start fallback');
  assert.equal(fake.seen('turn/interrupt'), null);
});

test('rejects a steer after the turn settles and writes no late frame', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  let captured = null;
  const { result, fake } = await runTurn((message, api) => handshake(api, message, () => complete(api)), {
    overrides: { onControl: handed => { captured = handed; } },
  });

  assert.equal(result.kind, 'ok');
  assert.ok(captured, 'the control seam is published for the live turn');
  const error = await captured.steer({ text: 'too late', id: 'late' }).then(() => null, value => value);
  assert.ok(error, 'a post-settlement steer must reject explicitly');
  assert.match(error.message, /no longer active/);
  assert.equal(error.code, 'cockpit_steer_unavailable');
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/steer').length, 0, 'no turn/steer frame is written after settlement');
});

test('never publishes a control seam when the native turn never starts', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const absent = '01a08df0-2222-7000-8000-000000000000';
  let controls = 0;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'thread/resume') {
      return api.send({ id: message.id, error: { code: -32600, message: `no rollout found for thread id ${absent}` } });
    }
    return handshake(api, message);
  }, { overrides: { nativeSessionId: absent, onControl: () => { controls += 1; } } });

  assert.equal(result.kind, 'error');
  assert.equal(controls, 0, 'a run that never owns a turn must not publish a control seam');
  assert.equal(fake.seen('turn/steer'), null);
});

test('validates the steer text and id bounds and refuses a non-function onControl', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const errors = [];
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/start') {
      api.reply(message.id, { turn: { id: 'tu-1' } });
      setTimeout(() => complete(api), 20);
      return undefined;
    }
    return handshake(api, message);
  }, {
    overrides: { onControl: handed => {
      handed.steer({ text: '   ' }).then(() => {}, value => errors.push(value));
      handed.steer({ text: 'x'.repeat(STEER_TEXT_CAP + 1) }).then(() => {}, value => errors.push(value));
      handed.steer({ text: 'ok', id: 'z'.repeat(STEER_ID_CAP + 1) }).then(() => {}, value => errors.push(value));
      handed.steer({ text: 'ok', id: 42 }).then(() => {}, value => errors.push(value));
    } },
  });

  assert.equal(result.kind, 'ok');
  assert.equal(errors.length, 4);
  assert.match(errors[0].message, /non-empty text/);
  assert.match(errors[1].message, /exceeds/);
  assert.match(errors[2].message, /steer id must be/);
  assert.match(errors[3].message, /steer id must be/);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/steer').length, 0, 'an invalid steer never reaches the wire');

  const bad = await runCodexInteractive({
    executable: 'codex.exe', prompt: 'hi', model: 'gpt-6-astra', onControl: 'nope',
    spawnFn: () => { throw new Error('must not spawn'); },
  });
  assert.equal(bad.kind, 'error');
  assert.match(bad.error, /onControl must be a function/);
});

test('a control seam and a steer never change a normally completed turn', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const seen = [];
  const { result, fake } = await runTurn((message, api) => handshake(api, message, () => {
    api.notify('item/agentMessage/delta', { threadId: 'th-1', turnId: 'tu-1', itemId: 'm1', delta: 'all done' });
    complete(api);
  }), {
    overrides: {
      onControl: () => { seen.push('control'); },
      onTrajectory: event => seen.push(event.phase),
    },
  });

  assert.equal(result.kind, 'ok');
  assert.equal(result.text, 'all done');
  assert.equal(seen[0], 'starting');
  assert.equal(seen.filter(entry => entry === 'control').length, 1);
  assert.equal(seen[seen.length - 1], 'completed');
  assert.equal(fake.seen('turn/interrupt'), null);
});

test('rejects an acknowledgement that names a different turn and never falls back', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  let steerPromise = null;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/steer') {
      api.reply(message.id, { turnId: 'tu-OTHER' });
      complete(api);
      return undefined;
    }
    return handshake(api, message);
  }, { overrides: { onControl: handed => { steerPromise = handed.steer({ text: 'mismatch', id: 's3' }); } } });

  assert.equal(result.kind, 'ok');
  assert.ok(steerPromise, 'the control seam is published for the live turn');
  const error = await steerPromise.then(() => null, value => value);
  assert.ok(error, 'a mismatched acknowledgement must never be reported as accepted');
  assert.equal(error.code, 'cockpit_steer_indeterminate');
  assert.match(error.message, /different turn/);
  assert.match(error.message, /tu-OTHER/);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/steer').length, 1);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/start').length, 1, 'no automatic turn/start fallback');
  assert.equal(fake.seen('turn/interrupt'), null);
});

test('rejects an acknowledgement with no turn id as indeterminate, never accepted', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  let steerPromise = null;
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/steer') {
      api.reply(message.id, {});
      complete(api);
      return undefined;
    }
    return handshake(api, message);
  }, { overrides: { onControl: handed => { steerPromise = handed.steer({ text: 'no ack id', id: 's4' }); } } });

  assert.equal(result.kind, 'ok');
  assert.ok(steerPromise);
  const error = await steerPromise.then(() => null, value => value);
  assert.ok(error, 'a missing acknowledgement id must never be reported as accepted');
  assert.equal(error.code, 'cockpit_steer_indeterminate');
  assert.match(error.message, /no turn id/);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/steer').length, 1);
  assert.equal(fake.requests.filter(entry => entry.method === 'turn/start').length, 1, 'no automatic turn/start fallback');
  assert.equal(fake.seen('turn/interrupt'), null);
});

test('publishes the control seam when turn/started arrives, ahead of item data', { timeout: NATIVE_CASE_TIMEOUT_MS }, async () => {
  const order = [];
  const { result, fake } = await runTurn((message, api) => {
    if (message.method === 'turn/start') {
      // Notifications may precede the RPC reply: the seam must already be ready for item data.
      api.notify('turn/started', { threadId: 'th-1', turn: { id: 'tu-1', status: 'inProgress' } });
      api.notify('item/started', { threadId: 'th-1', turnId: 'tu-1',
        item: { id: 'c1', type: 'commandExecution', command: 'rg -n x', cwd: WORKTREE, commandActions: [], status: 'inProgress' } });
      api.reply(message.id, { turn: { id: 'tu-1' } });
      complete(api);
      return undefined;
    }
    return handshake(api, message);
  }, {
    overrides: {
      onControl: () => { order.push('control'); },
      onTrajectory: event => { if (event.phase === 'tool') order.push('tool'); },
    },
  });

  assert.equal(result.kind, 'ok');
  assert.ok(fake.seen('turn/start'), 'the turn still starts only through the normal RPC');
  assert.deepEqual(order, ['control', 'tool'], 'the seam is published before item data');
});

// ---- trusted git environment seam -----------------------------------------

test('spawns with the exact trusted git env and an unchanged read-only sandbox', async () => {
  const gitEnv = { PATH: 'C:/git/helpers', WAYFARER_GIT_HELPER: 'approved' };
  const withEnv = await runTurn((message, api) => handshake(api, message, () => complete(api)), {
    overrides: { gitEnv },
  });

  assert.equal(withEnv.result.kind, 'ok');
  const { options: spawnOptions } = withEnv.fake.spawnCalls[0];
  // The exact object the backend approved: not a copy, merge or derived environment.
  assert.equal(spawnOptions.env, gitEnv);
  assert.deepEqual(spawnOptions.env, gitEnv);
  assert.equal(spawnOptions.env.PATH, 'C:/git/helpers');
  // The seam never touches the read-only posture or the turn lifecycle.
  assert.equal(withEnv.fake.seen('thread/start').params.sandbox, 'read-only');
  assert.deepEqual(withEnv.fake.seen('turn/start').params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(withEnv.fake.seen('turn/interrupt'), null);

  // Omitted means the inherited environment, still with no discovery inside the adapter.
  const withoutEnv = await runTurn((message, api) => handshake(api, message, () => complete(api)));
  assert.equal(withoutEnv.fake.spawnCalls[0].options.env, process.env);

  // A non-object seam is refused before spawn, like the sibling callback options.
  const rejected = await runCodexInteractive({
    executable: 'codex.exe', prompt: 'hi', model: 'gpt-6-astra', gitEnv: 'PATH=inherited',
    spawnFn: () => { throw new Error('must not spawn'); },
  });
  assert.equal(rejected.kind, 'error');
  assert.match(rejected.error, /gitEnv must be a plain object/);
});

// --- Build seam: the owned mutation helper ------------------------------------

const PLANNING_BUILD_URL = `http://127.0.0.1:4000${PLANNING_URL_PATH}`;

test('a Build planning seam adds only service_write and a noncontradictory guard', async () => {
  const { result, fake, threads } = await (async () => {
    let threadParams = null;
    const turn = await runTurn((message, api) => {
      if (message.method === 'thread/start') threadParams = message.params;
      return handshake(api, message, () => complete(api));
    }, { overrides: { mode: 'build',
      planningTools: { url: PLANNING_BUILD_URL, token: PLANNING_TOKEN, mode: 'build' } } });
    return { ...turn, threads: threadParams };
  })();

  assert.equal(result.kind, 'ok');
  // The guard is the Build posture, which keeps the orchestrator's own shell read-only but names
  // the bounded local implementation helper and the one gated mutation helper instead of a blanket
  // ban that would contradict them.
  assert.equal(threads.developerInstructions, PLANNING_BUILD_GUARD_INSTRUCTIONS);
  assert.match(threads.developerInstructions, /own shell stays read-only/);
  assert.match(threads.developerInstructions, /dsh_implement/);
  assert.match(threads.developerInstructions, /not a whole-machine migration/);
  assert.match(threads.developerInstructions, /service_write/);
  assert.match(threads.developerInstructions, /mcp__wayfarer_plan__claude_review/);
  assert.match(threads.developerInstructions, /explicit per-action approval/);
  assert.equal(/never ask a tool to edit/.test(threads.developerInstructions), false,
    'the Build guard must not keep the contradictory read-only ban');
  assert.match(threads.developerInstructions, /unsolicited, speculative or unrequested write/);
  // The posture is still read-only for the shell/file surface.
  assert.equal(threads.sandbox, 'read-only');
  assert.deepEqual(fake.seen('turn/start').params.sandboxPolicy, { type: 'readOnly', networkAccess: false });

  // Only the Build seam's enabled-tool list gains dsh_implement and service_write; env carries the
  // mode out of band.
  const overrideValue = fake.spawnCalls[0].args.find(a => a.includes('enabled_tools'));
  assert.match(overrideValue,
    /enabled_tools = \['chat_list', 'chat_read', 'chat_send', 'flash_inspect', 'agy_research', 'service_read', 'open_artifact', 'claude_review', 'worker_dispatch', 'workspace_inspect', 'dsh_implement', 'service_write'\]/);
  // The Build server's per-tool timeout must outlast the parent's 30-minute approval wait.
  assert.match(overrideValue, /tool_timeout_sec = 1860/);
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_MODE, 'build');
  assert.equal(JSON.stringify(fake.spawnCalls[0].args).includes('service_write'), true);
  assert.deepEqual(PLANNING_MCP_BUILD_ENABLED_TOOLS,
    ['chat_list', 'chat_read', 'chat_send', 'flash_inspect', 'agy_research', 'service_read', 'open_artifact', 'claude_review', 'worker_dispatch', 'workspace_inspect', 'dsh_implement', 'service_write']);

  // A plan-mode seam pins the trusted Plan mode and never names dsh_implement.
  const plan = await runTurn((message, api) => handshake(api, message, () => complete(api)), {
    overrides: { planningTools: { url: PLANNING_BUILD_URL, token: PLANNING_TOKEN } },
  });
  assert.equal(plan.fake.seen('thread/start').params.developerInstructions, PLANNING_GUARD_INSTRUCTIONS);
  assert.equal(plan.fake.seen('thread/start').params.developerInstructions.includes('service_write'), false);
  // The mode is always set to the trusted value now, so a stale ambient Build can never leak Plan's
  // tool list into a Build turn (or the reverse).
  assert.equal(plan.fake.spawnCalls[0].options.env.WAYFARER_PLAN_MODE, 'plan');
});

test('a Build seam sends its guard and tool config on thread/resume', async () => {
  const nativeId = '01a08df0-dddd-7ad1-8b5a-da26d4fbd424';
  const { result, fake } = await runTurn(
    (message, api) => handshake(api, message, () => complete(api, 'completed', undefined, nativeId)),
    { overrides: { nativeSessionId: nativeId, mode: 'build',
      planningTools: { url: PLANNING_BUILD_URL, token: PLANNING_TOKEN, mode: 'build' } } });

  assert.equal(result.kind, 'ok');
  const resume = fake.seen('thread/resume');
  assert.ok(resume, 'a nativeSessionId must resume');
  assert.equal(resume.params.developerInstructions, PLANNING_BUILD_GUARD_INSTRUCTIONS);
  assert.match(resume.params.developerInstructions, /service_write/);
  assert.equal(resume.params.sandbox, 'read-only');
  const overrideValue = fake.spawnCalls[0].args.find(a => a.includes('enabled_tools'));
  assert.match(overrideValue, /service_write/);
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_MODE, 'build');
});

test('a review-scope Codex seam is refused rather than downgraded to the Plan toolset', async () => {
  const reviewSeam = { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'review' };
  const { result, fake } = await runTurn((message, api) => handshake(api, message, () => complete(api)),
    { overrides: { mode: 'plan', planningTools: reviewSeam } });

  assert.equal(result.kind, 'ok');
  // Codex has no review-scope role, so the seam is treated as absent: the blanket delegation ban
  // stays and no owned MCP server is started at all.
  assert.equal(fake.seen('thread/start').params.developerInstructions, GUARD_INSTRUCTIONS);
  assert.equal(fake.spawnCalls[0].args.some(a => a.includes('wayfarer_plan')), false);
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_MODE, undefined);
});

test('a plan-mode Codex adapter never honors a Build seam claim', async () => {
  const buildSeam = { url: PLANNING_BUILD_URL, token: PLANNING_TOKEN, mode: 'build' };
  const { result, fake } = await runTurn((message, api) => handshake(api, message, () => complete(api)),
    { overrides: { mode: 'plan', planningTools: buildSeam } });

  assert.equal(result.kind, 'ok');
  // Same mode-agreement rule as the Claude adapter: a plan turn keeps the plan guard and tools.
  assert.equal(fake.seen('thread/start').params.developerInstructions, PLANNING_GUARD_INSTRUCTIONS);
  const overrideValue = fake.spawnCalls[0].args.find(a => a.includes('enabled_tools'));
  assert.equal(overrideValue.includes('service_write'), false);
  // The Plan bound is the same long per-tool bound now, so a review is never cut off; only the
  // mutation helper is withheld from the plan seam.
  assert.match(overrideValue, /tool_timeout_sec = 1860/);
  // A plan turn pins the trusted Plan mode even when the seam claims Build.
  assert.equal(fake.spawnCalls[0].options.env.WAYFARER_PLAN_MODE, 'plan');
  // The same seam on a Build turn does carry the mutation helper and the long Build timeout.
  const buildOverride = planningMcpOverride('build');
  assert.equal(buildOverride.includes('service_write'), true);
  assert.match(buildOverride, /tool_timeout_sec = 1860/);
});

/* ---------- planning prompt contract ---------- */
// The planning prompts must not re-state the blanket no-delegation ban that contradicts the owned
// helpers the turn is actually handed, and must not misdescribe the real helper processes. They
// keep the coherent rule: the turn owns orchestration, only the enumerated owned helpers are
// delegable, Flash/AGY/DSH are leaves, and only the Claude reviewer may use its scoped Flash/AGY
// helpers — never an arbitrary agent, another MCP server, or a recursive reviewer.
test('planning guard prompts drop the blanket ban and keep the scoped reviewer exception', () => {
  const constants = [['plan', PLANNING_GUARD_INSTRUCTIONS], ['build', PLANNING_BUILD_GUARD_INSTRUCTIONS]];
  for (const [label, text] of constants) {
    assert.doesNotMatch(text, /Do not spawn subagents/, label + ' must not restate the blanket subagent ban');
    assert.doesNotMatch(text, /do not delegate to Claude, DeepSeek/, label + ' must not blanket-ban the owned helpers');
    assert.doesNotMatch(text, /never a substitute for doing the work yourself/, label + ' must not deny the delegation it grants');
    assert.doesNotMatch(text, /not subagents|not a subagent|rather than a subagent/, label + ' must not misdescribe the real helper processes');
    assert.doesNotMatch(text, /never have them delegate onward/, label + ' must not blanket-ban the reviewer helper exception');
    assert.match(text, /own this turn as the orchestrator/i, label + ' must keep the orchestrator ownership rule');
    assert.match(text, /leaf helper/i, label + ' must name the leaf helpers');
    assert.match(text, /never spawn an arbitrary agent or subagent/i, label + ' must forbid arbitrary agents');
    assert.match(text, /never call any other MCP server or tool/i, label + ' must forbid other MCP tools');
    assert.match(text, /never start a nested reviewer/, label + ' must forbid recursive reviewers');
    assert.match(text, /Claude reviewer/, label + ' must name the Claude reviewer exception');
    assert.match(text, /scoped flash_inspect and agy_research/, label + ' must grant the reviewer its scoped helpers');
    assert.match(text, /nested-review/, label + ' must keep the reviewer recursion bar');
  }
  // Plan stays read-only with no local write path.
  assert.match(PLANNING_GUARD_INSTRUCTIONS, /Never create, modify, move, or delete files/);
  assert.doesNotMatch(PLANNING_GUARD_INSTRUCTIONS, /dsh_implement/, 'Plan must not offer local implementation');
  // Build keeps the read-only parent shell plus the authorized local and gated service paths.
  assert.match(PLANNING_BUILD_GUARD_INSTRUCTIONS, /Your own shell stays read-only/);
  assert.match(PLANNING_BUILD_GUARD_INSTRUCTIONS, /dsh_implement/);
  assert.match(PLANNING_BUILD_GUARD_INSTRUCTIONS, /per-action approval/);
  // The no-seam default ban is untouched by this relaxed planning seam.
  assert.match(GUARD_INSTRUCTIONS, /Do not spawn subagents or delegate to Claude, DeepSeek/);
});

const elicitationParams = (schema = { type: 'object', properties: {} }) => ({
  serverName: 'wayfarer_plan', threadId: 'th-1', turnId: 'tu-1', mode: 'form',
  message: 'Allow the bounded DSH task?', requestedSchema: schema,
});
const elicitationOverrides = { planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' } };
test('owned MCP consent honors allow/deny/cancel and does not change sandbox permissions', async () => {
  for (const decision of ['allow', 'deny', 'cancel']) {
    let reply;
    const { result, interactions, fake } = await runTurn((m, api) => handshake(api, m, async () => {
      reply = await api.ask('consent', 'mcpServer/elicitation/request', elicitationParams()); complete(api);
    }), { answer: { decision }, overrides: elicitationOverrides });
    assert.equal(result.kind, 'ok'); assert.equal(interactions[0].details.escalation, false);
    assert.match(interactions[0].message, /bounded DSH/);
    assert.deepEqual(reply.result, decision === 'allow' ? { action: 'accept', content: {} }
      : { action: decision === 'cancel' ? 'cancel' : 'decline' });
    assert.equal(fake.seen('thread/start').params.sandbox, 'read-only');
  }
});
test('owned MCP boolean and enum forms return validated typed content', async () => {
  let reply;
  await runTurn((m, api) => handshake(api, m, async () => {
    reply = await api.ask('form', 'mcpServer/elicitation/request', elicitationParams({type:'object', properties:{
      approved:{type:'boolean'}, scope:{type:'string',oneOf:[{const:'once',title:'This call only'}]}}, required:['approved','scope']})); complete(api);
  }), { answer:{answers:{mcp_0:{answers:['Yes']},mcp_1:{answers:['This call only']}}}, overrides:elicitationOverrides });
  assert.deepEqual(reply.result,{action:'accept',content:{approved:true,scope:'once'}});
});
test('foreign, stale and unsupported elicitation requests fail explicitly without fake approval', async () => {
  for (const patch of [{serverName:'foreign'}, {threadId:'wrong'}, {turnId:'wrong'}, {mode:'url'},
      {requestedSchema:{type:'object',properties:{secret:{type:'object'}}}}]) {
    let reply;
    const {interactions}=await runTurn((m,api)=>handshake(api,m,async()=>{
      reply=await api.ask('bad','mcpServer/elicitation/request',{...elicitationParams(),...patch});complete(api);
    }),{answer:{decision:'allow'},overrides:elicitationOverrides});
    assert.equal(reply.error.code,-32602);assert.equal(interactions.length,0);
  }
});

// Native top-level opt-in: these tests exercise the actual wire boundary, not a mock policy helper.
const nativePolicy = () => ({ profile: 'native', readRoots: [WORKTREE], writeRoots: [WORKTREE], protectedRoots: [WORKTREE + '/data/agent_config.json'] });

for (const mode of ['plan', 'build']) {
  test(`native ${mode} starts and resumes with scoped sandbox and inherited integrations`, async () => {
    for (const resume of [false, true]) {
      const nativeSessionId = '01977777-1234-7000-8000-000000000001';
      const { result, fake } = await runTurn((m, api) => handshake(api, m, () =>
        complete(api, 'completed', undefined, resume ? nativeSessionId : 'th-1')), {
        overrides: { mode, executionPolicy: nativePolicy(),
          ...(resume ? { nativeSessionId } : {}),
          planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' } },
      });
      assert.equal(result.kind, 'ok');
      const thread = fake.seen(resume ? 'thread/resume' : 'thread/start').params;
      const turn = fake.seen('turn/start').params;
      assert.equal(thread.sandbox, mode === 'build' ? 'workspace-write' : 'read-only');
      assert.equal(thread.cwd.replaceAll('\\', '/'), WORKTREE);
      assert.equal(turn.cwd.replaceAll('\\', '/'), WORKTREE);
      assert.equal(thread.approvalsReviewer, 'user');
      assert.equal(turn.approvalPolicy, 'on-request');
      assert.equal(turn.sandboxPolicy.type, mode === 'build' ? 'workspaceWrite' : 'readOnly');
      assert.equal(turn.sandboxPolicy.networkAccess, false);
      if (mode === 'build') {
        assert.deepEqual(turn.sandboxPolicy.writableRoots.map(p => p.replaceAll('\\', '/')), [WORKTREE]);
        assert.equal(turn.sandboxPolicy.excludeTmpdirEnvVar, true);
        assert.equal(turn.sandboxPolicy.excludeSlashTmp, true);
      } else assert.equal(turn.sandboxPolicy.writableRoots, undefined);
      const args = fake.spawnCalls[0].args;
      for (const ban of ['mcp_servers={}', 'hooks={}', 'features.multi_agent=false', 'tools.web_search=false']) {
        assert.ok(!args.includes(ban), ban);
      }
      const owned = args.find(a => a.includes('enabled_tools'));
      assert.match(owned, /worker_dispatch/);
      assert.match(owned, /workspace_inspect/);
      assert.equal(owned.includes('service_write'), mode === 'build');
      assert.match(thread.developerInstructions, /AGY-first/);
      assert.match(thread.developerInstructions, /Mode derives only from the parent capability/);
      assert.ok(thread.developerInstructions.includes(WORKTREE + '/data/agent_config.json'));
      assert.match(thread.developerInstructions, /direct tools/);
      assert.match(thread.developerInstructions, /data\/agent_config.json/);
      assert.match(thread.developerInstructions, /Preserve the protected roots/);
      assert.match(thread.developerInstructions, /cwd.*not.*sandbox/i);
      assert.doesNotMatch(thread.developerInstructions, /never call any other MCP|Your own shell stays read-only/);
      assert.match(thread.developerInstructions, mode === 'plan' ? /no implementation/i : /authorized.*edits.*tests/i);
    }
  });
}

test('native policy rejects malformed or broadened roots before spawning', async () => {
  for (const executionPolicy of [null, {}, { profile: 'legacy', readRoots: [], writeRoots: [] },
    { ...nativePolicy(), readRoots: ['relative'] }, { ...nativePolicy(), protectedRoots: ['relative'] }, { ...nativePolicy(), writeRoots: [] },
    { ...nativePolicy(), writeRoots: ['C:/dev'] },
    { ...nativePolicy(), writeRoots: [WORKTREE + '/../other'] },
    { ...nativePolicy(), writeRoots: [WORKTREE + '-other'] }]) {
    const fake = silentStartup();
    const result = await startupRun(fake, { mode: 'build', executionPolicy });
    assert.equal(result.kind, 'error');
    assert.match(result.error, /executionPolicy/);
    assert.equal(fake.spawnCalls.length, 0);
  }
  const fake = silentStartup();
  const result = await startupRun(fake, { executionPolicy: nativePolicy(),
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'review' } });
  assert.equal(result.kind, 'error');
  assert.equal(fake.spawnCalls.length, 0, 'a reviewer cannot opt in to native top-level capabilities');
});

test('native Build honors command, file and permission approval answers on the wire', async () => {
  for (const decision of ['allow', 'deny', 'cancel']) {
    for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
      'item/permissions/requestApproval', 'execCommandApproval', 'applyPatchApproval']) {
      const permissions = { fileSystem: { entries: [{ access: 'write',
        path: { type: 'path', path: WORKTREE } }] }, network: { enabled: true } };
      let reply;
      const { result, interactions } = await runTurn((m, api) => {
        if (m.method === 'turn/interrupt') return api.reply(m.id, {});
        return handshake(api, m, async () => {
          reply = await api.ask('approval', method, { threadId: 'th-1', turnId: 'tu-1',
            itemId: 'write', startedAtMs: 1, cwd: WORKTREE, command: 'node build.cjs',
            commandActions: [{ type: 'unknown' }], permissions, additionalPermissions: permissions });
          complete(api);
        });
      }, { answer: { decision }, overrides: { mode: 'build', executionPolicy: nativePolicy() } });
      assert.equal(result.kind, decision === 'cancel' ? 'rejected' : 'ok');
      if (method === 'item/permissions/requestApproval') {
        assert.deepEqual(reply.result, decision === 'allow' ? { permissions, scope: 'turn' } : { permissions: {} });
      } else if (method.startsWith('item/')) {
        assert.deepEqual(reply.result, { decision: { allow: 'accept', deny: 'decline', cancel: 'cancel' }[decision] });
      } else if (decision === 'deny') assert.ok(reply.result.decision.denied);
      else assert.equal(reply.result.decision, decision === 'allow' ? 'approved' : 'abort');
      assert.equal(interactions.length, 1);
    }
  }
});

test('native Plan refuses write grants and command escalation despite read display hints', async () => {
  const requests = [
    ['item/fileChange/requestApproval', { grantRoot: WORKTREE }],
    ['applyPatchApproval', {}],
    ['item/commandExecution/requestApproval', { commandActions: [{ type: 'read' }] }],
    ['execCommandApproval', { parsedCmd: [{ type: 'read' }] }],
    ...[
      { fileSystem: { write: [WORKTREE] } },
      { fileSystem: { entries: [{ access: 'write', path: { type: 'special', value: { kind: 'root' } } }] } },
      { network: { enabled: true } },
      { fileSystem: { futureWriteGrant: true } },
    ].map(permissions => ['item/permissions/requestApproval', { permissions }]),
  ];
  for (const [method, params] of requests) {
    let reply;
    const { result, interactions } = await runTurn((m, api) => handshake(api, m, async () => {
      reply = await api.ask('plan-write', method, { threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', ...params });
      complete(api);
    }), { answer: { decision: 'allow' }, overrides: { executionPolicy: nativePolicy() } });
    assert.equal(result.kind, 'ok');
    assert.equal(interactions[0].details.escalation, true);
    if (method.includes('permissions')) assert.deepEqual(reply.result, { permissions: {} });
    else if (method.startsWith('item/')) assert.equal(reply.result.decision, 'decline');
    else assert.ok(reply.result.decision.denied);
  }
});

test('native Build fails closed without an answer and keeps owned MCP elicitation separate', async () => {
  let denied, consent;
  const { result } = await runTurn((m, api) => handshake(api, m, async () => {
    denied = await api.ask('write', 'item/fileChange/requestApproval', { threadId: 'th-1', turnId: 'tu-1' });
    consent = await api.ask('consent', 'mcpServer/elicitation/request', elicitationParams());
    complete(api);
  }), { onInteraction: async p => p.action === 'tool_confirmation' ? { decision: 'allow' } : null,
    overrides: { mode: 'build', executionPolicy: nativePolicy(), ...elicitationOverrides } });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(denied.result, { decision: 'decline' });
  assert.deepEqual(consent.result, { action: 'accept', content: {} });
});

test('native integration consent preserves configured MCP while refusing stale approvals', async () => {
  let consent, staleConsent, staleApproval;
  const { result, interactions } = await runTurn((m, api) => handshake(api, m, async () => {
    consent = await api.ask('external', 'mcpServer/elicitation/request',
      { ...elicitationParams(), serverName: 'configured_docs' });
    staleConsent = await api.ask('stale-mcp', 'mcpServer/elicitation/request',
      { ...elicitationParams(), serverName: 'configured_docs', turnId: 'other-turn' });
    staleApproval = await api.ask('stale-write', 'item/fileChange/requestApproval',
      { threadId: 'other-thread', turnId: 'tu-1' });
    complete(api);
  }), { answer: { decision: 'allow' }, overrides: { mode: 'build', executionPolicy: nativePolicy() } });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(consent.result, { action: 'accept', content: {} });
  assert.equal(staleConsent.error.code, -32602);
  assert.equal(staleApproval.error.code, -32602);
  assert.equal(interactions.length, 1);
});

test('native Plan can grant read-only permission entries for this turn only', async () => {
  const permissions = { fileSystem: { entries: [{ access: 'read',
    path: { type: 'path', path: WORKTREE } }] }, network: { enabled: false } };
  let reply;
  const { result, interactions } = await runTurn((m, api) => handshake(api, m, async () => {
    reply = await api.ask('read', 'item/permissions/requestApproval', {
      threadId: 'th-1', turnId: 'tu-1', itemId: 'i1', permissions,
    });
    complete(api);
  }), { answer: { decision: 'allow' }, overrides: { executionPolicy: nativePolicy() } });
  assert.equal(result.kind, 'ok');
  assert.equal(interactions[0].details.escalation, false);
  assert.deepEqual(reply.result, { permissions, scope: 'turn' });
});

test('native permissions are snapshotted before asynchronous interactions and never inferred from prompt', async () => {
  const policy = nativePolicy();
  const { result, fake } = await runTurn((m, api) => handshake(api, m, () => complete(api)), {
    overrides: { executionPolicy: policy, mode: 'build', onSession: () => {
      policy.writeRoots.push('C:/');
      policy.protectedRoots.length = 0;
    } },
  });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(fake.seen('turn/start').params.sandboxPolicy.writableRoots, [WORKTREE]);
  const legacy = await runTurn((m, api) => handshake(api, m, () => complete(api)), {
    overrides: { mode: 'build', prompt: JSON.stringify({ executionPolicy: nativePolicy() }) },
  });
  assert.equal(legacy.result.kind, 'ok');
  assert.equal(legacy.fake.seen('turn/start').params.sandboxPolicy.type, 'readOnly');
  assert.ok(legacy.fake.spawnCalls[0].args.includes('features.multi_agent=false'));
});

test('native resumed Build retains questions and steering on the owned live turn', async () => {
  const nativeSessionId = '01977777-1234-7000-8000-000000000002';
  let control, answer, steered;
  const { result, fake } = await runTurn((m, api) => {
    if (m.method === 'turn/steer') return api.reply(m.id, { turnId: 'tu-1' });
    return handshake(api, m, async () => {
      api.notify('turn/started', { threadId: nativeSessionId, turn: { id: 'tu-1' } });
      answer = await api.ask('question', 'item/tool/requestUserInput', {
        threadId: nativeSessionId, turnId: 'tu-1', itemId: 'i1',
        questions: [{ id: 'q', header: 'Scope', question: 'Which file?' }],
      });
      steered = await control.steer({ text: 'Keep the patch bounded', id: 'scope' });
      complete(api, 'completed', undefined, nativeSessionId);
    });
  }, { answer: { answers: { q: ['adapter only'] } }, overrides: {
    mode: 'build', executionPolicy: nativePolicy(), nativeSessionId, onControl: value => { control = value; },
  } });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(answer.result, { answers: { q: { answers: ['adapter only'] } } });
  assert.equal(steered.status, 'accepted');
  assert.equal(fake.seen('turn/steer').params.threadId, nativeSessionId);
  assert.equal(fake.requests.filter(r => r.method === 'turn/start').length, 1);
  assert.equal(fake.seen('thread/start'), null);
});

for (const resume of [false, true]) {
  test(`threadTitle names the verified ${resume ? 'resumed' : 'new'} session without rewriting the task`, async () => {
    const nativeSessionId = '01977777-1234-7000-8000-000000000004';
    const threadTitle = 'Wayfarer: inspect the dashboard';
    const prompt = 'Git trust for this workspace is process-scoped, never persistent:\nTask: inspect the dashboard.';
    let persisted = false, persistedWhenNamed = false;
    const { result, fake } = await runTurn((m, api) => {
      if (m.method === 'thread/name/set') {
        persistedWhenNamed = persisted;
        return api.reply(m.id, {});
      }
      return handshake(api, m, () => complete(api, 'completed', undefined, resume ? nativeSessionId : 'th-1'));
    }, { overrides: { threadTitle, prompt, ...(resume ? { nativeSessionId } : {}),
      onSession: () => { persisted = true; } } });
    assert.equal(result.kind, 'ok');
    assert.equal(persistedWhenNamed, true);
    assert.deepEqual(fake.seen('thread/name/set').params, {
      threadId: resume ? nativeSessionId : 'th-1', name: threadTitle,
    });
    assert.equal(fake.requests.filter(r => r.method === 'thread/name/set').length, 1);
    assert.deepEqual(fake.seen('turn/start').params.input, [{ type: 'text', text: prompt }]);
    assert.equal(fake.seen(resume ? 'thread/resume' : 'thread/start').params.developerInstructions, GUARD_INSTRUCTIONS);
  });
}

test('threadTitle rejection or missing reply never blocks the main turn or leaks a rejection', async () => {
  for (const outcome of ['reject', 'silent']) {
    const { value, rejections } = await withRejectionTrap(() => runTurn((m, api) => {
      if (m.method === 'thread/name/set') {
        if (outcome === 'reject') api.send({ id: m.id, error: { code: -32601, message: 'unsupported naming' } });
        return;
      }
      return handshake(api, m, () => complete(api));
    }, { overrides: { threadTitle: 'The actual conversation', timeoutMs: 1000 } }));
    assert.ok(value.fake.seen('thread/name/set'));
    assert.equal(value.result.kind, 'ok');
    assert.equal(value.fake.requests.filter(r => r.method === 'turn/start').length, 1);
    assert.deepEqual(rejections, []);
  }
});

test('threadTitle is optional, bounded, single-line, and never derived from prompt text', async () => {
  for (const threadTitle of [undefined, null, '', '  \n\t ', 123, { name: 'wrong shape' }]) {
    const { result, fake } = await runTurn((m, api) => handshake(api, m, () => complete(api)),
      { overrides: { threadTitle } });
    assert.equal(result.kind, 'ok');
    assert.equal(fake.seen('thread/name/set'), null);
  }
  const { result, fake } = await runTurn((m, api) => {
    if (m.method === 'thread/name/set') return api.reply(m.id, {});
    return handshake(api, m, () => complete(api));
  }, { overrides: { threadTitle: 'Wayfarer\n\t' + 'x'.repeat(1000) } });
  assert.equal(result.kind, 'ok');
  const name = fake.seen('thread/name/set').params.name;
  assert.ok(name.length > 0 && name.length <= 200);
  assert.doesNotMatch(name, /[\x00-\x1f\x7f]/);
});

test('threadTitle never renames an unverified or unrecorded native session', async () => {
  const nativeSessionId = '01977777-1234-7000-8000-000000000005';
  for (const failure of ['wrong-id', 'persistence']) {
    const { result, fake } = await runTurn((m, api) => {
      if (m.method === 'thread/resume' && failure === 'wrong-id') {
        return api.reply(m.id, { thread: { id: 'another-thread' } });
      }
      return handshake(api, m);
    }, { overrides: { nativeSessionId, threadTitle: 'Do not rename another session',
      onSession: () => { if (failure === 'persistence') throw new Error('not recorded'); } } });
    assert.equal(result.kind, 'error');
    assert.equal(fake.seen('thread/name/set'), null);
    assert.equal(fake.seen('turn/start'), null);
  }
});


test('native additional-workspace approval stays turn-scoped and does not broaden the initial sandbox', async () => {
  const permissions = { fileSystem: { entries: [{ access: 'write', path: { type: 'path', path: WORKTREE + '-licensing' } }] } };
  for (const mode of ['plan', 'build']) {
    let reply;
    const { result, fake, interactions } = await runTurn((m, api) => handshake(api, m, async () => {
      reply = await api.ask('extra-workspace', 'item/permissions/requestApproval', { threadId: 'th-1', turnId: 'tu-1', permissions });
      complete(api);
    }), { answer: { decision: 'allow' }, overrides: { mode, executionPolicy: nativePolicy() } });
    assert.equal(result.kind, 'ok');
    assert.equal(interactions.length, 1);
    assert.deepEqual(reply.result, mode === 'build' ? { permissions, scope: 'turn' } : { permissions: {} });
    if (mode === 'build') {
      assert.deepEqual(fake.seen('turn/start').params.sandboxPolicy.writableRoots, [WORKTREE]);
      assert.match(fake.seen('thread/start').params.developerInstructions, /request_permissions/);
    }
  }
});


test('session approval preserves exactly the requested profile and is rejected in Plan', async () => {
  const permissions = { fileSystem: { entries: [{ access: 'write', path: { type: 'path', path: WORKTREE + '-approved' } }] } };
  for (const mode of ['plan', 'build']) {
    let reply;
    const { interactions } = await runTurn((m, api) => handshake(api, m, async () => {
      reply = await api.ask('grant', 'item/permissions/requestApproval', {
        threadId: 'th-1', turnId: 'tu-1', permissions }); complete(api);
    }), { answer: { decision: 'allow_session' }, overrides: { mode, executionPolicy: nativePolicy() } });
    assert.equal(interactions[0].details.canAllowSession, mode === 'build');
    assert.deepEqual(JSON.parse(interactions[0].details.requestedAccess), permissions);
    assert.deepEqual(reply.result, mode === 'build' ? { permissions, scope: 'session' } : { permissions: {} });
  }
});

test('command session choice must be offered; it never installs an exec-policy amendment', async () => {
  for (const offered of [true, false]) {
    let reply;
    const { interactions } = await runTurn((m, api) => handshake(api, m, async () => {
      reply = await api.ask('cmd', 'item/commandExecution/requestApproval', {
        threadId: 'th-1', turnId: 'tu-1', command: 'node --test',
        availableDecisions: offered ? ['accept', 'acceptForSession', 'cancel']
          : ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['node'] } }, 'cancel'] });
      complete(api);
    }), { answer: { decision: 'allow_session' }, overrides: { mode: 'build', executionPolicy: nativePolicy() } });
    assert.equal(interactions[0].details.canAllowSession, offered);
    assert.deepEqual(reply.result, { decision: offered ? 'acceptForSession' : 'decline' });
  }
});

test('oversized permission profiles cannot become hidden session grants', async () => {
  let reply;
  const { interactions } = await runTurn((m, api) => handshake(api, m, async () => {
    reply = await api.ask('large', 'item/permissions/requestApproval', {
      threadId: 'th-1', turnId: 'tu-1', permissions: { fileSystem: { write: ['x'.repeat(2000)] } } });
    complete(api);
  }), { answer: { decision: 'allow_session' }, overrides: { mode: 'build', executionPolicy: nativePolicy() } });
  assert.equal(interactions[0].details.canAllowSession, false);
  assert.deepEqual(reply.result, { permissions: {} });
});

test('owned worker consent config is explicit and does not auto-approve services or other servers', () => {
  for (const mode of ['plan', 'build']) {
    const config = planningMcpOverride(mode);
    for (const name of ['worker_dispatch', 'workspace_inspect', 'flash_inspect', 'agy_research'])
      assert.ok(config.includes(name + ' = { approval_mode = "approve" }'));
    for (const name of ['service_write', 'chat_send', 'claude_review'])
      assert.ok(!config.includes(name + ' = { approval_mode = "approve" }'));
    assert.ok(!config.includes('default_tools_approval_mode'));
  }
});


const trustedCodexPolicy = () => ({ profile: 'native', trustedProject: true,
  workspaceId: 'project-one', revision: '0123456789abcdef', networkAccess: true,
  readRoots: [WORKTREE], writeRoots: [WORKTREE, 'C:/dev/other-project'],
  gitRoots: ['C:/dev/git-metadata'], cacheRoots: ['C:/dev/project-cache'],
  protectedRoots: ['C:/dev/protected-project'] });

test('trusted project Codex grants match start/resume and turn, with Plan remaining read-only', async () => {
  for (const mode of ['plan', 'build']) for (const networkAccess of [false, true]) for (const resume of [false, true]) {
    const policy = { ...trustedCodexPolicy(), networkAccess };
    const nativeSessionId = '01977777-1234-7000-8000-000000000001';
    const { result, fake } = await runTurn((m, api) => handshake(api, m, () =>
      complete(api, 'completed', undefined, resume ? nativeSessionId : 'th-1')), {
      overrides: { mode, executionPolicy: policy, ...(resume ? { nativeSessionId } : {}) } });
    assert.equal(result.kind, 'ok', result.error);
    const thread = fake.seen(resume ? 'thread/resume' : 'thread/start').params;
    const turn = fake.seen('turn/start').params;
    const roots = mode === 'build' ? [...policy.writeRoots, ...policy.gitRoots, ...policy.cacheRoots] : [];
    assert.deepEqual(thread.config['sandbox_workspace_write.writable_roots'], roots);
    assert.equal(thread.config['sandbox_workspace_write.network_access'], networkAccess);
    assert.equal(turn.sandboxPolicy.networkAccess, networkAccess);
    assert.deepEqual(turn.sandboxPolicy.writableRoots || [], roots);
    assert.equal(thread.approvalsReviewer, 'user');
    assert.equal(turn.approvalPolicy, 'on-request');
  }
});

test('trusted project Codex rejects malformed scope and protected grant overlaps before spawn', async () => {
  for (const patch of [{ trustedProject: 'true' }, { workspaceId: '' }, { revision: 3 },
    { networkAccess: 'yes' }, { cacheRoots: 'all' }, { gitRoots: ['relative'] },
    { writeRoots: [WORKTREE, 'C:/dev/other/../protected-project'] },
    { cacheRoots: ['C:/dev/protected-project/cache'] }, { gitRoots: ['C:/dev'] },
    { protectedRoots: [WORKTREE + '/secret'] }]) {
    let spawned = false;
    const outcome = await runCodexInteractive({ executable: 'fake', model: 'test-model', prompt: 'test', mode: 'build', worktree: WORKTREE,
      executionPolicy: { ...trustedCodexPolicy(), ...patch }, spawnFn: () => { spawned = true; throw Error('unexpected spawn'); } });
    assert.equal(spawned, false, JSON.stringify(patch));
    assert.equal(outcome.kind, 'error');
  }
});

test('trusted project Codex protected approvals cannot be expanded by human allow', async () => {
  for (const [method, params] of [
    ['item/permissions/requestApproval', { permissions: { fileSystem: { write: ['C:/dev'] } } }],
    ['item/fileChange/requestApproval', { grantRoot: 'C:/dev/protected-project', fileChanges: {} }],
    ['item/commandExecution/requestApproval', { command: 'rm C:/dev/protected-project/file', cwd: WORKTREE }],
  ]) {
    let reply;
    const { result } = await runTurn((m, api) => handshake(api, m, async () => {
      reply = await api.ask('protected', method, params); complete(api);
    }), { answer: { decision: 'allow' }, overrides: { mode: 'build', executionPolicy: trustedCodexPolicy() } });
    assert.equal(result.kind, 'ok');
    assert.deepEqual(reply.result, method.includes('permissions') ? { permissions: {} } : { decision: 'decline' });
  }
});

test('trusted project Codex retains legacy behavior without opt-in and describes workspace IDs', async () => {
  const executionPolicy = { ...nativePolicy(), networkAccess: true, cacheRoots: ['C:/outside-cache'], gitRoots: ['C:/outside-git'] };
  const { result, fake } = await runTurn((m, api) => handshake(api, m, () => complete(api)), {
    overrides: { mode: 'build', executionPolicy, planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' } } });
  assert.equal(result.kind, 'ok');
  assert.deepEqual(fake.seen('turn/start').params.sandboxPolicy.writableRoots, [WORKTREE]);
  assert.equal(fake.seen('turn/start').params.sandboxPolicy.networkAccess, false);
  assert.match(fake.seen('thread/start').params.developerInstructions, /workspaceId\?:string.*parent-provided.*never a raw path/);
});

test('trusted project Codex rejects sparse roots and handles canonical UNC grants', async () => {
  for (const patch of [{ readRoots: new Array(1) }, { cacheRoots: new Array(1) },
    { revision: 'not-a-revision' }, { gitRoots: ['C:/metadata:stream'] }]) {
    let spawned = false;
    const outcome = await runCodexInteractive({ executable: 'fake', model: 'test-model', prompt: 'test', mode: 'build',
      worktree: WORKTREE, executionPolicy: { ...trustedCodexPolicy(), ...patch },
      spawnFn: () => { spawned = true; throw Error('unexpected spawn'); } });
    assert.equal(spawned, false); assert.equal(outcome.kind, 'error');
    assert.match(outcome.error, /executionPolicy/);
  }
  const policy = { ...trustedCodexPolicy(), gitRoots: ['\\\\server\\share\\metadata'] };
  const { result, fake } = await runTurn((m, api) => handshake(api, m, () => complete(api)), {
    overrides: { mode: 'build', executionPolicy: policy } });
  assert.equal(result.kind, 'ok', result.error);
  assert.ok(fake.seen('turn/start').params.sandboxPolicy.writableRoots.includes(policy.gitRoots[0]));
});
