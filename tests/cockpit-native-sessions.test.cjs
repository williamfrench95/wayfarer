'use strict';

// Provider-native session continuity: the cockpit persists one opaque handle plus a message
// watermark per provider and never trusts a provider's own transcript. These are the focused
// regressions for that slice: a fresh turn records a handle, a resumed turn is given only its
// unseen delta and advances the watermark after the assistant append, a provider switch keeps one
// handle per provider, a handoff names the provider it pauses (and reclaim clears the links, never
// any file), a branch and a clear discard links, and an onSession the store cannot persist (or that
// arrives after the turn settled) throws instead of leaving a stale handle behind. Every
// interactive adapter is injected here, so no SDK, CLI or child process runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable, PassThrough } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
const { runCodexInteractive, NATIVE_SESSION_MISSING_CODE } = require('../src/workers/cockpit-codex-interactive.cjs');

const TOKEN = 'test-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';
const NATIVE_CODEX = '0f6b6a4e-2f5c-4a1e-9c4a-1f2c3d4e5f60';
const NATIVE_CLAUDE = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-native-'));

function call(chat, options = {}) {
  const chunks = options.body === undefined ? [] : [Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))];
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

/** An injected interactive adapter double that records every call it is handed. */
function adapter(run) {
  const seen = [];
  const runner = options => { seen.push(options); return Promise.resolve().then(() => run(options)); };
  return { seen, runner };
}

/** The ordinary adapter: it announces its provider-native id before it answers. */
const answers = (text, nativeId) => async options => {
  if (nativeId) await options.onSession(nativeId);
  return { text, model: options.model, kind: 'ok' };
};

/** Fresh, healthy observations for both frontiers, so quota routing is the only variable. */
function healthyResources() {
  const now = Date.now();
  const reset = Math.floor((now + 3600000) / 1000);
  return { at: now,
    codex: { limits: [{ id: 'codex', at: now,
      primary: { usedPercent: 10, resetsAt: reset }, secondary: { usedPercent: 10, resetsAt: reset } }] },
    claude: { quota: { status: 'observed', at: now,
      windows: { five_hour: { usedPercent: 10, resetsAt: reset }, seven_day: { usedPercent: 10, resetsAt: reset } } } } };
}

/** A ready read-only DSH runner double that counts its dispatches. */
function dshRunner() {
  const runner = () => Promise.resolve({ text: 'dsh answer', status: 'succeeded' });
  const state = { calls: 0 };
  const counted = () => { state.calls += 1; return runner(); };
  counted.available = () => true;
  counted.writeCapable = false;
  counted.close = () => Promise.resolve();
  counted.state = state;
  return counted;
}

function makeChat({ codex, claude, dsh, stateRoot = tempDir(), options = {} } = {}) {
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    memory: false, ...options,
    runners: { findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null),
      ...(dsh ? { dsh } : {}) },
    interactiveRunners: { ...(codex ? { codex: codex.runner } : {}), ...(claude ? { claude: claude.runner } : {}) } });
  chat.stateRoot = stateRoot;
  return chat;
}

const newSession = (chat, body = { mode: 'plan' }) => call(chat, { method: 'POST', path: BASE, body });
const detail = (chat, id) => call(chat, { path: `${BASE}/${id}` });
const send = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
const readState = chat => JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };

async function idle(chat, id) {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const body = (await detail(chat, id)).body;
    if (body.session && body.session.activeTurn === null) return body.session;
    await settle();
  }
  throw new Error('the turn never settled');
}

test('a fresh interactive turn records its native handle and the message it answered', async () => {
  const codex = adapter(answers('first answer', NATIVE_CODEX));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;

  assert.equal((await send(chat, created.id, { text: 'hello', provider: 'codex' })).status, 202);
  const settled = await idle(chat, created.id);

  // The first turn has no handle to resume, so it carries the whole bounded transcript.
  assert.equal(codex.seen.length, 1);
  assert.equal(codex.seen[0].nativeSessionId, undefined);
  assert.match(codex.seen[0].prompt, /User: hello/);

  // The handle is published with the assistant message this turn appended as its watermark.
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content, 'first answer');
  assert.equal(settled.nativeSessions.codex.id, NATIVE_CODEX);
  assert.equal(settled.nativeSessions.codex.lastMessageId, assistant.id);
  assert.equal(settled.nativeControl, 'dashboard');
  assert.match(settled.nativeContinuity, /single controller/);

  // The handle is durable, not only in memory.
  await chat.close();
  const stored = readState(chat).sessions[0].nativeSessions.codex;
  assert.deepEqual({ id: stored.id, lastMessageId: stored.lastMessageId },
    { id: NATIVE_CODEX, lastMessageId: assistant.id });
});

