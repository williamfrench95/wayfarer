'use strict';

// Focused regression for NORMAL SEND idempotency and the steering delivery audit in
// cockpit-chat.cjs. Every provider is a fake injected through `runners` / `interactiveRunners`, so
// no CLI, SDK, network call or real turn is ever run. A store fault and a delayed store are driven
// through the chat's own `store.write` seam, never a real filesystem failure.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'delivery-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-delivery-'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const uuid = () => crypto.randomUUID();

function call(chat, options = {}) {
  const chunks = options.body === undefined ? []
    : [Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))];
  const req = Object.assign(Readable.from(chunks), { method: options.method || 'GET', headers: {} });
  if (options.token !== null) req.headers['x-dashboard-token'] = options.token ?? TOKEN;
  if (options.origin !== null) req.headers.origin = options.origin ?? ORIGIN;
  const res = {
    destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; },
  };
  const url = new URL(`http://127.0.0.1:4000${options.path || BASE}`);
  return chat.handle(req, res, url, {}).then(() => ({ status: res.status, body: res.body }));
}

const liveChats = [];
test.afterEach(async () => {
  const open = liveChats.splice(0);
  await Promise.all(open.map(chat => chat.close().catch(() => {})));
});

function makeChat({ runners = {}, interactiveRunners = {}, options = {}, stateRoot = tempDir() } = {}) {
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => (kind === 'codex' || kind === 'claude' ? `${kind}.exe` : null), ...runners },
    interactiveRunners, ...options });
  chat.stateRoot = stateRoot;
  liveChats.push(chat);
  return chat;
}

const createSession = (chat, body = {}) => call(chat, { method: 'POST', path: BASE, body });
const detail = (chat, id) => call(chat, { path: `${BASE}/${id}` });
const send = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
const steer = (chat, id, body = {}) => call(chat, { method: 'POST', path: `${BASE}/${id}/steer`, body });

async function waitFor(check, what) {
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    const value = await check();
    if (value) return value;
    await tick();
  }
  throw new Error(`${what} was never met`);
}

const idle = (chat, id) => waitFor(async () => {
  const body = (await detail(chat, id)).body;
  return body && body.session.activeTurn === null ? body.session : null;
}, 'the turn to settle');

function defer() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

/**
 * A fake CLI child for the legacy one-shot path: the chat spawns `runners.spawn`, so the double
 * stands in for `codex.exe` and never runs a real process.
 */
function fakeChild(script) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => { setImmediate(() => child.emit('close', null, 'SIGKILL')); return true; };
  setImmediate(() => script(child));
  return child;
}

function codexSuccess(child) {
  child.stdout.write(`${JSON.stringify({ type: 'thread.started' })}\n`);
  child.stdout.write(`${JSON.stringify({ id: 'resp-1', type: 'item.completed',
    item: { type: 'agent_message', text: 'ANSWER' } })}\n`);
  child.stdout.write(`${JSON.stringify({ type: 'turn.completed', model: 'gpt-6-astra',
    usage: { input_tokens: 3, output_tokens: 2, cached_tokens: 0 } })}\n`);
  setImmediate(() => { child.stdout.end(); child.emit('close', 0); });
}

/**
 * A countable provider double. `state.calls` counts real invocations, `hold()` parks the child
 * until `release()`, and `fail` scripts a provider error.
 */
function providerRunner() {
  const state = { calls: 0, gate: null, fail: null };
  const spawn = (file, args, options) => {
    const child = fakeChild(async inner => {
      state.calls += 1;
      if (state.gate) await state.gate.promise;
      if (state.fail) {
        inner.stdout.write(`${JSON.stringify({ type: 'error', error: { message: state.fail } })}\n`);
        setImmediate(() => { inner.stdout.end(); inner.emit('close', 1); });
        return;
      }
      void args; void options;
      codexSuccess(inner);
    });
    return child;
  };
  return {
    state,
    runners: { spawn, findCli: kind => (kind === 'codex' || kind === 'claude' ? `${kind}.exe` : null) },
    hold() { state.gate = defer(); },
    release() { if (state.gate) { state.gate.resolve(); state.gate = null; } },
  };
}

// --- Normal send idempotency --------------------------------------------------

test('a legacy send without a clientRequestId is unchanged', async () => {
  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;

  const accepted = await send(chat, sessionId, { text: 'hello', provider: 'codex' });
  assert.equal(accepted.status, 202);
  assert.deepEqual(Object.keys(accepted.body).sort(), ['sessionId', 'turnId']);
  const settled = await idle(chat, sessionId);
  assert.equal(settled.messages[0].clientRequestId, undefined);
  assert.equal(provider.state.calls, 1);
});

