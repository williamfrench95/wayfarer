'use strict';

// Cockpit prompt context efficiency: a prompt carries whole messages inside one honest character
// budget instead of a raw suffix that can cut a message in half. These are the focused regressions
// for that slice: a long history keeps whole turns and counts what it omitted, an empty session and
// a short one are exact, a resumed native turn keeps its delta, a delta too large to fit abandons
// the resume into a fresh bounded checkpoint rather than skipping unsent messages, a session read
// publishes sanitized context metadata and changes nothing, and the native catalog forwards the
// includeInternal query flag as a boolean. Every interactive adapter is injected, so no SDK, CLI or
// child process runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'test-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';
const NATIVE_CODEX = '0f6b6a4e-2f5c-4a1e-9c4a-1f2c3d4e5f60';
const NATIVE_CLAUDE = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
// Mirrors the constant the runtime prepends to every turn; the cap is only honest when the
// boilerplate is charged against it too.
const LEAF = 'Do not spawn, delegate to, or invoke any other agent, subagent or worker; complete this turn yourself.\n\n';
const PROMPT_LIMIT = 96 * 1024;

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-context-'));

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

/** The ordinary answer: it announces its provider-native id before it answers. */
const answers = (text, nativeId) => async options => {
  if (nativeId) await options.onSession(nativeId);
  return { text: typeof text === 'function' ? text(options) : text, model: options.model, kind: 'ok' };
};

function makeChat({ codex, claude, nativeHistory, stateRoot = tempDir() } = {}) {
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null) },
    ...(nativeHistory ? { nativeHistory } : {}),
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
  for (let attempt = 0; attempt < 4000; attempt += 1) {
    const body = (await detail(chat, id)).body;
    if (body.session && body.session.activeTurn === null) return body;
    await settle();
  }
  throw new Error('the turn never settled');
}