test('a resumed turn is given only the unseen delta and advances the watermark after the append', async () => {
  let calls = 0;
  const codex = adapter(async options => {
    calls += 1;
    await options.onSession(NATIVE_CODEX);
    return { text: `answer ${calls}`, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;

  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const first = await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  const second = await idle(chat, created.id);

  assert.equal(codex.seen.length, 2);
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX); // told to resume its own thread
  assert.match(codex.seen[1].prompt, /User: second/);
  assert.equal(codex.seen[1].prompt.includes('User: hello'), false); // the delta, never a replay
  assert.equal(codex.seen[1].prompt.includes('answer 1'), false);

  const assistant = second.messages.at(-1);
  assert.equal(assistant.content, 'answer 2');
  assert.equal(second.nativeSessions.codex.id, NATIVE_CODEX);
  assert.equal(second.nativeSessions.codex.lastMessageId, assistant.id);
  assert.notEqual(second.nativeSessions.codex.lastMessageId, first.nativeSessions.codex.lastMessageId);

  await chat.close();
  assert.equal(readState(chat).sessions[0].nativeSessions.codex.lastMessageId, assistant.id);
});

test('a provider switch keeps one handle per provider and gives each its own delta', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const claude = adapter(answers('claude answer', NATIVE_CLAUDE));
  const chat = makeChat({ codex, claude });
  const created = (await newSession(chat)).body.session;

  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'claude' });
  const afterClaude = await idle(chat, created.id);

  // Claude owns no handle yet, so it starts a fresh native session from the bounded transcript and
  // never inherits the Codex link.
  assert.equal(claude.seen.length, 1);
  assert.equal(claude.seen[0].nativeSessionId, undefined);
  assert.match(claude.seen[0].prompt, /User: hello/);
  assert.deepEqual(Object.keys(afterClaude.nativeSessions).sort(), ['claude', 'codex']);

  await send(chat, created.id, { text: 'third', provider: 'codex' });
  const switched = await idle(chat, created.id);

  // Codex resumes its own watermark: the delta is everything since its last answer, which includes
  // the turns the other provider appended.
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX);
  assert.match(codex.seen[1].prompt, /User: third/);
  assert.match(codex.seen[1].prompt, /Assistant: claude answer/);
  assert.equal(codex.seen[1].prompt.includes('User: hello'), false);
  assert.deepEqual({ codex: switched.nativeSessions.codex.id, claude: switched.nativeSessions.claude.id },
    { codex: NATIVE_CODEX, claude: NATIVE_CLAUDE });
  await chat.close();
});

test('handoff pauses the named provider and reclaim clears only the cockpit links', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const claude = adapter(answers('claude answer', NATIVE_CLAUDE));
  const chat = makeChat({ codex, claude });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'claude' });
  const both = await idle(chat, created.id);
  assert.deepEqual(Object.keys(both.nativeSessions).sort(), ['claude', 'codex']);

  const route = (name, body) => call(chat, { method: 'POST', path: `${BASE}/${created.id}/${name}`, body });
  // The named provider is handed off even though Codex is listed first in the provider order.
  const handed = await route('handoff', { provider: 'claude' });
  assert.equal(handed.status, 200);
  assert.equal(handed.body.nativeProvider, 'claude');
  assert.equal(handed.body.session.nativeControl, 'external');
  assert.equal(handed.body.session.nativeSessions.codex.id, NATIVE_CODEX); // the other link stays
  assert.equal(readState(chat).sessions[0].nativeControl, 'external'); // and the pause is durable

  // Nothing may be sent from the dashboard until the chat is deliberately reclaimed.
  const refusedTurn = await send(chat, created.id, { text: 'third', provider: 'codex' });
  assert.deepEqual([refusedTurn.status, refusedTurn.body.error.code], [409, 'native_external']);

  // A handoff must name a provider the chat actually links to; reclaim takes no fields at all.
  const cases = [
    [{}, 400, 'native_provider_required'],
    [{ provider: 'agy' }, 400, 'native_provider_invalid'],
    [{ provider: 'claude', nativeId: NATIVE_CLAUDE }, 400, 'native_control_invalid'],
  ];
  for (const [body, status, code] of cases) {
    const answer = await route('handoff', body);
    assert.deepEqual([answer.status, answer.body.error.code], [status, code]);
  }
  assert.deepEqual((await route('reclaim', { provider: 'claude' })).body.error.code, 'native_control_invalid');

  const reclaimed = await route('reclaim', {});
  assert.equal(reclaimed.status, 200);
  assert.equal(reclaimed.body.reclaimed, true);
  assert.equal(reclaimed.body.nativeControl, 'dashboard');
  assert.equal(reclaimed.body.session.nativeSessions, undefined); // every link is gone
  assert.match(reclaimed.body.nativeNote, /provider keeps its own transcript/);

  // Only the links are cleared: the conversation and its file are still there, and the provider
  // that was handed off is no longer linked, so it can never be handed off again unnoticed.
  const stored = readState(chat).sessions[0];
  assert.deepEqual(stored.nativeSessions, {});
  assert.equal(stored.nativeControl, 'dashboard');
  assert.deepEqual(stored.messages.map(message => message.content), ['hello', 'codex answer', 'second', 'claude answer']);
  assert.equal(fs.existsSync(path.join(chat.stateRoot, 'cockpit-chat.json')), true);
  assert.deepEqual([(await route('handoff', { provider: 'claude' })).status,
    (await route('handoff', { provider: 'codex' })).status], [409, 409]);
  await chat.close();
});

