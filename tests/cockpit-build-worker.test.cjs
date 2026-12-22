'use strict';

// Focused tests for the Build-only bounded local implementation helper (`dsh_implement`) in
// cockpit-chat.cjs, plus the plan shim's exact schema/tool-list/timeout for it.
//
// Everything runs against the real route table over a loopback server with the DSH runner injected
// through the documented `runners.dsh` seam. Nothing here spawns a real DSH process, reaches the
// network or edits a file: the mock DSH runner only records the arguments it received.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
const shim = require('../src/workers/cockpit-plan-mcp.cjs');

const TOKEN = 'build-worker-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';

// wayfarer_dsh owns the protected-file guard; reading its list and running it needs no provider call.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';
const python = (script, ...args) => execFileSync(PYTHON, ['-c', script, ...args], { cwd: path.join(__dirname, '..'),
  timeout: 20000, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }).trim();
const protectedFragments = () => JSON.parse(python(
  'import json; from wayfarer_dsh import worker; print(json.dumps(worker.PROTECTED_FRAGMENTS))'));
const guardVerdict = paths => python(`
import json, sys
from wayfarer_dsh import worker
try:
    worker.refuse_protected_targets(json.loads(sys.argv[1]))
    print("allowed")
except worker.DshWorkerRefusal as error:
    print("refused: " + str(error))
`, JSON.stringify(paths));
const normalized = text => String(text).replace(/\//g, path.sep);
const namesFragment = (text, fragment) => normalized(text).includes(normalized(fragment));

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-build-worker-'));

const cleanups = [];
afterEach(async () => {
  const pending = cleanups.splice(0);
  for (const entry of pending.reverse()) {
    try { await entry(); } catch { /* teardown is best-effort */ }
  }
});

function request(port, requestPath, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? null
      : Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    const headers = { ...(options.headers || {}) };
    if (body) { headers['content-type'] = 'application/json'; headers['content-length'] = body.length; }
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method: options.method || 'GET', headers },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed, raw });
        });
      });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

async function mount(options) {
  const stateRoot = options.stateRoot || tempDir();
  const chat = createCockpitChat({
    stateRoot, worktree: stateRoot, authorize,
    runners: options.runners, interactiveRunners: options.interactiveRunners,
    onUsage: options.onUsage, services: options.services, nativeBudget: options.nativeBudget,
  });
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { res.statusCode = 400; res.end(); return; }
    Promise.resolve(chat.handle(req, res, url, {})).catch(() => {
      try { if (!res.headersSent) { res.statusCode = 500; res.end(); } } catch { /* gone */ }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await chat.close();
  });
  return { chat, port: server.address().port, stateRoot };
}

const dashboardHeaders = () => ({ 'x-dashboard-token': TOKEN, origin: ORIGIN });

async function waitIdle(port, sessionId) {
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    const found = await request(port, `${BASE}/${sessionId}`, { headers: { 'x-dashboard-token': TOKEN } });
    if (found.body && found.body.session && found.body.session.activeTurn === null) return found.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('turn did not settle');
}

async function newSession(port, body) {
  const created = await request(port, BASE, { method: 'POST', headers: dashboardHeaders(), body });
  assert.equal(created.status, 200, created.raw);
  return created.body.session;
}

async function startTurn(port, sessionId, body) {
  const accepted = await request(port, `${BASE}/${sessionId}/turns`,
    { method: 'POST', headers: dashboardHeaders(), body });
  assert.equal(accepted.status, 202, accepted.raw);
  return accepted.body;
}

function toolCall(tools, tool, args, headers = {}) {
  const url = new URL(tools.url);
  return request(Number(url.port), url.pathname, { method: 'POST',
    headers: { authorization: `Bearer ${tools.token}`, ...headers }, body: { tool, arguments: args } });
}

function adapter(script) {
  const runner = props => Promise.resolve(script(props));
  runner.available = () => true;
  return runner;
}

const fakeCli = () => ({ findCli: kind => (kind === 'codex' || kind === 'claude' ? `${kind}.exe` : null) });