test('a long history keeps whole messages and counts what it omitted instead of slicing a turn', async () => {
  const BODY = 'X'.repeat(16000);
  const codex = adapter(async options => {
    // No native id is reported, so every turn is a fresh prompt over the whole history.
    await options.onSession.call(null).catch?.(() => {});
    return { text: `answer-${codex.seen.length}:${BODY}`, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  const users = [];
  for (let index = 1; index <= 7; index += 1) {
    users.push(`user-${index}:` + 'Y'.repeat(15900));
    await send(chat, created.id, { text: users[index - 1], provider: 'codex' });
    await idle(chat, created.id);
  }
  const newest = 'user-8:' + 'Y'.repeat(15900);
  await send(chat, created.id, { text: newest, provider: 'codex' });
  await idle(chat, created.id);

  const prompt = codex.seen.at(-1).prompt;
  // The hard cap holds for the whole prompt the provider received, boilerplate included.
  assert.ok(prompt.length <= PROMPT_LIMIT, `${prompt.length} exceeds the ${PROMPT_LIMIT} character cap`);
  assert.equal(prompt.startsWith(LEAF), true);
  // The current turn is intact and appears exactly once.
  assert.equal(prompt.split(newest).length - 1, 1);
  // The oldest user intent survived the dropped middle.
  assert.equal(prompt.includes(users[0]), true);
  // Whole messages only: every rendered answer is complete, so the shared body appears in exact
  // multiples and no block carries a partial answer. The newest answer may be missing entirely,
  // which is what the counted notice is for.
  const rendered = (prompt.match(/answer-\d+:/g) || []).length;
  assert.equal(prompt.split('X').length - 1, rendered * 16000);
  assert.match(prompt, /\[\d+ earlier messages? omitted: the cockpit keeps the newest 40 messages within 98304 characters\]/);
  await chat.close();
});

test('a history longer than the message window counts its extra messages against the basis', async () => {
  // 21 turns are 42 retained messages: the two older than the 40-message window are omitted from
  // the fresh prompt, and the published pair must be read against all 42, not against the window.
  const turns = 21;
  const codex = adapter(answers('answer'));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  for (let index = 1; index <= turns; index += 1) {
    await send(chat, created.id, { text: `retained-${index}`, provider: 'codex' });
    await idle(chat, created.id);
  }
  const read = await detail(chat, created.id);
  const context = read.body.context;
  const retained = read.body.session.messages.length;

  assert.equal(retained, turns * 2);
  assert.ok(retained > context.messageWindow, `${retained} is not longer than the message window`);
  assert.equal(context.messages, retained);
  assert.deepEqual({ source: context.source, provider: context.provider, basisMessages: context.basisMessages,
    messagesIncluded: context.messagesIncluded, messagesOmitted: context.messagesOmitted },
    { source: 'recent-history', provider: 'codex', basisMessages: retained,
      messagesIncluded: context.messageWindow, messagesOmitted: retained - context.messageWindow });
  // The included/omitted pair is always read against the basis it was counted from.
  assert.equal(context.messagesIncluded + context.messagesOmitted, context.basisMessages);
  await chat.close();
});

test('an empty session publishes context metadata with no messages and no transcript', async () => {
  const chat = makeChat({ codex: adapter(answers('unused', NATIVE_CODEX)) });
  const created = (await newSession(chat)).body.session;
  const read = await detail(chat, created.id);
  const context = read.body.context;

  assert.equal(read.status, 200);
  assert.deepEqual({ source: context.source, provider: context.provider, messages: context.messages,
    basisMessages: context.basisMessages, messagesIncluded: context.messagesIncluded,
    messagesOmitted: context.messagesOmitted, units: context.units, limit: context.limit,
    messageWindow: context.messageWindow }, { source: 'recent-history', provider: null, messages: 0,
    basisMessages: 0, messagesIncluded: 0, messagesOmitted: 0, units: 'characters',
    limit: PROMPT_LIMIT, messageWindow: 40 });
  // Characters, not tokens: the count is only the boilerplate an empty transcript still carries.
  assert.equal(context.characters, LEAF.length);
  assert.match(context.caveat, /character budget/i);
  assert.match(context.caveat, /compact/);
  // Metadata only: the summary names its fields and never carries a transcript.
  assert.deepEqual(Object.keys(context).sort(), ['basisMessages', 'caveat', 'characters', 'limit',
    'messageWindow', 'messages', 'messagesIncluded', 'messagesOmitted', 'provider', 'source', 'units']);
  await chat.close();
});

test('a resumed native turn is given only its unseen delta, with no duplicated latest turn', async () => {
  const codex = adapter(answers(options => `answer for ${options.nativeSessionId ? 'resume' : 'fresh'}`, NATIVE_CODEX));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;

  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  const settled = await idle(chat, created.id);

  assert.equal(codex.seen[0].prompt, LEAF + 'User: hello');
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX);
  assert.equal(codex.seen[1].prompt, LEAF + 'User: second');
  assert.equal(codex.seen[1].prompt.split('User: second').length - 1, 1);
  assert.equal(codex.seen[1].prompt.includes('hello'), false);
  assert.equal(codex.seen[1].prompt.includes('answer for fresh'), false);

  const context = settled.context;
  // The settled turn's watermark is already the newest message, so the unseen delta a later turn
  // would send is empty: the delta-only resume itself is proven by the prompt above.
  assert.deepEqual({ source: context.source, provider: context.provider, basisMessages: context.basisMessages,
    messagesIncluded: context.messagesIncluded, messagesOmitted: context.messagesOmitted },
    { source: 'native-resume', provider: 'codex', basisMessages: 0, messagesIncluded: 0, messagesOmitted: 0 });
  assert.equal(context.characters, LEAF.length);
  assert.equal(context.messages, 4);
  await chat.close();
});

test('a provider switch starts a fresh bounded prompt and keeps the other provider link untouched', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const claude = adapter(answers('claude answer', NATIVE_CLAUDE));
  const chat = makeChat({ codex, claude });
  const created = (await newSession(chat)).body.session;
  const intent = 'the original intent:' + 'Z'.repeat(1200);

  await send(chat, created.id, { text: intent, provider: 'codex' });
  await idle(chat, created.id);
  await send(chat, created.id, { text: 'switch now', provider: 'claude' });
  const settled = await idle(chat, created.id);

  // Claude owns no handle, so it is handed the bounded history whole — original intent included —
  // and never the Codex thread.
  assert.equal(claude.seen[0].nativeSessionId, undefined);
  assert.equal(claude.seen[0].prompt.includes(intent), true);
  assert.equal(claude.seen[0].prompt.split('switch now').length - 1, 1);
  assert.equal(claude.seen[0].prompt.length <= PROMPT_LIMIT, true);
  assert.deepEqual({ codex: settled.session.nativeSessions.codex.id, claude: settled.session.nativeSessions.claude.id },
    { codex: NATIVE_CODEX, claude: NATIVE_CLAUDE });
  assert.deepEqual({ source: settled.context.source, provider: settled.context.provider, basisMessages: settled.context.basisMessages,
    messagesIncluded: settled.context.messagesIncluded, messagesOmitted: settled.context.messagesOmitted },
    { source: 'native-resume', provider: 'claude', basisMessages: 0, messagesIncluded: 0, messagesOmitted: 0 });
  await chat.close();
});

test('a read never predicts a duplicate of the answer the provider already gave', async () => {
  const codex = adapter(answers('answer', NATIVE_CODEX));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);

  // The watermark is already the newest message, so the unseen delta is empty: the next turn sends
  // only its own new message, and the read must never predict a duplicate of the old answer.
  assert.deepEqual({ source: settled.context.source, provider: settled.context.provider,
    basisMessages: settled.context.basisMessages, messagesIncluded: settled.context.messagesIncluded,
    messagesOmitted: settled.context.messagesOmitted, characters: settled.context.characters },
    { source: 'native-resume', provider: 'codex', basisMessages: 0, messagesIncluded: 0,
      messagesOmitted: 0, characters: LEAF.length });
  assert.equal(settled.session.messages.at(-1).content, 'answer');
  await chat.close();
});