test('a branch and a clear discard native links instead of copying them', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(settled.nativeSessions.codex.id, NATIVE_CODEX);

  const forked = await call(chat, { method: 'POST', path: `${BASE}/${created.id}/branch`, body: { messageId: settled.messages[0].id } });
  assert.equal(forked.status, 200);
  const branch = forked.body.session;
  assert.notEqual(branch.id, created.id);
  // A branch is a new chat with its own shorter history: it inherits no link and no handoff pause.
  assert.deepEqual([branch.nativeSessions, branch.nativeControl], [undefined, undefined]);
  assert.deepEqual(branch.messages.map(message => message.content), ['hello']);
  // The source session is preserved untouched, link included.
  assert.equal((await detail(chat, created.id)).body.session.nativeSessions.codex.id, NATIVE_CODEX);

  const cleared = await call(chat, { method: 'POST', path: `${BASE}/${created.id}/clear`, body: {} });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.session.messages, []);
  assert.equal(cleared.body.session.nativeSessions, undefined);
  const stored = readState(chat).sessions;
  const record = stored.find(session => session.id === created.id);
  assert.deepEqual(record.nativeSessions, {});
  // The branch owns the dashboard from the start instead of inheriting a pause it never earned,
  // and no record's link survives the clear.
  assert.equal(stored.find(session => session.id === branch.id).nativeControl, 'dashboard');
  assert.deepEqual(stored.flatMap(session => Object.keys(session.nativeSessions || {})), []);
  await chat.close();
});