/** A mock DSH runner that records its calls and never spawns anything. */
function makeDsh(options = {}) {
  const calls = [];
  const runner = props => {
    calls.push(props);
    if (options.behavior) return options.behavior(props, calls.length);
    return Promise.resolve({ status: 'completed', text: 'DSH-DONE', model: 'deepseek-flash',
      provider: 'dsh', usage: { input_tokens: 5, output_tokens: 7, cached_tokens: 1 } });
  };
  runner.available = () => options.available !== false;
  runner.writeCapable = options.writeCapable === true;
  runner.calls = calls;
  return runner;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a Build Codex turn delegates local implementation to a ready write-capable DSH runner', async () => {
  const dsh = makeDsh({ writeCapable: true });
  const state = { prompt: '', tools: null, response: null, duplicate: null };
  const codex = adapter(async props => {
    state.prompt = props.prompt;
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'fix the router bug' });
    state.duplicate = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'fix the router bug' });
    return { text: 'BUILT', model: 'gpt-6-astra', nativeSessionId: '01a08df0-dddd-7ad1-8b5a-da26d4fbd424' };
  });
  const usage = [];
  const { port, stateRoot } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex },
    onUsage: event => usage.push(event) });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'implement it', provider: 'codex', mode: 'build' });
  const settled = await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'build');
  assert.match(state.prompt, /dsh_implement/);
  assert.equal(dsh.calls.length, 1, 'an identical prompt never executes twice');
  assert.equal(dsh.calls[0].allowEdits, true);
  assert.equal(dsh.calls[0].worktree, stateRoot, 'the server-selected worktree is exact');
  assert.equal(dsh.calls[0].timeoutMs, 1800000);
  assert.equal(dsh.calls[0].model, 'deepseek-flash');
  assert.ok(dsh.calls[0].prompt.includes('fix the router bug'));
  assert.ok(dsh.calls[0].prompt.includes('do not delegate to any other agent'));
  assert.ok(dsh.calls[0].prompt.includes('Authorized task:'));

  assert.equal(state.response.status, 200);
  assert.equal(state.response.body.text, 'DSH-DONE');
  assert.equal(state.response.body.isError, undefined);
  assert.equal(state.duplicate.body.text, 'DSH-DONE', 'the duplicate shares the one result');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].value.model, 'deepseek-flash');
  assert.equal(usage[0].value.usage.input_tokens, 5);
  assert.equal(usage[0].value.usage.output_tokens, 7);

  assert.equal(settled.messages.at(-1).provider, 'codex');
  const sessions = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions;
  const child = sessions.find(entry => entry.parentSessionId === session.id);
  const detail = (await request(port, `${BASE}/${child.id}`, { headers: { 'x-dashboard-token': TOKEN } })).body.session;
  assert.equal(detail.messages.at(-1).content, 'DSH-DONE');
  assert.equal(detail.messages.at(-1).provider, 'dsh');

  assert.equal(settled.nativeSessions.codex.policy, 'native-v8.build-orchestrator.parent.top');

  const caps = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.capabilities;
  assert.equal(caps.executionProfile, 'restricted', 'legacy mounts do not opt into the native execution profile');
  assert.equal(caps.dshWriteCapable, true, 'the UI reads the write-capability boolean');
  assert.deepEqual(caps.localImplementation,
    { available: true, provider: 'dsh', scope: 'selected-worktree', tool: 'dsh_implement' });
});

test('a repeated local task joins its first run without spending a second budget slot', async () => {
  const dsh = makeDsh({ writeCapable: true, behavior: (props, n) => Promise.resolve({ status: 'completed',
    text: `RUN-${n}`, model: 'deepseek-flash', provider: 'dsh' }) });
  const otherWorktree = tempDir();
  const replies = [];
  const codex = adapter(async props => {
    for (const args of [{ prompt: 'fix it' }, { prompt: 'fix it' }, { prompt: 'fix it', worktree: otherWorktree },
      { prompt: 'fix it', worktree: otherWorktree }, { prompt: 'one task too many' }]) {
      replies.push(await toolCall(props.planningTools, 'dsh_implement', args));
    }
    return { text: 'BUILT', model: 'gpt-6-astra' };
  });
  const { port, stateRoot } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex },
    nativeBudget: { maxRequests: 2 } });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'implement it', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.deepEqual(replies.slice(0, 4).map(reply => reply.body.text), ['RUN-1', 'RUN-1', 'RUN-2', 'RUN-2']);
  assert.deepEqual(dsh.calls.map(entry => entry.worktree), [stateRoot, otherWorktree],
    'the same prompt in another worktree is different work');
  assert.equal(replies[4].status, 429, 'two distinct tasks used exactly the two slots');
  assert.equal(replies[4].body.error.code, 'planning_budget');
});