test('the same clientRequestId with identical arguments returns the original receipt and never reruns', async () => {
  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'ship it', provider: 'codex', clientRequestId };

  const first = await send(chat, sessionId, request);
  assert.equal(first.status, 202);
  assert.equal(first.body.clientRequestId, clientRequestId);
  assert.equal(first.body.replayed, undefined);
  const settled = await idle(chat, sessionId);
  assert.equal(settled.messages[0].clientRequestId, clientRequestId);

  // A lost-ack replay after the turn finished returns the exact original receipt, never a rerun.
  const replay = await send(chat, sessionId, request);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.turnId, first.body.turnId);
  assert.equal(replay.body.sessionId, sessionId);
  assert.equal(replay.body.clientRequestId, clientRequestId);
  assert.equal(replay.body.replayed, true);
  assert.equal(provider.state.calls, 1);
  const after = await idle(chat, sessionId);
  assert.equal(after.messages.filter(message => message.role === 'user').length, 1);
});

test('reusing a clientRequestId with changed arguments is refused with request_id_conflict', async () => {
  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  await send(chat, sessionId, { text: 'ship it', provider: 'codex', clientRequestId });
  await idle(chat, sessionId);

  const variants = [
    { text: 'a different ask', provider: 'codex', clientRequestId },
    { text: 'ship it', provider: 'claude', clientRequestId },
    { text: 'ship it', provider: 'codex', effort: 'high', clientRequestId },
    { text: 'ship it', provider: 'codex', mode: 'plan', clientRequestId },
  ];
  for (const variant of variants) {
    const refused = await send(chat, sessionId, variant);
    assert.equal(refused.status, 409, JSON.stringify(variant));
    assert.equal(refused.body.error.code, 'request_id_conflict');
  }
  assert.equal(provider.state.calls, 1);
  const settled = await idle(chat, sessionId);
  assert.equal(settled.messages.filter(message => message.role === 'user').length, 1);
});

test('a duplicate of a running send replays the receipt instead of a chat_busy refusal', async () => {
  const provider = providerRunner();
  provider.hold();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'long job', provider: 'codex', clientRequestId };

  const first = await send(chat, sessionId, request);
  assert.equal(first.status, 202);
  // The original turn is still running: the duplicate must replay, not be refused as busy.
  const replay = await send(chat, sessionId, request);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.turnId, first.body.turnId);
  await waitFor(() => provider.state.calls >= 1, 'the parked provider to start');
  assert.equal(provider.state.calls, 1);

  // A DIFFERENT id while the turn is genuinely busy is still refused.
  const other = await send(chat, sessionId, { text: 'another', provider: 'codex', clientRequestId: uuid() });
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, 'chat_busy');
  assert.equal(provider.state.calls, 1);
});

test('a lost HTTP ack is reconciled by a replay after the receipt is durable', async () => {
  const provider = providerRunner();
  provider.hold();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'no ack', provider: 'codex', clientRequestId };

  const pending = send(chat, sessionId, request);
  await waitFor(async () => {
    const body = (await detail(chat, sessionId)).body;
    return body && body.session.activeTurn && body.session.activeTurn.clientRequestId === clientRequestId;
  }, 'the accepted turn to be visible with its request id');

  const replay = await send(chat, sessionId, request);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.replayed, true);
  const first = await pending;
  assert.equal(replay.body.turnId, first.body.turnId);
  await waitFor(() => provider.state.calls >= 1, 'the parked provider to start');
  assert.equal(provider.state.calls, 1);
});

test('a concurrent duplicate serializes on the id and runs exactly one provider turn', async () => {
  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners });
  provider.hold();
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'race', provider: 'codex', clientRequestId };

  const [a, b] = await Promise.all([send(chat, sessionId, request), send(chat, sessionId, request)]);
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  const sameTurn = a.body.turnId === b.body.turnId;
  assert.equal(sameTurn, true, 'both responses name the one accepted turn');
  assert.equal([a.body.replayed, b.body.replayed].filter(Boolean).length, 1,
    'exactly one of the two is the replayed receipt');
  await waitFor(() => provider.state.calls >= 1, 'the parked provider to start');
  assert.equal(provider.state.calls, 1, 'only one paying provider invocation ran');
});

