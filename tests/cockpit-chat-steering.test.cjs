'use strict';

// Focused backend regression for mid-turn steering in cockpit-chat.cjs plus the git-trust
// integration on the interactive adapter path. Every provider adapter is a fake injected through
// `interactiveRunners`, so no CLI, SDK, network call or real git is ever run: the git-trust path is
// driven through the `gitContextFn` seam and the process-only environment it returns is asserted to
// reach the adapter without the chat ever reading or writing process.env.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'steering-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-steering-'));
const tick = () => new Promise(resolve => setImmediate(resolve));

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

// Every chat opened by a test is closed by the runner even when an assertion throws first: a live
// turn owns a long deadline timer and a pending adapter seat, so a skipped close() would keep the
// test process alive after a failure instead of reporting it.
const liveChats = [];
test.afterEach(async () => {
  const open = liveChats.splice(0);
  await Promise.all(open.map(chat => chat.close().catch(() => {})));
});

function makeChat({ runners = {}, interactiveRunners = {}, options = {}, stateRoot = tempDir() } = {}) {
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null), ...runners },
    interactiveRunners, ...options });
  chat.stateRoot = stateRoot;
  liveChats.push(chat);
  return chat;
}

const createSession = (chat, body = {}) => call(chat, { method: 'POST', path: BASE, body });
const detail = (chat, id) => call(chat, { path: `${BASE}/${id}` });
const turn = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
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

const steerable = (chat, id) => waitFor(async () => {
  const body = (await detail(chat, id)).body;
  const active = body && body.session.activeTurn;
  return active && active.steering && active.steering.available ? active : null;
}, 'the turn to become steerable');

/**
 * A fake interactive adapter: every attempt parks on a resolvable seat, and every running attempt
 * publishes a control object whose `steer` is scripted per test. `release(index, outcome)` settles
 * the (0-based) attempt; `state.seen` records the exact options the chat handed the adapter.
 */
function fakeInteractive(config = {}) {
  const state = { seen: [], seats: [], steers: [], controls: [] };
  const provider = config.provider || 'codex';
  const api = {
    state,
    release(index, outcome) {
      const seat = state.seats[index];
      if (!seat || seat.done) return false;
      seat.done = true;
      seat.resolve(outcome === undefined ? { text: `answer ${index + 1}`, kind: 'ok', model: seat.options.model } : outcome);
      return true;
    },
    runner(options) {
      state.seen.push(options);
      return new Promise(resolve => {
        const seat = { options, resolve, done: false };
        state.seats.push(seat);
        const control = {
          steer(request) {
            state.steers.push({ ...request });
            if (typeof config.onSteer === 'function') return config.onSteer(request, seat, api);
            if (config.steerError) {
              const error = new Error(typeof config.steerError === 'string' ? config.steerError
                : (config.steerError.message || 'scripted steering failure'));
              if (config.steerErrorCode) error.code = config.steerErrorCode;
              if (config.steerError && typeof config.steerError === 'object' && config.steerError.code) {
                error.code = config.steerError.code;
              }
              return Promise.reject(error);
            }
            const scripted = typeof config.steerResult === 'function'
              ? config.steerResult(request, seat) : config.steerResult;
            const result = scripted === undefined ? { status: 'accepted', id: request.id, provider } : scripted;
            return Promise.resolve(result);
          },
        };
        state.controls.push(control);
        if (typeof options.onControl === 'function') options.onControl(control);
        if (typeof config.onRun === 'function') config.onRun(options, seat, api);
      });
    },
  };
  return api;
}

const QUESTION = { kind: 'question', provider: 'codex', nativeId: 'native-q-1',
  questions: [{ id: 'scope', header: 'Scope', question: 'Which scope should this release cover?',
    options: [{ label: 'Narrow', description: 'Only the cockpit' }, { label: 'Wide' }] }] };