test('a burst of worker events is checkpointed once, not once per event', async t => {
  const EVENTS = 200;
  const dsh = makeDsh({ writeCapable: true, behavior: async props => {
    for (let index = 0; index < EVENTS; index += 1) {
      props.onEvent({ phase: 'start', name: 'Read', summary: `step ${index}`, status: 'start' });
    }
    return { status: 'completed', text: 'DONE', model: 'deepseek-flash', provider: 'dsh' };
  } });
  const codex = adapter(async props => {
    await toolCall(props.planningTools, 'dsh_implement', { prompt: 'fix it' });
    return { text: 'BUILT', model: 'gpt-6-astra' };
  });
  const { port, stateRoot } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'build' });
  const file = path.join(stateRoot, 'cockpit-chat.json');
  const rename = t.mock.method(fs.promises, 'rename'); // every store write ends in one atomic rename
  await startTurn(port, session.id, { text: 'implement it', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);
  const writes = rename.mock.calls.filter(entry => entry.arguments[1] === file).length;
  assert.ok(writes > 0 && writes < 30, `${writes} full-history writes for ${EVENTS} events`);
  const child = JSON.parse(fs.readFileSync(file, 'utf8')).sessions.find(entry => entry.parentSessionId === session.id);
  assert.equal(child.messages.at(-1).content, 'DONE');
});

test('Plan and a reviewer role are denied the local implementation helper', async () => {
  const planDsh = makeDsh({ writeCapable: true });
  const planState = { response: null };
  const planCodex = adapter(async props => {
    planState.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'edit this' });
    return { text: 'planned', model: 'gpt-6-astra' };
  });
  const planMount = await mount({ runners: { ...fakeCli(), dsh: planDsh }, interactiveRunners: { codex: planCodex } });
  const planSession = await newSession(planMount.port, { mode: 'plan' });
  await startTurn(planMount.port, planSession.id, { text: 'plan only', provider: 'codex', mode: 'plan' });
  await waitIdle(planMount.port, planSession.id);
  assert.equal(planState.response.status, 400);
  assert.equal(planState.response.body.error.code, 'planning_tool_unknown');
  assert.equal(planDsh.calls.length, 0, 'a plan turn never reaches the local implementation runner');

  const reviewDsh = makeDsh({ writeCapable: true });
  const reviewState = { response: null, tools: null };
  const claude = adapter(async props => {
    reviewState.tools = props.planningTools;
    reviewState.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'edit this' });
    return { text: 'reviewed', model: 'claude-opus-5' };
  });
  const reviewMount = await mount({ runners: { ...fakeCli(), dsh: reviewDsh }, interactiveRunners: { claude } });
  const reviewSession = await newSession(reviewMount.port, { mode: 'plan' });
  await startTurn(reviewMount.port, reviewSession.id, { text: 'spawn Opus to review the diff', provider: 'auto', mode: 'plan' });
  await waitIdle(reviewMount.port, reviewSession.id);
  assert.equal(reviewState.tools.mode, 'review');
  assert.equal(reviewState.response.status, 400);
  assert.equal(reviewState.response.body.error.code, 'planning_tool_unknown');
  assert.equal(reviewDsh.calls.length, 0, 'a reviewer never reaches the local implementation runner');
});

test('an unavailable or non-write-capable DSH runner refuses honestly without launching', async () => {
  for (const options of [{ available: false, writeCapable: true }, { available: true, writeCapable: false }]) {
    const dsh = makeDsh(options);
    const state = { response: null };
    const codex = adapter(async props => {
      state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'edit this' });
      return { text: 'ok', model: 'gpt-6-astra' };
    });
    const held = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex },
      services: { validateServiceArgs: () => ({ ok: true, value: {} }), runServiceRead: async () => ({ text: 'r', status: 200 }) } });
    const session = await newSession(held.port, { mode: 'build' });
    await startTurn(held.port, session.id, { text: 'edit', provider: 'codex', mode: 'build' });
    await waitIdle(held.port, session.id);
    assert.equal(state.response.body.isError, true);
    assert.match(state.response.body.text, /not available/i);
    assert.equal(dsh.calls.length, 0);
  }
});