test('an onSession the store cannot persist fails the turn and leaves no handle behind', async () => {
  const stateRoot = tempDir();
  let release = null;
  const gate = new Promise(resolve => { release = resolve; });
  let failure = null;
  const codex = adapter(async options => {
    await gate;
    try {
      await options.onSession(NATIVE_CODEX);
    } catch (error) {
      failure = error;
      throw error;
    }
    return { text: 'answer', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex, stateRoot });
  const created = (await newSession(chat)).body.session;

  assert.equal((await send(chat, created.id, { text: 'hello', provider: 'codex' })).status, 202);
  for (let attempt = 0; attempt < 2000 && !codex.seen.length; attempt += 1) await settle();
  assert.equal(codex.seen.length, 1);
  // The state root becomes a file: every later write fails exactly like a disk fault.
  fs.rmSync(stateRoot, { recursive: true, force: true });
  fs.writeFileSync(stateRoot, 'a file where the state root should be');
  release();

  const settled = await idle(chat, created.id);
  assert.deepEqual([failure.status, failure.code], [500, 'store_unavailable']);
  // The refused report is never left behind: no handle, no borrowed control, no running turn.
  assert.deepEqual([settled.nativeSessions, settled.nativeControl, settled.activeTurn], [undefined, undefined, null]);
  assert.equal(chat.status().storeError instanceof Error, true);
  await chat.close();
});

test('an onSession that arrives after a cancel throws and never restores the old handle', async () => {
  let lateFailure = null;
  const codex = adapter(async options => {
    if (!options.nativeSessionId) {
      await options.onSession(NATIVE_CODEX);
      return { text: 'first answer', model: options.model, kind: 'ok' };
    }
    // The resumed attempt is cancelled: by the time the adapter reports its id the provider's own
    // thread is in an unknown position, so a late report must be refused instead of reattached.
    await new Promise(resolve => {
      options.signal.addEventListener('abort', () => {
        setImmediate(async () => {
          try {
            await options.onSession(options.nativeSessionId);
          } catch (error) {
            lateFailure = error;
          }
          resolve();
        });
      }, { once: true });
    });
    return { text: '', model: options.model, kind: 'error' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;

  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(settled.nativeSessions.codex.id, NATIVE_CODEX);

  assert.equal((await send(chat, created.id, { text: 'second', provider: 'codex' })).status, 202);
  for (let attempt = 0; attempt < 2000 && codex.seen.length < 2; attempt += 1) await settle();
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${created.id}/cancel`, body: {} })).status, 200);
  const cancelled = await idle(chat, created.id);
  for (let attempt = 0; attempt < 2000 && !lateFailure; attempt += 1) await settle();

  assert.deepEqual([lateFailure.status, lateFailure.code], [409, 'native_id_stale']);
  // An attempt that did not genuinely complete leaves no link at all: the pre-attempt handle is
  // never restored, because no controller is driving that thread any more.
  assert.deepEqual([cancelled.nativeSessions, cancelled.nativeControl], [undefined, undefined]);
  await chat.close();
  assert.deepEqual(readState(chat).sessions[0].nativeSessions, {});
});

test('a Stop aborts the direct Flash request and is recorded as cancelled, never a failure', async () => {
  // The direct (non-injected) DeepSeek path owns its own HTTPS request, so the turn's abort signal
  // has to reach that request. The stub stands in for api.deepseek.com: nothing leaves this process.
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const realRequest = https.request;
  const calls = [];
  https.request = (url, options) => {
    const request = new EventEmitter();
    request.aborted = false;
    request.setTimeout = () => request;
    request.end = () => { request.sent = true; };
    request.destroy = error => { request.aborted = true; request.emit('error', error || new Error('aborted')); };
    if (options.signal) options.signal.addEventListener('abort', () => request.destroy(new Error('aborted')), { once: true });
    calls.push({ url, options, request });
    return request;
  };
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-key-never-sent';
  try {
    const chat = makeChat({});
    const created = (await newSession(chat)).body.session;
    assert.equal((await send(chat, created.id, { text: 'hello', provider: 'deepseek' })).status, 202);
    for (let attempt = 0; attempt < 2000 && !calls.length; attempt += 1) await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
    assert.equal(calls[0].options.signal instanceof AbortSignal, true); // the turn's own signal
    assert.equal(calls[0].request.sent, true);

    assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${created.id}/cancel`, body: {} })).status, 200);
    const cancelled = await idle(chat, created.id);

    // Stop really tore the request down, and the turn is cancelled rather than a provider error.
    assert.equal(calls[0].request.aborted, true);
    assert.deepEqual(cancelled.messages.at(-1).trajectory.map(entry => entry.status), ['cancelled']);
    await chat.close();
  } finally {
    https.request = realRequest;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  }
});

// ---- sanitized failure diagnostics ---------------------------------------------------------
// A failed interactive turn must persist a useful, allowlisted {code,message} and a fallback
// assistant line, while the adapter's raw error text (stderr, URLs, paths, prompts, credentials)
// never reaches the store. Only the adapter's exact missing-native code is recoverable, once, and
// only before any output, tool, quota, cancellation or generic failure.

/** The persisted JSON of one chat, read back through the public flush() seam. */
const storedText = async chat => {
  await chat.store.flush();
  return fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
};