test('a read publishes the context summary without changing the session or its native ids', async () => {
  const codex = adapter(answers('answer', NATIVE_CODEX));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;
  await send(chat, created.id, { text: 'hello', provider: 'codex' });
  const settled = await idle(chat, created.id);

  const before = readState(chat).sessions[0];
  const first = await detail(chat, created.id);
  const second = await detail(chat, created.id);
  const after = readState(chat).sessions[0];

  assert.deepEqual(first.body.context, second.body.context); // stable, no hidden counter
  assert.deepEqual([first.body.session.messages.length, first.body.session.nativeSessions.codex.id],
    [settled.session.messages.length, NATIVE_CODEX]);
  assert.deepEqual(after, before); // the read touched neither the store nor the handle
  assert.ok(first.body.context.characters <= PROMPT_LIMIT);
  await chat.close();
});

test('a delta too large to fit abandons the resume for a fresh checkpoint instead of skipping it', async () => {
  const BIG = 'Q'.repeat(16000);
  let codexCalls = 0;
  const codex = adapter(async options => {
    codexCalls += 1;
    // The fallback turn reports the id of the fresh checkpoint it really started.
    await options.onSession(codexCalls === 1 ? NATIVE_CODEX : NEW_CODEX);
    return { text: `codex answer ${codexCalls}`, model: options.model, kind: 'ok' };
  });
  const NEW_CODEX = '9c8b7a65-4321-4f0e-9d8c-7b6a5f4e3d2c';
  const claude = adapter(async options => {
    await options.onSession(NATIVE_CLAUDE);
    return { text: 'C' + BIG, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ codex, claude });
  const created = (await newSession(chat)).body.session;

  await send(chat, created.id, { text: 'the original intent', provider: 'codex' });
  await idle(chat, created.id);
  const filler = [];
  for (let index = 1; index <= 4; index += 1) {
    filler.push(`filler-${index}:` + BIG);
    await send(chat, created.id, { text: filler[index - 1], provider: 'claude' });
    await idle(chat, created.id);
  }
  const newest = 'codex resumes here';
  await send(chat, created.id, { text: newest, provider: 'codex' });
  const settled = await idle(chat, created.id);

  // The unseen Codex delta is far larger than the cap, so the turn is a fresh bounded checkpoint:
  // no native id was resumed, and the prompt still carries the current turn and the old intent.
  assert.equal(codex.seen[1].nativeSessionId, undefined);
  const prompt = codex.seen[1].prompt;
  assert.ok(prompt.length <= PROMPT_LIMIT);
  assert.equal(prompt.split(newest).length - 1, 1);
  assert.equal(prompt.includes('the original intent'), true);
  assert.match(prompt, /\[\d+ earlier messages omitted/);
  // The unsent filler is never claimed as seen: the old handle is replaced by the new checkpoint,
  // and the conversation itself is untouched.
  assert.equal(settled.session.nativeSessions.codex.id, NEW_CODEX);
  assert.equal(settled.session.messages.length, 12);
  for (const text of ['the original intent', ...filler, newest]) {
    assert.equal(settled.session.messages.some(message => message.content === text), true);
  }
  // The old link is gone from the durable store too, and no transcript was lost with it.
  await chat.close();
  const stored = readState(chat).sessions[0];
  assert.equal(JSON.stringify(stored).includes(NATIVE_CODEX), false);
  assert.equal(stored.messages.length, 12);
});

test('GET /native-sessions forwards the includeInternal flag as a boolean', async () => {
  const stateRoot = tempDir();
  const listed = [];
  const catalog = {
    async list(provider, query) {
      listed.push({ provider, query });
      return { provider, source: 'codex-app-server:thread/list', available: true, sessions: [], nextCursor: null };
    },
    async read() { throw new Error('not used'); },
  };
  const chat = makeChat({ nativeHistory: catalog, stateRoot });
  chat.interactiveRunners = {};

  assert.equal((await call(chat, { path: '/dashboard/api/chat/native-sessions?provider=codex&limit=5&cursor=abc' })).status, 200);
  assert.equal((await call(chat, { path: '/dashboard/api/chat/native-sessions?provider=codex&includeInternal=true' })).status, 200);
  assert.deepEqual(listed, [
    { provider: 'codex', query: { cursor: 'abc', includeInternal: false, limit: 5 } },
    { provider: 'codex', query: { cursor: null, includeInternal: true } },
  ]);
  await chat.close();
});