test('a failed local implementation is reported truthfully and its usage is billed once', async () => {
  const dsh = makeDsh({ writeCapable: true, behavior: () => Promise.resolve({ status: 'error',
    kind: 'boom', text: 'the worker failed after editing one file', model: 'deepseek-flash',
    provider: 'dsh', usage: { input_tokens: 3, output_tokens: 4 } }) });
  const state = { response: null };
  const codex = adapter(async props => {
    state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'do the risky thing' });
    return { text: 'ok', model: 'gpt-6-astra' };
  });
  const usage = [];
  const { port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex },
    onUsage: event => usage.push(event) });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'edit', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.response.body.isError, true);
  assert.equal(state.response.body.text, 'the worker failed after editing one file');
  assert.equal(usage.length, 1, 'a failed run is still billed exactly once');
  assert.equal(usage[0].value.usage.input_tokens, 3);
});

test('a second distinct local task is refused while the writer lease is held', async () => {
  let releaseFirst = null;
  const dsh = makeDsh({ writeCapable: true, behavior: (props, n) => {
    if (n === 1) return new Promise(resolve => {
      releaseFirst = () => resolve({ status: 'completed', text: 'A-DONE', model: 'deepseek-flash', provider: 'dsh' });
    });
    return Promise.resolve({ status: 'completed', text: 'B-DONE', model: 'deepseek-flash', provider: 'dsh' });
  } });
  const state = { first: null, second: null };
  const codex = adapter(async props => {
    const first = toolCall(props.planningTools, 'dsh_implement', { prompt: 'task A' });
    await sleep(50);
    state.second = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'task B' });
    releaseFirst();
    state.first = await first;
    return { text: 'ok', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'edit', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.second.body.isError, true);
  assert.match(state.second.body.text, /busy/i);
  assert.equal(dsh.calls.length, 1, 'the busy task never reaches the runner');
  assert.equal(state.first.body.text, 'A-DONE');
});

test('a cancelled local implementation is not a success and the same mounted writer can proceed once idle', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const dsh = makeDsh({ writeCapable: true, behavior: props => {
    if (!props.prompt.includes('cancel me')) {
      return Promise.resolve({ status: 'completed', text: 'DSH-DONE', model: 'deepseek-flash', provider: 'dsh' });
    }
    return new Promise(resolve => {
      // The runner has really started (the writer lease is held and the live capability is wired),
      // so the test can cancel the parent turn deterministically while this run is in flight.
      started();
      props.signal.addEventListener('abort', () => resolve({ status: 'aborted', kind: 'aborted',
        text: '', model: 'deepseek-flash', provider: 'dsh' }), { once: true });
    });
  } });
  const state = { response: null, sawEdits: null, retry: null };
  let markToolSettled;
  const toolSettled = new Promise(resolve => { markToolSettled = resolve; });
  const codex = adapter(async props => {
    state.sawEdits = state.sawEdits || props.planningTools.mode;
    if (!props.prompt.includes('cancel me')) {
      state.retry = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'try again' });
      return { text: 'ok', model: 'gpt-6-astra' };
    }
    try {
      state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'cancel me' });
    } catch (error) { state.error = String(error && error.message); } finally { markToolSettled(); }
    return { text: 'stopped', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'cancel me', provider: 'codex', mode: 'build' });
  await ready;
  const cancelled = await request(port, `${BASE}/${session.id}/cancel`, { method: 'POST', headers: dashboardHeaders() });
  assert.equal(cancelled.status, 200);
  // The parent turn settles immediately on cancel; the in-flight tool call may resolve a beat
  // later, so wait for it before asserting instead of racing the abort.
  await toolSettled;
  await waitIdle(port, session.id);
  assert.equal(state.error, undefined, `tool call failed: ${state.error}`);
  assert.equal(state.response.body.isError, true);
  assert.equal(state.sawEdits, 'build');
  // The SAME mounted writer can take the lease again once the runner really settled, proving the
  // abort released it in this instance rather than only in a fresh runtime.
  const secondSession = await newSession(port, { mode: 'build' });
  await startTurn(port, secondSession.id, { text: 'edit again', provider: 'codex', mode: 'build' });
  await waitIdle(port, secondSession.id);
  assert.equal(state.retry.body.text, 'DSH-DONE');
});