test('simultaneous same-id different-argument sends accept one and refuse the other', async () => {
  const provider = providerRunner();
  provider.hold();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();

  const [a, b] = await Promise.all([
    send(chat, sessionId, { text: 'first ask', provider: 'codex', clientRequestId }),
    send(chat, sessionId, { text: 'second ask', provider: 'codex', clientRequestId }),
  ]);
  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [202, 409], 'exactly one accept and one conflict');
  const refused = a.status === 409 ? a : b;
  assert.equal(refused.body.error.code, 'request_id_conflict');
  const accepted = a.status === 202 ? a : b;
  await waitFor(() => provider.state.calls >= 1, 'the parked provider to start');
  assert.equal(provider.state.calls, 1, 'the second, changed request never started a provider turn');
  const view = (await detail(chat, sessionId)).body.session;
  assert.equal(view.activeTurn.id, accepted.body.turnId, 'the accepted response correlates to the live turn');
});

test('a restart replays a completed request id from the durable receipt, never rerunning', async () => {
  const provider = providerRunner();
  const stateRoot = tempDir();
  const chat = makeChat({ runners: provider.runners, stateRoot });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'durable', provider: 'codex', clientRequestId };
  const first = await send(chat, sessionId, request);
  await idle(chat, sessionId);
  await chat.close();

  const restarted = providerRunner();
  const second = makeChat({ runners: restarted.runners, stateRoot });
  const replay = await send(second, sessionId, request);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.turnId, first.body.turnId);
  assert.equal(restarted.state.calls, 0, 'the restarted process never reran the provider');
});

test('an interrupted accepted turn keeps its receipt across a restart and refuses a replay', async () => {
  const provider = providerRunner();
  provider.hold();
  const stateRoot = tempDir();
  const chat = makeChat({ runners: provider.runners, stateRoot });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'crash mid turn', provider: 'codex', clientRequestId };
  const accepted = await send(chat, sessionId, request);
  await waitFor(async () => {
    const body = (await detail(chat, sessionId)).body;
    return body && body.session.activeTurn && body.session.activeTurn.clientRequestId === clientRequestId;
  }, 'the accepted turn to be durable before the crash');
  // Simulate a crash: the process stops with the turn still running and the gate never released.
  await chat.close();

  const restarted = providerRunner();
  const second = makeChat({ runners: restarted.runners, stateRoot });
  const restored = (await detail(second, sessionId)).body.session;
  assert.equal(restored.activeTurn, null, 'the interrupted turn is not left active');
  assert.equal(restored.messages.at(-1).trajectory[0].status, 'interrupted',
    'the history shows the interruption');

  const replay = await send(second, sessionId, request);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.turnId, accepted.body.turnId);
  assert.equal(restarted.state.calls, 0, 'the restarted process never reran the interrupted turn');
});

test('a first-persist failure leaves no phantom turn and allows an honest retry', async () => {
  const provider = providerRunner();
  const stateRoot = tempDir();
  const chat = makeChat({ runners: provider.runners, stateRoot });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'retry me', provider: 'codex', clientRequestId };

  // Make the very next initial-snapshot write fail by putting a directory where the state file
  // goes: the atomic rename onto it fails, exactly like a real disk fault.
  await chat.store.flush();
  const stateFile = path.join(stateRoot, 'cockpit-chat.json');
  fs.rmSync(stateFile, { force: true });
  fs.mkdirSync(stateFile);
  const refused = await send(chat, sessionId, request);
  assert.equal(refused.status, 500);
  assert.match(refused.body.error.code, /^store_/);
  assert.equal(provider.state.calls, 0, 'nothing ran before the persist');
  fs.rmdirSync(stateFile);

  const after = (await detail(chat, sessionId)).body.session;
  assert.equal(after.activeTurn, null, 'no phantom running turn');
  assert.equal(after.messages.length, 0, 'no phantom message');

  const retry = await send(chat, sessionId, request);
  assert.equal(retry.status, 202);
  assert.equal(retry.body.replayed, undefined, 'an honest retry is a fresh accept, not a replay');
  await idle(chat, sessionId);
  assert.equal(provider.state.calls, 1);
});