test('a failed interactive turn publishes one sanitized allowlisted diagnostic per failure class', async () => {
  const cases = [
    ['startup', { text: '', kind: 'error', error: 'codex app-server failed: spawn codex.exe ENOENT' },
      'The provider session could not be started.'],
    ['auth', { text: '', kind: 'error', error: '401 unauthorized: invalid api key' },
      'The provider rejected the credentials or the account is not authorized.'],
    ['model', { text: '', kind: 'error', error: 'invalid model gpt-6-astra' },
      'The requested provider model is not available.'],
    ['quota', { text: '', kind: 'quota', error: 'usage limit reached' },
      'The provider reported a usage limit, so the turn stopped.'],
    ['generic', { text: '', kind: 'error', error: 'kernel panic at 0xdeadbeef' },
      'The provider turn failed before it produced an answer.'],
  ];
  for (const [code, failure, message] of cases) {
    const codex = adapter(async options => ({ ...failure, model: options.model }));
    const chat = makeChat({ codex });
    const created = (await newSession(chat)).body.session;
    await send(chat, created.id, { text: 'hello', provider: 'codex' });
    const settled = await idle(chat, created.id);
    const assistant = settled.messages.at(-1);
    assert.deepEqual(assistant.trajectory.at(-1).diagnostic, { code, message }, code);
    assert.equal(assistant.content, message, code);
    await chat.close();
  }
});

test('a timed-out interactive adapter records a sanitized timeout diagnostic', async () => {
  const codex = adapter(() => new Promise(() => {}));
  const timers = { setTimeout: callback => { setImmediate(callback); return 1; }, clearTimeout: () => {} };
  const chat = makeChat({ codex, options: { timers } });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'slow', provider: 'codex' });
  const settled = await idle(chat, created.id);
  const assistant = settled.messages.at(-1);
  assert.deepEqual(assistant.trajectory.at(-1).diagnostic,
    { code: 'timeout', message: 'The provider turn timed out before it produced an answer.' });
  assert.equal(assistant.content, 'The provider turn timed out before it produced an answer.');
  await chat.close();
});