test('the steer route is a same-origin authenticated write that validates every bounded field', async () => {
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);
  const body = { text: 'more', id: 'auth-1', expectedTurnId: active.id };

  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${id}/steer`, body, token: null })).status, 403);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${id}/steer`, body, origin: null })).status, 403);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${id}/steer`, body, origin: 'http://evil.test' })).status, 403);
  assert.equal((await call(chat, { method: 'GET', path: `${BASE}/${id}/steer` })).status, 405);

  const code = async extra => (await call(chat, { method: 'POST', path: `${BASE}/${id}/steer`, body: { ...body, ...extra } })).body.error.code;
  assert.equal(await code({ extra: 1 }), 'fields_invalid');
  assert.equal(await code({ text: '   ' }), 'steer_text_required');
  assert.equal(await code({ text: 'x'.repeat(8001) }), 'steer_text_too_large');
  assert.equal(await code({ id: 'z'.repeat(129) }), 'steer_id_invalid');
  assert.equal(await code({ id: '' }), 'steer_id_invalid');
  assert.equal(await code({ expectedTurnId: 'not-a-uuid' }), 'steer_turn_invalid');
  // The text cap is inclusive: exactly 8000 characters is accepted and delivered.
  assert.equal((await steer(chat, id, { text: 'y'.repeat(8000), id: 'auth-8000', expectedTurnId: active.id })).status, 202);
  assert.equal(codex.state.steers.length, 1);
  assert.equal(codex.state.steers[0].text.length, 8000);

  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  await chat.close();
});

test('an accepted steer reaches the exact running turn and is persisted before it is delivered', async () => {
  const codex = fakeInteractive({ provider: 'codex', steerResult: { status: 'accepted' } });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  const response = await steer(chat, id, { text: '  tighten it  ', id: 'ok-1', expectedTurnId: active.id });
  assert.equal(response.status, 202);
  assert.equal(response.body.sessionId, id);
  assert.equal(response.body.turnId, active.id);
  assert.equal(response.body.steering.id, 'ok-1');
  assert.equal(response.body.steering.status, 'accepted');
  assert.equal(response.body.steering.text, 'tighten it');
  assert.deepEqual(codex.state.steers, [{ text: 'tighten it', id: 'ok-1' }]);

  const view = (await detail(chat, id)).body.session;
  const receipt = view.steeringReceipts.find(entry => entry.id === 'ok-1');
  assert.ok(receipt, 'the durable receipt is published');
  assert.equal(receipt.status, 'accepted');
  const message = view.messages.find(entry => entry.steering && entry.steering.id === 'ok-1');
  assert.ok(message, 'the steering message travels with the transcript');
  assert.equal(message.role, 'user');
  assert.equal(message.content, 'tighten it');
  assert.equal(message.steering.status, 'accepted');
  assert.equal(message.steering.turnId, active.id);

  codex.release(0, { text: 'final answer', kind: 'ok', model: 'gpt-6-astra' });
  const settled = await idle(chat, id);
  assert.equal(settled.messages.at(-1).content, 'final answer');
  await chat.close();
});

test('a queued provider acknowledgement is recorded queued, never dressed up as accepted', async () => {
  const claude = fakeInteractive({ provider: 'claude', steerResult: { status: 'queued', provider: 'claude' } });
  const chat = makeChat({ interactiveRunners: { claude: claude.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'claude', mode: 'plan' });
  const active = await steerable(chat, id);

  const response = await steer(chat, id, { text: 'queue this', id: 'q-1', expectedTurnId: active.id });
  assert.equal(response.status, 202);
  assert.equal(response.body.steering.status, 'queued');
  assert.equal(response.body.steering.provider, 'claude');
  const view = (await detail(chat, id)).body.session;
  assert.equal(view.messages.find(entry => entry.steering && entry.steering.id === 'q-1').steering.status, 'queued');

  claude.release(0, { text: 'claude answer', kind: 'ok', model: 'claude-fable-5-1' });
  await idle(chat, id);
  await chat.close();
});

test('steering is idempotent by id: a replay returns the receipt and different text conflicts', async () => {
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  const first = await steer(chat, id, { text: 'same', id: 'dup-1', expectedTurnId: active.id });
  assert.equal(first.status, 202);
  const replay = await steer(chat, id, { text: 'same', id: 'dup-1', expectedTurnId: active.id });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.steering.id, 'dup-1');
  assert.equal(replay.body.steering.status, 'accepted');
  assert.equal(codex.state.steers.length, 1, 'a replay never reaches the adapter twice');

  const differentText = await steer(chat, id, { text: 'changed', id: 'dup-1', expectedTurnId: active.id });
  assert.equal(differentText.status, 409);
  assert.equal(differentText.body.error.code, 'steer_conflict');
  const differentTurn = await steer(chat, id, { text: 'same', id: 'dup-1', expectedTurnId: crypto.randomUUID() });
  assert.equal(differentTurn.status, 409);
  assert.equal(differentTurn.body.error.code, 'steer_conflict');
  assert.equal(codex.state.steers.length, 1);

  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  // The durable receipt answers a replay even after its turn has settled.
  const afterIdle = await steer(chat, id, { text: 'same', id: 'dup-1', expectedTurnId: active.id });
  assert.equal(afterIdle.status, 200);
  assert.equal(afterIdle.body.steering.status, 'accepted');
  assert.equal(codex.state.steers.length, 1);
  await chat.close();
});

test('an idle chat and a handed-off chat refuse steering without asking an adapter', async () => {
  const NATIVE = crypto.randomUUID();
  const codex = fakeInteractive({ provider: 'codex', onRun: (options, seat) => {
    if (typeof options.onSession === 'function') seat.native = Promise.resolve(options.onSession(NATIVE)).catch(() => {});
  } });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;

  const idleRefused = await steer(chat, id, { text: 'x', id: 'idle-1', expectedTurnId: crypto.randomUUID() });
  assert.equal(idleRefused.status, 409);
  assert.equal(idleRefused.body.error.code, 'chat_idle');

  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  await steerable(chat, id);
  await codex.state.seats[0].native;
  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  const handoff = await call(chat, { method: 'POST', path: `${BASE}/${id}/handoff`, body: { provider: 'codex' } });
  assert.equal(handoff.status, 200);
  assert.equal(handoff.body.nativeControl, 'external');
  const refused = await steer(chat, id, { text: 'x', id: 'ext-1', expectedTurnId: crypto.randomUUID() });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'native_external');
  assert.equal(codex.state.steers.length, 0, 'a handed-off chat never reaches the adapter');
  await chat.close();
});

test('a turn parked on a question refuses steering and never calls the adapter', async () => {
  const codex = fakeInteractive({ provider: 'codex', onRun: options => { options.onInteraction(QUESTION).catch(() => {}); } });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const waiting = await waitFor(async () => {
    const body = (await detail(chat, id)).body;
    return body.pendingInteractions.length ? body : null;
  }, 'the question to be pending');

  const refused = await steer(chat, id, { text: 'mid-turn', id: 'q-1', expectedTurnId: waiting.session.activeTurn.id });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'steer_waiting_user');
  assert.equal(codex.state.steers.length, 0, 'a parked turn is never steered');

  const cancelled = await call(chat, { method: 'POST', path: `${BASE}/${id}/cancel`, body: {} });
  assert.equal(cancelled.status, 200);
  await idle(chat, id);
  await chat.close();
});

test('at most eight steering messages may be in flight for one turn', async () => {
  const codex = fakeInteractive({ provider: 'codex', steerResult: { status: 'queued' } });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  for (let index = 0; index < 8; index += 1) {
    const accepted = await steer(chat, id, { text: `queued ${index}`, id: `full-${index}`, expectedTurnId: active.id });
    assert.equal(accepted.status, 202, `steer ${index} is admitted`);
    assert.equal(accepted.body.steering.status, 'queued');
  }
  const full = await steer(chat, id, { text: 'one too many', id: 'full-8', expectedTurnId: active.id });
  assert.equal(full.status, 409);
  assert.equal(full.body.error.code, 'steer_full');
  assert.equal(codex.state.steers.length, 8);

  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  await chat.close();
});

test('a store that cannot persist a steer never reaches the adapter', async () => {
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  // A directory where the state file must be makes the atomic replace fail; a real discovery
  // failure inside the chat store is never the adapter's problem and never reaches it.
  const file = path.join(chat.stateRoot, 'cockpit-chat.json');
  const sentinel = path.join(file, 'sentinel');
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file);
  fs.writeFileSync(sentinel, 'a file where the state file should be');

  const refused = await steer(chat, id, { text: 'never sent', id: 'store-1', expectedTurnId: active.id });
  assert.equal(refused.status, 500);
  // The errno behind an unusable state path is platform-specific: on Windows the atomic rename
  // onto a directory is EPERM -> store_denied, while a POSIX EISDIR falls back to store_unavailable.
  // The contract is a sanitized store_* code, never the raw errno, path or file name.
  assert.match(refused.body.error.code, /^store_(unavailable|denied|full)$/);
  assert.equal(codex.state.steers.length, 0, 'a steer that cannot be persisted is never delivered');
  assert.equal(JSON.stringify(refused.body).includes('sentinel'), false);
  assert.ok(chat.status().storeError instanceof Error);
  await chat.close();
});

test('a failed delivery is recorded failed, never retried and never replayed into a later prompt', async () => {
  const codex = fakeInteractive({ provider: 'codex', steerError: 'provider closed the steering window',
    steerErrorCode: 'cockpit_steer_unavailable' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  const response = await steer(chat, id, { text: 'FAILED-STEER-BETA', id: 'fail-1', expectedTurnId: active.id });
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'steer_failed');
  assert.equal(response.body.steering.status, 'failed');
  assert.equal(codex.state.steers.length, 1, 'a failed delivery is attempted exactly once');

  codex.release(0, { text: 'first answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  await turn(chat, id, { text: 'second question', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 2, 'the second attempt');
  assert.equal(codex.state.seen[1].prompt.includes('FAILED-STEER-BETA'), false,
    'a failed steer stays visible in history but is never replayed to a provider');
  // The message itself stays in the transcript with its explicit status.
  const stored = (await detail(chat, id)).body.session.messages.find(entry => entry.steering && entry.steering.id === 'fail-1');
  assert.ok(stored);
  assert.equal(stored.steering.status, 'failed');
  codex.release(1, { text: 'second answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  await chat.close();
});

test('an unknown adapter result is recorded unknown, never retried and never replayed', async () => {
  const codex = fakeInteractive({ provider: 'codex', steerResult: { status: 'made-up' } });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  const response = await steer(chat, id, { text: 'UNKNOWN-STEER-GAMMA', id: 'unknown-1', expectedTurnId: active.id });
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'steer_unknown');
  assert.equal(response.body.steering.status, 'unknown');
  assert.equal(codex.state.steers.length, 1, 'an unknown outcome is never retried');

  codex.release(0, { text: 'first answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  await turn(chat, id, { text: 'second question', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 2, 'the second attempt');
  assert.equal(codex.state.seen[1].prompt.includes('UNKNOWN-STEER-GAMMA'), false,
    'an unknown steer is never replayed as if the provider had received it');
  codex.release(1, { text: 'second answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  await chat.close();
});

test('an indeterminate steer exception is recorded unknown, never retried and never replayed', async () => {
  const codex = fakeInteractive({ provider: 'codex', steerError: 'provider ended after the steer frame',
    steerErrorCode: 'cockpit_steer_indeterminate' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  const response = await steer(chat, id, { text: 'INDETERMINATE-STEER-EPSILON', id: 'indeterminate-1', expectedTurnId: active.id });
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'steer_unknown');
  assert.equal(response.body.steering.status, 'unknown');
  assert.equal(response.body.steering.reason, 'delivery_unconfirmed');
  assert.equal(codex.state.steers.length, 1, 'an indeterminate exception is never retried');
  await chat.store.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'))
    .sessions.find(session => session.id === id);
  assert.equal(saved.steerings.find(record => record.id === 'indeterminate-1').status, 'unknown');
  assert.equal(saved.steerings.find(record => record.id === 'indeterminate-1').reason, 'delivery_unconfirmed');

  codex.release(0, { text: 'first answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  await turn(chat, id, { text: 'second question', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 2, 'the second attempt');
  assert.equal(codex.state.seen[1].prompt.includes('INDETERMINATE-STEER-EPSILON'), false,
    'an indeterminate steer is never replayed as if the provider had received it');
  codex.release(1, { text: 'second answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  await chat.close();
});

test('a steer racing a settling turn is unknown, with no retry, new turn or interrupt', async () => {
  let releaseSteer = null;
  const codex = fakeInteractive({ provider: 'codex', onSteer: () => new Promise(resolve => { releaseSteer = resolve; }) });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);

  const pending = steer(chat, id, { text: 'RACED-STEER-DELTA', id: 'race-1', expectedTurnId: active.id });
  await waitFor(() => codex.state.steers.length === 1, 'the steer to reach the adapter');
  // The provider turn settles while the adapter is still answering the steer.
  codex.release(0, { text: 'completed first', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  releaseSteer({ status: 'accepted', id: 'race-1', provider: 'codex' });

  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'steer_unknown');
  assert.equal(response.body.steering.status, 'unknown');
  assert.equal(response.body.steering.reason, 'turn_ended');
  assert.equal(codex.state.seen.length, 1, 'a raced steer never starts another provider attempt');
  const view = (await detail(chat, id)).body.session;
  assert.equal(view.activeTurn, null);
  assert.equal(view.messages.at(-1).content, 'completed first', 'the turn was never interrupted');
  assert.equal(view.messages.find(entry => entry.steering && entry.steering.id === 'race-1').steering.status, 'unknown');

  // A later fresh prompt still never replays the raced steer.
  await turn(chat, id, { text: 'second question', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 2, 'the second attempt');
  assert.equal(codex.state.seen[1].prompt.includes('RACED-STEER-DELTA'), false);
  codex.release(1, { text: 'second answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);
  await chat.close();
});

test('a same-provider native resume excludes an accepted steer that another provider still sees', async () => {
  const NATIVE = crypto.randomUUID();
  const STEER_TEXT = 'STEER-PAYLOAD-ALPHA';
  const codex = fakeInteractive({ provider: 'codex', onRun: (options, seat) => {
    if (typeof options.onSession === 'function') seat.native = Promise.resolve(options.onSession(NATIVE)).catch(() => {});
  } });
  const claude = fakeInteractive({ provider: 'claude' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner, claude: claude.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;

  await turn(chat, id, { text: 'first question', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);
  await codex.state.seats[0].native;
  const accepted = await steer(chat, id, { text: STEER_TEXT, id: 'native-1', expectedTurnId: active.id });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.steering.status, 'accepted');
  codex.release(0, { text: 'first answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  // The same provider resumes its native thread: the accepted steer is behind the watermark.
  await turn(chat, id, { text: 'second question', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 2, 'the resumed attempt');
  const resumed = codex.state.seen[1];
  assert.equal(resumed.nativeSessionId, NATIVE);
  assert.ok(resumed.prompt.includes('second question'));
  assert.equal(resumed.prompt.includes(STEER_TEXT), false,
    'an accepted steer is never duplicated through the same provider watermark');
  codex.release(1, { text: 'second answer', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  // A provider with no native handle for this chat sees the whole steer history.
  await turn(chat, id, { text: 'third question', provider: 'claude' });
  await waitFor(() => claude.state.seen.length >= 1, 'the cross-provider attempt');
  assert.ok(claude.state.seen[0].prompt.includes(STEER_TEXT),
    'a different provider still receives the valid accepted steer history');
  claude.release(0, { text: 'third answer', kind: 'ok', model: 'claude-fable-5-1' });
  await idle(chat, id);
  await chat.close();
});

test('a pending stored steer on an interrupted turn is recovered unknown and never replayed', async () => {
  const stateRoot = tempDir();
  const turnId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const now = Date.now();
  const message = (content, steering) => ({ id: crypto.randomUUID(), role: 'user', content,
    createdAt: now, provider: null, model: null, trajectory: [], ...(steering ? { steering } : {}) });
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [], sessions: [{
      id: sessionId, title: 'Pending steer', updatedAt: now,
      activeTurn: { id: turnId, provider: 'codex', status: 'running', trajectory: [] },
      mode: 'plan', projectId: null, parentSessionId: null, archived: false, pinned: false, interactions: [],
      messages: [
        message('NORMAL-USER-TEXT'),
        message('PENDING-STEER-TEXT', { id: 'pending-1', turnId, status: 'pending', provider: 'codex' }),
        message('FAILED-STEER-TEXT', { id: 'failed-1', turnId, status: 'failed', provider: 'codex', reason: 'delivery_error' }),
      ],
      steerings: [
        { id: 'pending-1', turnId, provider: 'codex', text: 'PENDING-STEER-TEXT', status: 'pending', createdAt: now, deliveredAt: null, reason: null },
        { id: 'failed-1', turnId, provider: 'codex', text: 'FAILED-STEER-TEXT', status: 'failed', createdAt: now, deliveredAt: now, reason: 'delivery_error' },
      ],
    }],
  }));

  const compileCalls = [];
  const compilerModule = { createContextCompiler: () => ({ compile: args => {
    compileCalls.push(args);
    return { memoryIds: [], estimatedTokens: 0, maxTokens: 4000, sections: [], omissions: [], text: '' };
  } }) };
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => (kind === 'codex' ? 'codex.exe' : null) },
    interactiveRunners: { codex: codex.runner },
    memoryLedger: { snapshot: () => ({}), close: () => {} }, memoryCompilerModule: compilerModule });
  chat.stateRoot = stateRoot;
  liveChats.push(chat);

  await turn(chat, sessionId, { text: 'NEXT-TURN-TEXT', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 1, 'the attempt');
  const recovered = (await detail(chat, sessionId)).body.session;
  assert.equal(recovered.steeringReceipts.find(entry => entry.id === 'pending-1').status, 'unknown');
  assert.equal(recovered.steeringReceipts.find(entry => entry.id === 'pending-1').reason, 'interrupted');
  assert.equal(recovered.messages.find(entry => entry.steering && entry.steering.id === 'pending-1').steering.status, 'unknown');
  const prompt = codex.state.seen[0].prompt;
  assert.ok(prompt.includes('NORMAL-USER-TEXT'));
  assert.ok(prompt.includes('NEXT-TURN-TEXT'));
  assert.equal(prompt.includes('PENDING-STEER-TEXT'), false, 'a pending steer is never replayed');
  assert.equal(prompt.includes('FAILED-STEER-TEXT'), false, 'a failed steer is never replayed');

  assert.ok(compileCalls.length >= 1, 'the context compiler ran');
  for (const args of compileCalls) {
    const text = (args.recentMessages || []).map(entry => entry.content).join('\n');
    assert.equal(text.includes('PENDING-STEER-TEXT'), false, 'a pending steer never enters the compiler');
    assert.equal(text.includes('FAILED-STEER-TEXT'), false, 'a failed steer never enters the compiler');
  }
  assert.ok(compileCalls.some(args => (args.recentMessages || []).some(entry => entry.content === 'NORMAL-USER-TEXT')),
    'ordinary history still reaches the compiler');

  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, sessionId);
  await chat.close();
});

test('an injected fake adapter is never sent through real git discovery', async () => {
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  await waitFor(() => codex.state.seen.length >= 1, 'the attempt');

  assert.equal(codex.state.seen[0].gitEnv.GIT_DIR, undefined, 'the supplied environment has no inherited repository override');
  assert.equal(codex.state.seen[0].gitEnv.GIT_TERMINAL_PROMPT, '0');
  assert.equal(codex.state.seen[0].prompt.includes('Git trust for this workspace'), false,
    'no guidance is invented when the real adapter path is not used');
  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  const settled = await idle(chat, id);
  assert.equal(settled.messages.at(-1).trajectory[0].gitTrust, undefined);
  await chat.close();
});

test('the gitContextFn seam hands the process-only environment and guidance to the adapter', async () => {
  const seenArgs = [];
  const ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', SENTINEL: 'process-only' };
  const stateRoot = tempDir();
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner }, stateRoot, options: {
    gitContextFn: async args => { seenArgs.push(args); return { env: ENV, safeDirectories: [args.worktree] }; },
  } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  await waitFor(() => codex.state.seen.length >= 1, 'the attempt');

  assert.equal(seenArgs.length, 1);
  assert.equal(seenArgs[0].worktree, stateRoot);
  assert.equal(seenArgs[0].baseEnv.GIT_DIR, undefined);
  assert.equal(seenArgs[0].baseEnv.GIT_TERMINAL_PROMPT, '0');
  assert.equal(codex.state.seen[0].gitEnv, ENV, 'the context environment is handed over exactly');
  assert.ok(codex.state.seen[0].prompt.startsWith('Git trust for this workspace is process-scoped'));
  assert.ok(codex.state.seen[0].prompt.includes('safe.directory'));
  assert.ok(codex.state.seen[0].prompt.includes('Never use safe.directory=*'));

  codex.release(0, { text: 'done', kind: 'ok', model: 'gpt-6-astra' });
  const settled = await idle(chat, id);
  assert.deepEqual(settled.messages.at(-1).trajectory[0].gitTrust, { available: true });
  await chat.close();
});

test('a git discovery failure preserves the read-only chat with an honest warning', async () => {
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner }, options: {
    gitContextFn: async () => { throw new Error('fatal: not a git repository (or any parent): C:/secret/path'); },
  } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  await waitFor(() => codex.state.seen.length >= 1, 'the attempt');

  assert.ok(codex.state.seen[0].gitEnv, 'discovery failure must still strip inherited repository overrides');
  assert.equal(codex.state.seen[0].gitEnv.GIT_DIR, undefined);
  assert.equal(codex.state.seen[0].gitEnv.GIT_TERMINAL_PROMPT, '0');
  assert.equal(codex.state.seen[0].prompt.includes('Git trust for this workspace'), false);

  codex.release(0, { text: 'still read-only', kind: 'ok', model: 'gpt-6-astra' });
  const settled = await idle(chat, id);
  const answer = settled.messages.at(-1);
  assert.equal(answer.content, 'still read-only', 'the read-only chat keeps working');
  assert.equal(answer.mode, 'plan');
  assert.equal(answer.trajectory[0].gitTrust.available, false);
  assert.equal(answer.trajectory[0].gitTrust.code, 'git_trust_unavailable');
  assert.match(answer.trajectory[0].gitTrust.message, /dubious ownership/);
  assert.equal(answer.trajectory[0].gitTrust.message.includes('C:/secret/path'), false,
    'the raw discovery error is never republished');
  await chat.close();
});

test('the git context is discovered once per chat, not once per turn', async () => {
  let calls = 0;
  const stateRoot = tempDir();
  const codex = fakeInteractive({ provider: 'codex' });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner }, stateRoot, options: {
    gitContextFn: async args => { calls += 1; return { env: { SENTINEL: 'once' }, safeDirectories: [args.worktree] }; },
  } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;

  await turn(chat, id, { text: 'first', provider: 'codex', mode: 'plan' });
  await waitFor(() => codex.state.seen.length >= 1, 'the first attempt');
  codex.release(0, { text: 'one', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  await turn(chat, id, { text: 'second', provider: 'codex' });
  await waitFor(() => codex.state.seen.length >= 2, 'the second attempt');
  codex.release(1, { text: 'two', kind: 'ok', model: 'gpt-6-astra' });
  await idle(chat, id);

  assert.equal(calls, 1, 'the worktree trust is derived once and reused');
  assert.equal(codex.state.seen[0].gitEnv.SENTINEL, 'once');
  assert.equal(codex.state.seen[1].gitEnv.SENTINEL, 'once');
  await chat.close();
});


test('steer admission persists UTF-16 offsets without duplicating text and preserves them through acknowledgement and finalization', async () => {
  let acknowledge;
  const codex = fakeInteractive({ onSteer: (request, seat, api) => api.state.steers.length === 1
    ? new Promise(resolve => { acknowledge = resolve; }) : { status: 'accepted', provider: 'codex' } });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id), prefix = 'Before \u{1f642}\n';
  const hash = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  codex.state.seen[0].onText(prefix);
  const pending = steer(chat, id, { text: 'First correction', id: 'offset-first', expectedTurnId: active.id });
  await waitFor(() => acknowledge, 'persisted steer admission');
  const saved = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
  const persisted = saved.sessions.find(s => s.id === id).messages.find(m => m.steering)?.steering;
  assert.equal(persisted.assistantOffset, prefix.length);
  assert.equal(persisted.assistantPrefixHash, hash(prefix));
  assert.equal(Object.values(persisted).includes(prefix), false);
  assert.equal(persisted.status, 'pending');
  codex.state.seen[0].onText('After first\n');
  acknowledge({ status: 'accepted', provider: 'codex' });
  assert.equal((await pending).status, 202);
  await steer(chat, id, { text: 'Second correction', id: 'offset-second', expectedTurnId: active.id });
  const beforeFinal = (await detail(chat, id)).body.session.messages.filter(m => m.steering);
  assert.deepEqual(beforeFinal.map(m => m.steering.assistantOffset), [prefix.length, (prefix + 'After first\n').length]);
  assert.equal(Object.hasOwn(beforeFinal[0].steering, 'assistantPrefixHash'), false, 'hash stays internal');
  codex.release(0, { text: prefix + 'After first\nFinal', kind: 'ok' });
  const final = await idle(chat, id);
  assert.equal(final.messages.at(-1).turnId, active.id);
  assert.deepEqual(final.messages.filter(m => m.steering).map(m => m.steering.assistantOffset),
    beforeFinal.map(m => m.steering.assistantOffset));
  await chat.close();
  const reloaded = makeChat({ stateRoot: chat.stateRoot, interactiveRunners: { codex: codex.runner } });
  const afterReload = (await detail(reloaded, id)).body.session;
  assert.equal(afterReload.messages.at(-1).turnId, active.id);
  assert.deepEqual(afterReload.messages.filter(m => m.steering).map(m => m.steering.assistantOffset),
    beforeFinal.map(m => m.steering.assistantOffset));
});

test('replacement final text invalidates only mismatched prefix positions, regardless of delivery status', async () => {
  for (const status of ['accepted', 'queued', 'unknown']) {
    const codex = fakeInteractive({ steerResult: { status, provider: 'codex' } });
    const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
    const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
    await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
    const active = await steerable(chat, id);
    codex.state.seen[0].onText('Same ');
    await steer(chat, id, { text: 'first', id: 'prefix-first', expectedTurnId: active.id });
    codex.state.seen[0].onText('streamed words');
    await steer(chat, id, { text: 'second', id: 'prefix-second', expectedTurnId: active.id });
    const live = (await detail(chat, id)).body.session.messages.filter(m => m.steering);
    assert.deepEqual(live.map(m => m.steering.assistantOffset), [5, 19]);
    assert.ok(live.every(m => m.steering.status === status));
    codex.release(0, { text: 'Same replacement final', kind: 'ok' });
    const final = await idle(chat, id);
    assert.deepEqual(final.messages.filter(m => m.steering).map(m => m.steering.assistantOffset), [5, null]);
    assert.equal(final.messages.at(-1).turnId, active.id);
    await chat.close();
  }
});

test('stream ring truncation invalidates earlier offsets even when repetitive prefixes would hash equally', async () => {
  const codex = fakeInteractive();
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id);
  codex.state.seen[0].onText('xxx');
  await steer(chat, id, { text: 'correction', id: 'ring-offset', expectedTurnId: active.id });
  codex.state.seen[0].onText('x'.repeat(16 * 1024));
  assert.equal((await detail(chat, id)).body.session.messages.find(m => m.steering).steering.assistantOffset, null);
  codex.release(0, { text: 'x'.repeat(16 * 1024), kind: 'ok' });
  assert.equal((await idle(chat, id)).messages.find(m => m.steering).steering.assistantOffset, null);
});

test('interrupted checkpoint recovery keeps matching offsets, rejects malformed metadata and never replays pending steering', async () => {
  const stateRoot = tempDir(), sessionId = crypto.randomUUID(), turnId = crypto.randomUUID();
  const prefix = 'Before \u{1f642}', now = Date.now();
  const hash = crypto.createHash('sha256').update(prefix, 'utf8').digest('hex');
  const markers = [
    { id: 'good', assistantOffset: prefix.length, assistantPrefixHash: hash },
    { id: 'bad-hash', assistantOffset: prefix.length, assistantPrefixHash: 'credential-shaped-not-a-hash' },
    { id: 'bad-offset', assistantOffset: 1.5, assistantPrefixHash: hash },
    { id: 'mismatch', assistantOffset: prefix.length, assistantPrefixHash: '0'.repeat(64) },
  ];
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({ version: 1, sessions: [{
    id: sessionId, title: 'Fixture', updatedAt: now,
    activeTurn: { id: turnId, provider: 'codex', partialText: prefix + ' after', status: 'running',
      trajectory: [{ id: crypto.randomUUID(), provider: 'codex', model: 'mock', status: 'running' }] },
    messages: markers.map(marker => ({ id: crypto.randomUUID(), role: 'user', content: marker.id,
      createdAt: now, trajectory: [], steering: { ...marker, turnId, provider: 'codex', status: 'pending', assistantPrefix: 'must-drop' } })),
  }] }));
  const codex = fakeInteractive();
  const chat = makeChat({ stateRoot, interactiveRunners: { codex: codex.runner } });
  await chat.store.flush();
  const recovered = (await detail(chat, sessionId)).body.session;
  assert.equal(codex.state.seen.length, 0);
  assert.equal(recovered.activeTurn, null);
  assert.equal(recovered.messages.at(-1).turnId, turnId);
  assert.deepEqual(recovered.messages.filter(m => m.steering).map(m => m.steering.assistantOffset),
    [prefix.length, null, null, null]);
  assert.ok(recovered.messages.filter(m => m.steering).every(m => m.steering.status === 'unknown'));
  const saved = JSON.parse(fs.readFileSync(path.join(stateRoot, 'cockpit-chat.json'), 'utf8'));
  const stored = saved.sessions[0].messages.filter(m => m.steering);
  assert.equal(stored[0].steering.assistantPrefixHash, hash);
  assert.doesNotMatch(JSON.stringify(stored), /credential-shaped|must-drop/);
});


test('live chronology uses the exact untrimmed stream and falls back when the final adapter trims it', async () => {
  const codex = fakeInteractive();
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'start', provider: 'codex', mode: 'plan' });
  const active = await steerable(chat, id), prefix = ' \nBefore \u{1f642} ';
  codex.state.seen[0].onText(prefix);
  await steer(chat, id, { text: 'correction', id: 'whitespace-position', expectedTurnId: active.id });
  const response = (await detail(chat, id)).body;
  assert.equal(response.partialText, prefix);
  assert.equal(response.session.messages.find(m => m.steering).steering.assistantOffset, prefix.length);
  codex.release(0, { text: prefix + 'final', kind: 'ok' });
  const final = await idle(chat, id);
  assert.equal(final.messages.at(-1).content, (prefix + 'final').trim());
  assert.equal(final.messages.find(m => m.steering).steering.assistantOffset, null);
});