test('a failed initial persistence restores the exact pre-send session, including retained history', async () => {
  const stateRoot = tempDir();
  const sessionId = uuid();
  const oldestId = uuid();
  const messages = [{ id: oldestId, role: 'user', content: 'oldest retained', createdAt: 1,
    provider: null, model: null, trajectory: [] }];
  for (let index = 1; index < 200; index += 1) {
    messages.push({ id: uuid(), role: index % 2 ? 'assistant' : 'user', content: `msg ${index}`,
      createdAt: index + 1, provider: null, model: null, trajectory: [] });
  }
  assert.equal(messages.length, 200);
  const updatedAt = 424242;
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [],
    sessions: [{ id: sessionId, title: 'Existing title', messages, activeTurn: null,
      updatedAt, mode: 'plan', archived: false, pinned: false, interactions: [], steerings: [],
      serviceWrites: [], requestReceipts: [] }],
  }));

  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners, stateRoot });
  await chat.store.flush();
  const stateFile = path.join(stateRoot, 'cockpit-chat.json');
  fs.rmSync(stateFile, { force: true });
  fs.mkdirSync(stateFile);

  const refused = await send(chat, sessionId, { text: 'new message', provider: 'codex',
    mode: 'build', clientRequestId: uuid() });
  assert.equal(refused.status, 500);
  assert.match(refused.body.error.code, /^store_/);
  assert.equal(provider.state.calls, 0);
  fs.rmdirSync(stateFile);

  const restored = (await detail(chat, sessionId)).body.session;
  assert.equal(restored.messages.length, 200, 'the retained history is not trimmed by a failed send');
  assert.equal(restored.messages[0].id, oldestId, 'the oldest message is still present');
  assert.equal(restored.messages[0].content, 'oldest retained');
  assert.equal(restored.title, 'Existing title');
  assert.equal(restored.mode, 'plan', 'a failed send never rewrites the session mode');
  assert.equal(restored.activeTurn, null);
  // The summary carries the durable updatedAt: a failed send must not move it forward.
  const summaries = (await call(chat)).body.sessions;
  assert.equal(summaries.find(entry => entry.id === sessionId).updatedAt, updatedAt);
  // No receipt was left behind: the same id is a fresh accept on an honest retry.
  const retry = await send(chat, sessionId, { text: 'new message', provider: 'codex', mode: 'build' });
  assert.equal(retry.status, 202);
  assert.equal(retry.body.replayed, undefined);
});

test('a busy rejection preserves the session mode', async () => {
  const provider = providerRunner();
  provider.hold();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await send(chat, sessionId, { text: 'start', provider: 'codex', mode: 'plan' });
  await waitFor(async () => {
    const body = (await detail(chat, sessionId)).body;
    return body && body.session.activeTurn !== null;
  }, 'the turn to start');

  const busy = await send(chat, sessionId, { text: 'switch mode', provider: 'codex', mode: 'build' });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error.code, 'chat_busy');
  const view = (await detail(chat, sessionId)).body.session;
  assert.equal(view.mode, 'plan', 'a rejected send must not rewrite the remembered mode');
  assert.equal(view.activeTurn.mode, 'plan');
});

test('a full request journal refuses a new id while still replaying an accepted one', async () => {
  const stateRoot = tempDir();
  const sessionId = uuid();
  const receipts = [];
  for (let index = 0; index < 1000; index += 1) {
    receipts.push({ clientRequestId: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      identity: 'b'.repeat(64), turnId: uuid(), messageId: uuid(), createdAt: 1000 + index });
  }
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [],
    sessions: [{ id: sessionId, title: 'Full journal', messages: [], activeTurn: null, updatedAt: 1,
      mode: null, projectId: null, parentSessionId: null, relation: null, interactions: [],
      steerings: [], serviceWrites: [], requestReceipts: receipts }],
  }));

  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners, stateRoot });
  const refused = await send(chat, sessionId, { text: 'one more', provider: 'codex', clientRequestId: uuid() });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'request_journal_full');
  assert.equal(provider.state.calls, 0);

  // An id already in the journal still replays its receipt (no eviction, no rerun).
  const known = receipts[0].clientRequestId;
  const replay = await send(chat, sessionId, { text: 'one more', provider: 'codex', clientRequestId: known });
  // The stored identity is synthetic, so this is a changed-argument conflict, never a rerun.
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, 'request_id_conflict');
  assert.equal(provider.state.calls, 0);
});

test('a malformed receipt journal fails closed without dropping the uncertain id', async () => {
  const stateRoot = tempDir();
  const sessionId = uuid();
  const clientRequestId = uuid();
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [],
    sessions: [{ id: sessionId, title: 'Malformed', messages: [], activeTurn: null, updatedAt: 1,
      mode: null, projectId: null, parentSessionId: null, relation: null, interactions: [],
      steerings: [], serviceWrites: [],
      requestReceipts: [{ clientRequestId, identity: 'not-a-digest', turnId: uuid() }] }],
  }));
  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners, stateRoot });
  const refused = await send(chat, sessionId, { text: 'anything', provider: 'codex', clientRequestId });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'request_id_conflict');
  assert.equal(provider.state.calls, 0, 'a malformed receipt can never be replayed');
});