test('a cancelled interactive turn records a cancelled diagnostic and keeps its empty content', async () => {
  const codex = adapter(() => new Promise(() => {}));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hang', provider: 'codex' });
  for (let attempt = 0; attempt < 2000 && !codex.seen.length; attempt += 1) await settle();
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${created.id}/cancel`, body: {} })).status, 200);
  const settled = await idle(chat, created.id);
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.trajectory.at(-1).diagnostic.code, 'cancelled');
  assert.equal(assistant.content, '');
  await chat.close();
});

test('a failed interactive turn persists no raw stderr, URL, path, prompt or credential', async () => {
  const raw = 'boom https://api.example.com/v1?token=SECRET-LIVE C:\\dev\\private\\notes.txt USER-PROMPT-SECRET sk-live-abcdef';
  const codex = adapter(async options => ({ text: '', kind: 'error', error: raw, model: options.model }));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(settled.messages.at(-1).content, 'The provider turn failed before it produced an answer.');
  const stored = await storedText(chat);
  for (const secret of ['SECRET-LIVE', 'api.example.com', 'private', 'notes.txt', 'USER-PROMPT-SECRET', 'sk-live-abcdef']) {
    assert.equal(stored.includes(secret), false, `${secret} must never be persisted`);
  }
  await chat.close();
});

test('a failed interactive turn keeps genuine adapter text instead of the error notice', async () => {
  const codex = adapter(async options => ({ text: 'partial answer', kind: 'error', error: 'boom', model: options.model }));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.content, 'partial answer');
  assert.equal(assistant.trajectory.at(-1).diagnostic.code, 'generic');
  // Genuine provider text is never replaced by the notice, so it is not flagged synthetic.
  assert.equal((await storedText(chat)).includes('"synthetic":true'), false);
  await chat.close();
});

test('a streamed-only partial survives an adapter failure as the failure content', async () => {
  const codex = adapter(async options => {
    options.onText('streamed partial');
    return { text: '', kind: 'error', error: 'stream closed after output', model: options.model };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);
  const assistant = settled.messages.at(-1);

  assert.equal(codex.seen.length, 1, 'a streamed partial must not be retried');
  assert.equal(assistant.content, 'streamed partial');
  assert.equal(assistant.synthetic, undefined, 'genuine streamed text must not be marked synthetic');
  assert.deepEqual(assistant.trajectory.at(-1).diagnostic,
    { code: 'generic', message: 'The provider turn failed before it produced an answer.' });
  assert.equal((await storedText(chat)).includes('"synthetic":true'), false);
  await chat.close();
});

test('an unexpected dispatch exception records a generic diagnostic and never the raw error', async () => {
  const raw = 'unexpected dispatch https://private.example/secret sk-live-abcdef';
  let explode = false;
  const timers = {
    setTimeout: (callback, ms) => {
      if (explode) throw new Error(raw);
      return setTimeout(callback, ms);
    },
    clearTimeout
  };
  const codex = adapter(answers('unused', NATIVE_CODEX));
  const chat = makeChat({ codex, options: { timers } });
  const created = (await newSession(chat)).body.session;

  explode = true;
  assert.equal((await send(chat, created.id, { text: 'hello', provider: 'codex' })).status, 202);
  const settled = await idle(chat, created.id);
  const assistant = settled.messages.at(-1);

  assert.deepEqual(assistant.trajectory.at(-1).diagnostic,
    { code: 'generic', message: 'The provider turn failed before it produced an answer.' });
  assert.equal(assistant.content, 'The provider turn failed before it produced an answer.');
  const stored = await storedText(chat);
  for (const secret of ['private.example', 'sk-live-abcdef', 'unexpected dispatch']) {
    assert.equal(stored.includes(secret), false, `${secret} must never be persisted`);
  }
  await chat.close();
});

test('a persisted error notice is shown to the user but never replayed to the provider', async () => {
  const prompts = [];
  const codex = adapter(async options => {
    prompts.push(options.prompt);
    if (prompts.length === 1) return { text: '', kind: 'error', error: 'boom', model: options.model };
    return { text: 'second answer', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'first', provider: 'codex' });
  const failed = await idle(chat, created.id);
  assert.equal(failed.messages.at(-1).content, 'The provider turn failed before it produced an answer.');
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  await idle(chat, created.id);
  assert.equal(prompts.length, 2);
  // The real conversation travels, but the synthetic error notice is not injected into history.
  assert.match(prompts[1], /User: first/);
  assert.match(prompts[1], /User: second/);
  assert.equal(prompts[1].includes('failed before it produced'), false);
  await chat.close();
});

test('a resumed Codex turn whose native thread is gone recovers once with a fresh bounded session', async () => {
  const codex = adapter(async options => {
    if (options.nativeSessionId) {
      return { text: '', kind: 'error', errorCode: 'native_session_missing', error: 'no rollout found', model: options.model };
    }
    await options.onSession(NATIVE_CODEX);
    return { text: codex.seen.length > 2 ? 'recovered answer' : 'first answer', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const first = await idle(chat, created.id);
  assert.equal(first.nativeSessions.codex.id, NATIVE_CODEX);

  await send(chat, created.id, { text: 'second', provider: 'codex' });
  const settled = await idle(chat, created.id);

  // fresh start, refused resume, then exactly one recovery fresh start — same provider, no other retry.
  assert.equal(codex.seen.length, 3);
  assert.equal(codex.seen[0].nativeSessionId, undefined);
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX);
  assert.equal(codex.seen[2].nativeSessionId, undefined);
  // The conversation is preserved and the recovery carries the full bounded context.
  assert.match(codex.seen[2].prompt, /User: hello/);
  assert.match(codex.seen[2].prompt, /Assistant: first answer/);
  assert.match(codex.seen[2].prompt, /User: second/);
  assert.deepEqual(settled.messages.map(message => message.content), ['hello', 'first answer', 'second', 'recovered answer']);

  // The stale link was dropped, the recovery is a separate attempt marked `recovery`, and the new
  // handle is persisted only after the recovery genuinely completed.
  const trajectory = settled.messages.at(-1).trajectory;
  assert.deepEqual(trajectory.map(entry => entry.status), ['error', 'completed']);
  assert.equal(trajectory[0].diagnostic.code, 'native_session_missing');
  assert.equal(trajectory[0].recovery, undefined);
  assert.equal(trajectory[1].recovery, true);
  assert.equal(settled.nativeSessions.codex.id, NATIVE_CODEX);
  await chat.close();
});

test('a native recovery keeps the provider budget for Claude and DSH, each provider once', async () => {
  let codexCalls = 0;
  const codex = adapter(async options => {
    codexCalls += 1;
    if (options.nativeSessionId) {
      return { text: '', kind: 'error', errorCode: 'native_session_missing', error: 'no rollout found', model: options.model };
    }
    if (codexCalls === 1) { await options.onSession(NATIVE_CODEX); return { text: 'first answer', model: options.model, kind: 'ok' }; }
    return { text: '', kind: 'quota', error: 'usage limit reached', model: options.model };
  });
  const claude = adapter(async options => ({ text: '', kind: 'quota', error: 'usage limit reached',
    retryAfterMs: 120000, model: options.model }));
  const dsh = dshRunner();
  const chat = makeChat({ codex, claude, dsh, options: { getResources: healthyResources } });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'auto' });
  const first = await idle(chat, created.id);
  assert.equal(first.nativeSessions.codex.id, NATIVE_CODEX);

  const before = Date.now();
  await send(chat, created.id, { text: 'second', provider: 'auto' });
  const settled = await idle(chat, created.id);
  const after = Date.now();
  const assistant = settled.messages.at(-1);
  // refused resume, one Codex recovery, then Claude, then DSH: the recovery does not eat a slot
  // and no provider is replayed, so the third distinct provider still gets a turn.
  assert.deepEqual(assistant.trajectory.map(entry => [entry.model, entry.status]),
    [['gpt-6-astra', 'error'], ['gpt-6-astra', 'error'], ['claude-fable-5-2', 'error'], ['deepseek-flash', 'completed']]);
  assert.equal(assistant.trajectory[0].recovery, undefined);
  assert.equal(assistant.trajectory[1].recovery, true);
  assert.equal(assistant.trajectory[0].diagnostic.code, 'native_session_missing');
  assert.equal(assistant.trajectory[1].diagnostic.code, 'quota');
  assert.deepEqual([assistant.provider, assistant.content], ['dsh', 'dsh answer']);
  assert.deepEqual([codex.seen.map(options => options.nativeSessionId), claude.seen.length, dsh.state.calls],
    [[undefined, NATIVE_CODEX, undefined], 1, 1]);
  // The adapter's own RetryAfter reaches the policy instead of being invented from prose.
  const retryAt = chat.policySnapshot().lastDecision.retryAt;
  assert.ok(retryAt >= before + 120000 && retryAt <= after + 120000, `retryAt ${retryAt} outside [${before + 120000}, ${after + 120000}]`);
  await chat.close();
});

test('an exhausted provider sequence still finishes the turn instead of leaving it unanswered', async () => {
  const codex = adapter(async options => ({ text: '', kind: 'quota', error: 'usage limit reached', model: options.model }));
  const claude = adapter(async options => ({ text: '', kind: 'quota', error: 'usage limit reached', model: options.model }));
  let dshCalls = 0;
  const dsh = () => { dshCalls += 1; return Promise.resolve({ text: '', status: 'failed', kind: 'quota' }); };
  dsh.available = () => true;
  dsh.writeCapable = false;
  const chat = makeChat({ codex, claude, dsh, options: { getResources: healthyResources } });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'anything left?', provider: 'auto' });
  const settled = await idle(chat, created.id);
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.role, 'assistant');
  assert.deepEqual(assistant.trajectory.map(entry => [entry.model, entry.status]),
    [['gpt-6-astra', 'error'], ['claude-fable-5-2', 'error'], ['deepseek-flash', 'error']]);
  assert.equal(assistant.trajectory[0].diagnostic.code, 'quota');
  assert.equal(assistant.trajectory[1].diagnostic.code, 'quota');
  assert.equal(dshCalls, 1);
  await chat.close();
});

test('a missing-native resume with partial output is never retried', async () => {
  let calls = 0;
  const codex = adapter(async options => {
    calls += 1;
    if (options.nativeSessionId) {
      options.onText('half an answer');
      return { text: '', kind: 'error', errorCode: 'native_session_missing', error: 'no rollout found', model: options.model };
    }
    await options.onSession(NATIVE_CODEX);
    return { text: 'first answer', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(calls, 2);
  const assistant = settled.messages.at(-1);
  assert.deepEqual(assistant.trajectory.map(entry => entry.status), ['error']);
  assert.equal(assistant.trajectory[0].diagnostic.code, 'native_session_missing');
  assert.equal(assistant.content, 'half an answer'); // the partial output is preserved; no notice is invented
  assert.equal(assistant.synthetic, undefined);
  await chat.close();
});

test('a missing-native resume that already ran a tool is never retried and keeps the resend instruction', async () => {
  let calls = 0;
  const codex = adapter(async options => {
    calls += 1;
    if (options.nativeSessionId) {
      options.onTrajectory({ phase: 'tool', status: 'start', tool: 'Read', at: 1700000000000 });
      return { text: '', kind: 'error', errorCode: 'native_session_missing', error: 'no rollout found', model: options.model };
    }
    await options.onSession(NATIVE_CODEX);
    return { text: 'first answer', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(calls, 2);
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.trajectory[0].diagnostic.code, 'native_session_missing');
  assert.match(assistant.content, /Resend your message/);
  await chat.close();
});

test('only the adapter exact missing-native code is recoverable; a lookalike never retries', async () => {
  let calls = 0;
  const codex = adapter(async options => {
    calls += 1;
    if (options.nativeSessionId) {
      return { text: '', kind: 'error', error: 'no rollout found for thread id', errorCode: 'native_session_missing_lookalike', model: options.model };
    }
    await options.onSession(NATIVE_CODEX);
    return { text: 'first answer', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(calls, 2);
  const assistant = settled.messages.at(-1);
  assert.deepEqual(assistant.trajectory.map(entry => [entry.status, entry.recovery]), [['error', undefined]]);
  // The unrecognized code is dropped, so the cockpit reports only what it can classify itself.
  assert.equal(assistant.trajectory[0].diagnostic.code, 'generic');
  await chat.close();
});

test('a fresh attempt that reports missing-native carries the explicit resend instruction', async () => {
  const codex = adapter(async options => ({ text: '', kind: 'error', errorCode: 'native_session_missing', error: 'no rollout found', model: options.model }));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);
  assert.equal(codex.seen.length, 1); // a fresh thread is never retried
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.trajectory[0].diagnostic.code, 'native_session_missing');
  assert.match(assistant.content, /Resend your message/);
  await chat.close();
});

// ---- adapter error code ----------------------------------------------------------------

/** A minimal fake `codex app-server` driven through a PassThrough stdin/stdout pair. */
function fakeCodexServer(handler) {
  const child = new EventEmitter();
  child.pid = 5150;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.signalCode = 'SIGTERM'; child.emit('exit', null, 'SIGTERM'); return true; };
  const spawnFn = (command) => (command === 'taskkill' ? new EventEmitter() : child);
  const api = {
    child, spawnFn,
    send: message => child.stdout.write(`${JSON.stringify(message)}\n`),
    reply: (id, result) => api.send({ id, result }),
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
        try { Promise.resolve(handler(JSON.parse(line), api)).catch(() => {}); } catch { /* ignore */ }
      }
      index = buffer.indexOf('\n');
    }
  });
  return api;
}

test('the Codex adapter tags only a refused thread/resume as native_session_missing', { timeout: 5000 }, async () => {
  const absent = '0f6b6a4e-2f5c-4a1e-9c4a-1f2c3d4e5f60';
  const base = { executable: 'codex.exe', prompt: 'hi', model: 'gpt-6-astra', worktree: '.', timeoutMs: 2000 };

  const missing = fakeCodexServer((message, api) => {
    if (message.method === 'initialize') return api.reply(message.id, {});
    if (message.method === 'thread/resume') {
      return api.send({ id: message.id, error: { code: -32600, message: `no rollout found for thread id ${absent}` } });
    }
    return undefined;
  });
  const refused = await runCodexInteractive({ ...base, nativeSessionId: absent, spawnFn: missing.spawnFn });
  assert.equal(refused.kind, 'error');
  assert.equal(refused.errorCode, NATIVE_SESSION_MISSING_CODE);

  const quota = fakeCodexServer((message, api) => {
    if (message.method === 'initialize') return api.reply(message.id, {});
    if (message.method === 'thread/start') return api.reply(message.id, { thread: { id: 'th-2' } });
    if (message.method === 'turn/start') {
      api.reply(message.id, { turn: { id: 'tu-2' } });
      api.send({ method: 'turn/completed', params: { threadId: 'th-2', turn: { id: 'tu-2', status: 'failed',
        error: { message: 'You have hit your usage limit.' } } } });
    }
    return undefined;
  });
  const failed = await runCodexInteractive({ ...base, spawnFn: quota.spawnFn });
  assert.equal(failed.kind, 'quota');
  assert.equal(failed.errorCode, undefined);

  const other = fakeCodexServer((message, api) => {
    if (message.method === 'initialize') return api.reply(message.id, {});
    if (message.method === 'thread/resume') return api.send({ id: message.id, error: { code: -32000, message: 'internal server error' } });
    return undefined;
  });
  const broken = await runCodexInteractive({ ...base, nativeSessionId: absent, spawnFn: other.spawnFn });
  assert.equal(broken.kind, 'error');
  assert.equal(broken.errorCode, undefined);
});