test('a runner-reported timeout never clears the lease for an unconfirmed teardown', async () => {
  // The runner reports a timeout, but the adapter is still holding an owned child it has not seen
  // close: the worktree must stay busy for the same mounted writer until the adapter is idle.
  let adapterBusy = false;
  const dsh = makeDsh({ writeCapable: true, behavior: props => {
    if (props.prompt.includes('slow task')) {
      adapterBusy = true;
      return Promise.resolve({ status: 'timeout', kind: 'timeout', text: '',
        model: 'deepseek-flash', provider: 'dsh' });
    }
    return Promise.resolve({ status: 'completed', text: 'DSH-DONE', model: 'deepseek-flash', provider: 'dsh' });
  } });
  dsh.isBusy = () => adapterBusy;
  const state = { response: null, blocked: null, retry: null };
  const codex = adapter(async props => {
    if (props.prompt.includes('slow task')) {
      state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'slow task' });
      return { text: 'ok', model: 'gpt-6-astra' };
    }
    if (props.prompt.includes('blocked task')) {
      state.blocked = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'blocked task' });
      return { text: 'ok', model: 'gpt-6-astra' };
    }
    state.retry = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'try again' });
    return { text: 'ok', model: 'gpt-6-astra' };
  });
  const { chat, port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'slow task', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);
  assert.equal(state.response.body.isError, true);
  assert.match(state.response.body.text, /timeout/i);
  assert.equal(chat.status().writerBusy, true, 'the adapter still owns an unconfirmed child');

  // Same mounted instance: a second writer is refused while the adapter is not idle.
  const blockedSession = await newSession(port, { mode: 'build' });
  await startTurn(port, blockedSession.id, { text: 'blocked task', provider: 'codex', mode: 'build' });
  await waitIdle(port, blockedSession.id);
  assert.equal(state.blocked.body.isError, true, 'an unconfirmed child blocks the same writer');
  assert.match(state.blocked.body.text, /busy/i);

  // Once the adapter is genuinely idle the same mounted writer proceeds.
  adapterBusy = false;
  const retrySession = await newSession(port, { mode: 'build' });
  await startTurn(port, retrySession.id, { text: 'edit again', provider: 'codex', mode: 'build' });
  await waitIdle(port, retrySession.id);
  assert.equal(state.retry.body.text, 'DSH-DONE');
});

test('the safe dsh_implement prefix names no protected-file fragment and user targets still pass through', async () => {
  const fragments = protectedFragments();
  const runPrompt = async prompt => {
    const dsh = makeDsh({ writeCapable: true });
    const codex = adapter(async props => {
      await toolCall(props.planningTools, 'dsh_implement', { prompt });
      return { text: 'ok', model: 'gpt-6-astra' };
    });
    const { port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex } });
    const session = await newSession(port, { mode: 'build' });
    await startTurn(port, session.id, { text: 'edit', provider: 'codex', mode: 'build' });
    await waitIdle(port, session.id);
    return dsh.calls[0].prompt;
  };

  // 1. The default safe task: the assembled instruction must not name any guarded fragment, or the
  //    core guard would refuse the run before any model call.
  const safe = await runPrompt('fix the router bug');
  for (const fragment of fragments) {
    assert.equal(namesFragment(safe, fragment), false, `the safe dsh_implement prefix must not name ${fragment}`);
  }

  // 2. A user task that names a real protected target is relayed unchanged, so the core guard still
  //    sees it and refuses the run.
  const target = fragments[0];
  const userPath = target.split(path.sep).join('/');
  const unsafe = await runPrompt(`edit ${userPath}`);
  assert.ok(unsafe.includes(userPath), 'the user-supplied protected target is passed through unchanged');

  // 3. The guard itself refuses that exact target.
  assert.equal(guardVerdict([userPath]), 'refused: instruction names a protected file');
  assert.equal(guardVerdict(['src/router.js']), 'allowed');
});

test('a local implementation with a missing or empty status is never a success even with text', async () => {
  for (const status of [undefined, '']) {
    const dsh = makeDsh({ writeCapable: true, behavior: () => Promise.resolve({ status, kind: null,
      text: 'looks finished', model: 'deepseek-flash', provider: 'dsh' }) });
    const state = { response: null };
    const codex = adapter(async props => {
      state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'edit' });
      return { text: 'ok', model: 'gpt-6-astra' };
    });
    const { port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex } });
    const session = await newSession(port, { mode: 'build' });
    await startTurn(port, session.id, { text: 'edit', provider: 'codex', mode: 'build' });
    await waitIdle(port, session.id);
    assert.equal(state.response.body.isError, true, `status ${JSON.stringify(status)} must not be a success`);
    assert.equal(state.response.body.text, 'looks finished');
  }
});