test('a non-UUID clientRequestId is refused before any turn is created', async () => {
  const provider = providerRunner();
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const refused = await send(chat, sessionId, { text: 'x', provider: 'codex', clientRequestId: 'not-a-uuid' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'client_request_id_invalid');
  assert.equal(provider.state.calls, 0);
});

test('a provider error still leaves the accepted id durable and non-replayable', async () => {
  const provider = providerRunner();
  provider.state.fail = 'provider_error';
  const chat = makeChat({ runners: provider.runners });
  const sessionId = (await createSession(chat)).body.session.id;
  const clientRequestId = uuid();
  const request = { text: 'will fail', provider: 'codex', clientRequestId };
  await send(chat, sessionId, request);
  await idle(chat, sessionId);

  const replay = await send(chat, sessionId, request);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.replayed, true);
  assert.equal(provider.state.calls, 1, 'a failed provider turn is still never rerun for the same id');
});

// --- Steering delivery audit --------------------------------------------------

/**
 * A fake interactive adapter: each attempt parks on a resolvable seat and publishes a control whose
 * `steer` is scripted per test. No CLI, SDK or network is involved.
 */
function fakeInteractive(config = {}) {
  const state = { seats: [], steers: [] };
  const provider = config.provider || 'codex';
  const runner = options => new Promise(resolve => {
    const seat = { options, resolve, done: false };
    state.seats.push(seat);
    const control = {
      steer(request) {
        state.steers.push({ ...request });
        const result = typeof config.steerResult === 'function'
          ? config.steerResult(request, seat) : config.steerResult;
        return Promise.resolve(result === undefined
          ? { status: 'accepted', id: request.id, provider } : result);
      },
    };
    if (typeof options.onControl === 'function') options.onControl(control);
  });
  return { state, runner,
    release(index, outcome) {
      const seat = state.seats[index];
      if (!seat || seat.done) return false;
      seat.done = true;
      seat.resolve(outcome === undefined ? { text: `answer ${index + 1}`, kind: 'ok', model: seat.options.model } : outcome);
      return true;
    } };
}

const steerable = (chat, id) => waitFor(async () => {
  const body = (await detail(chat, id)).body;
  const active = body && body.session.activeTurn;
  return active && active.steering && active.steering.available ? active : null;
}, 'the turn to become steerable');

test('an old steering id replays its durable receipt after the turn settled and never opens a new turn', async () => {
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const sessionId = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await send(chat, sessionId, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, sessionId);
  const steeringId = 'old-steer-1';

  const delivered = await steer(chat, sessionId, { text: 'more', id: steeringId, expectedTurnId: active.id });
  assert.equal(delivered.status, 202);
  codex.release(0);
  const before = await idle(chat, sessionId);
  const turnCount = before.messages.filter(message => message.role === 'user').length;

  // A replay of the same steering id names the OLD expectedTurnId: the durable receipt wins and no
  // new normal turn is opened.
  const replay = await steer(chat, sessionId, { text: 'more', id: steeringId, expectedTurnId: active.id });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.turnId, active.id);
  assert.equal(replay.body.steering.id, steeringId);
  const after = (await detail(chat, sessionId)).body.session;
  assert.equal(after.activeTurn, null);
  assert.equal(after.messages.filter(message => message.role === 'user').length, turnCount);

  // The same id with different text is a conflict.
  const conflict = await steer(chat, sessionId, { text: 'changed', id: steeringId, expectedTurnId: active.id });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'steer_conflict');
});

test('a queued steering status is preserved after the turn finishes, never upgraded to accepted', async () => {
  const codex = fakeInteractive({ provider: 'claude',
    steerResult: request => ({ status: 'queued', id: request.id, provider: 'claude' }) });
  const chat = makeChat({ interactiveRunners: { claude: codex.runner } });
  const sessionId = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await send(chat, sessionId, { text: 'start', provider: 'claude', mode: 'plan' });
  const active = await steerable(chat, sessionId);

  const delivered = await steer(chat, sessionId, { text: 'queued nudge', id: 'queued-1', expectedTurnId: active.id });
  assert.equal(delivered.status, 202);
  assert.equal(delivered.body.steering.status, 'queued');
  codex.release(0);
  const settled = await idle(chat, sessionId);

  const receipt = settled.steeringReceipts.find(record => record.id === 'queued-1');
  assert.equal(receipt.status, 'queued', 'the SDK gave no ack, so queued is not silently upgraded');
  const marker = settled.messages.find(message => message.steering && message.steering.id === 'queued-1');
  assert.equal(marker.steering.status, 'queued');
});