test('a late runner result after a cancelled parent is still billed exactly once', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let resolveLate = null;
  const dsh = makeDsh({ writeCapable: true, behavior: () => new Promise(resolve => {
    started();
    resolveLate = () => resolve({ status: 'completed', text: 'late', model: 'deepseek-flash', provider: 'dsh',
      usage: { input_tokens: 9, output_tokens: 2 } });
  }) });
  let markToolSettled;
  const toolSettled = new Promise(resolve => { markToolSettled = resolve; });
  const state = { response: null };
  const codex = adapter(async props => {
    try {
      state.response = await toolCall(props.planningTools, 'dsh_implement', { prompt: 'cancel me' });
    } finally { markToolSettled(); }
    return { text: 'stopped', model: 'gpt-6-astra' };
  });
  const usage = [];
  const { port } = await mount({ runners: { ...fakeCli(), dsh }, interactiveRunners: { codex },
    onUsage: event => usage.push(event) });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'edit', provider: 'codex', mode: 'build' });
  await ready;
  await request(port, `${BASE}/${session.id}/cancel`, { method: 'POST', headers: dashboardHeaders() });
  await toolSettled;
  await waitIdle(port, session.id);
  assert.equal(state.response.body.isError, true, 'the cancelled run is not a success');
  assert.equal(usage.length, 0, 'no usage is invented before the real result arrives');
  resolveLate();
  await sleep(30);
  assert.equal(usage.length, 1, 'the late result is billed exactly once, never duplicated');
  assert.equal(usage[0].value.usage.input_tokens, 9);
  assert.equal(usage[0].value.usage.output_tokens, 2);
});

test('the plan shim advertises dsh_implement only in Build with a closed {prompt, worktree?} schema', () => {
  const services = { serviceSchema: {}, validateServiceArgs: () => ({ ok: true, value: {} }) };
  const buildTools = shim.toolDefinitions(services, 'build');
  const dsh = buildTools.find(tool => tool.name === shim.DSH_IMPLEMENT);
  assert.ok(dsh, 'Build advertises dsh_implement');
  assert.deepEqual(Object.keys(dsh.inputSchema.properties).sort(), ['prompt', 'worktree']);
  assert.equal(dsh.inputSchema.additionalProperties, false);
  assert.deepEqual(dsh.inputSchema.required, ['prompt']);
  assert.equal(dsh.annotations.readOnlyHint, false);
  assert.equal(dsh.annotations.destructiveHint, true);
  assert.ok(shim.BUILD_TOOL_NAMES.includes(shim.DSH_IMPLEMENT));
  assert.equal(shim.TOOL_NAMES.includes(shim.DSH_IMPLEMENT), false);
  assert.equal(shim.toolDefinitions(services, 'plan').some(tool => tool.name === shim.DSH_IMPLEMENT), false);

  // The closed validator accepts {prompt} alone or {prompt, worktree}, and refuses an unrelated
  // extra key, an empty prompt, or a worktree that does not look like an absolute path.
  assert.deepEqual(shim.validateToolArguments('dsh_implement', { prompt: 'x' }, services, 'build'), { prompt: 'x' });
  assert.deepEqual(shim.validateToolArguments('dsh_implement', { prompt: 'x', worktree: 'C:\\repos\\wt' }, services, 'build'),
    { prompt: 'x', worktree: 'C:\\repos\\wt' });
  assert.throws(() => shim.validateToolArguments('dsh_implement', { prompt: 'x', command: 'rm -rf' }, services, 'build'),
    error => error && error.code === 'invalid_arguments');
  assert.throws(() => shim.validateToolArguments('dsh_implement', { prompt: '' }, services, 'build'),
    error => error && error.code === 'invalid_arguments');
  assert.throws(() => shim.validateToolArguments('dsh_implement', { prompt: 'x', worktree: 'relative/dir' }, services, 'build'),
    error => error && error.code === 'invalid_arguments');
  // The transport budget outlasts the runner's own 1800 s ceiling plus a bounded grace.
  assert.equal(shim.transportTimeoutFor('dsh_implement', {}), 1860 * 1000);
  assert.equal(shim.transportTimeoutFor('dsh_implement', { dshImplementTimeoutMs: 1234 }), 1234);
});
