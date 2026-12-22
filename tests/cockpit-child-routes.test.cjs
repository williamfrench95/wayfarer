'use strict';
// Focused suite for the cockpit child-chat routes added by
// .dashboard-build/patch-child-routes.py:
//   GET  /dashboard/api/chat/sessions/:id/children
//   POST /dashboard/api/chat/sessions/:id/children
//
// The runtime under test is the real cockpit-chat.cjs, mounted exactly the way
// cockpit-chat.test.cjs mounts it, and every provider answer comes from the same kind of
// injected runner double. No CLI, no process and no network is touched: "real messages"
// means the answer a double returns lands in the child session through the runtime's own
// turn path, and the child's prompt really carries the cloned parent transcript.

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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-child-routes-'));

/** The cockpit-chat.test.cjs request harness, unchanged. */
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

const session = (chat, options = {}) => call(chat, { ...options, method: 'POST', path: BASE });
const turn = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
const children = (chat, id, options = {}) => call(chat, { path: `${BASE}/${id}/children`, ...options });
const startChild = (chat, id, body, options = {}) =>
  call(chat, { method: 'POST', path: `${BASE}/${id}/children`, body, ...options });

const CHILD_BODY = (overrides = {}) => ({ text: 'Summarise the parent', provider: 'deepseek', ...overrides });

async function waitIdle(chat, id) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const result = await call(chat, { path: `${BASE}/${id}` });
    if (result.body.session.activeTurn === null) return result.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('turn did not settle');
}

/**
 * The harness provider double: one injected function per provider, no process spawned. `responder`
 * is either a plain result or `(callNumber, props) => result | Promise<result>`.
 */
function providerDouble(responder) {
  const calls = [];
  const deepseek = props => {
    calls.push(props);
    return Promise.resolve(typeof responder === 'function' ? responder(calls.length, props) : responder);
  };
  return { calls, runners: { deepseek, findCli: () => null } };
}

/**
 * `interactiveRunners: {}` declares that no interactive adapter is deployed, exactly as a mount
 * without them does. A child chat plans a Plan-mode turn, and without that declaration a deployed
 * adapter (not the double) would own the child's first turn.
 */
function makeChat(runners, extra = {}) {
  const stateRoot = extra.stateRoot || tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: extra.worktree || stateRoot, authorize,
    interactiveRunners: {}, runners, ...extra.options });
  chat.stateRoot = stateRoot;
  return chat;
}

test('a child chat clones the parent transcript, answers a real turn and leaves the parent intact', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const wired = providerDouble((count) => (count === 1
    ? { text: 'Parent answer', status: 'succeeded' }
    : gate.then(() => ({ text: 'Child answer', status: 'succeeded' }))));
  const chat = makeChat(wired.runners);
  const parentId = (await session(chat)).body.session.id;
  assert.equal((await turn(chat, parentId, { text: 'Parent question', provider: 'deepseek' })).status, 202);
  const parent = await waitIdle(chat, parentId);
  assert.deepEqual(parent.messages.map(message => message.content), ['Parent question', 'Parent answer']);

  const accepted = await startChild(chat, parentId, CHILD_BODY());
  assert.equal(accepted.status, 202);
  const child = accepted.body.session;
  assert.match(child.id, UUID);
  assert.notEqual(child.id, parentId);
  assert.match(accepted.body.turnId, UUID);
  assert.equal(child.parentSessionId, parentId);
  assert.equal(child.relation, 'subagent');
  assert.equal(child.mode, 'plan');
  assert.equal(child.title, 'Summarise the parent');
  assert.deepEqual([child.archived, child.pinned], [false, false]);
  // The record carries the size of the context it was cloned from, not a running message count.
  assert.equal(child.contextMessageCount, 2);
  assert.deepEqual(child.messages.map(message => message.content),
    ['Parent question', 'Parent answer', 'Summarise the parent']);
  // The 202 names the child's own first turn, which is already running.
  assert.equal(child.activeTurn.id, accepted.body.turnId);
  assert.equal(child.activeTurn.status, 'running');

  // The child's turn really carried the cloned transcript and its own request into the provider.
  assert.equal(wired.calls.length, 2);
  const prompt = wired.calls[1].prompt;
  assert.ok(prompt.includes('Parent question') && prompt.includes('Parent answer'));
  assert.ok(prompt.includes('Summarise the parent'));
  assert.ok(prompt.startsWith('Do not spawn, delegate to, or invoke any other agent'));
  assert.equal(wired.calls[1].model, 'deepseek-flash');

  release();
  const settled = await waitIdle(chat, child.id);
  assert.deepEqual(settled.messages.map(message => message.content),
    ['Parent question', 'Parent answer', 'Summarise the parent', 'Child answer']);
  assert.equal(settled.messages.at(-1).provider, 'deepseek');
  assert.deepEqual([settled.relation, settled.parentSessionId, settled.contextMessageCount],
    ['subagent', parentId, 2]);

  // The parent keeps every message it had and exactly the legacy detail shape it had before.
  const after = (await call(chat, { path: `${BASE}/${parentId}` })).body.session;
  assert.deepEqual(after.messages.map(message => message.content), ['Parent question', 'Parent answer']);
  assert.deepEqual(Object.keys(after).sort(), ['activeTurn', 'id', 'messages', 'title']);
  assert.deepEqual((await call(chat, {})).body.sessions.map(entry => entry.id).sort(),
    [parentId, child.id].sort());

  // The list returns the linked child as a summary that carries the link too.
  const listed = await children(chat, parentId);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.children.length, 1);
  const summary = listed.body.children[0];
  assert.deepEqual([summary.id, summary.parentSessionId, summary.relation, summary.contextMessageCount],
    [child.id, parentId, 'subagent', 2]);
  assert.equal(summary.title, 'Summarise the parent');
  assert.equal(typeof summary.updatedAt, 'number');
  // The Workers UI labels a child from that child's own reply, so the summary names the provider
  // and model that really answered it; nothing is inherited from the cloned parent context.
  assert.deepEqual([summary.provider, summary.model], ['deepseek', 'deepseek-flash']);
  // A child is a leaf: it links no children of its own.
  assert.deepEqual((await children(chat, child.id)).body.children, []);
  await chat.close();
});

test('the child routes keep the existing read-token and same-origin write contract', async () => {
  const chat = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners);
  const parentId = (await session(chat)).body.session.id;

  assert.equal((await children(chat, parentId, { token: null })).status, 403);
  assert.equal((await startChild(chat, parentId, CHILD_BODY(), { origin: null })).status, 403);
  assert.equal((await startChild(chat, parentId, CHILD_BODY(), { origin: 'http://evil.test' })).status, 403);
  // The refused writes created nothing.
  assert.deepEqual((await children(chat, parentId)).body.children, []);
  await chat.close();
});

test('the planner refusals reach the browser as cockpit errors, and create nothing', async () => {
  const chat = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners);
  const parentId = (await session(chat)).body.session.id;
  const refusal = async body => {
    const result = await startChild(chat, parentId, body);
    return [result.status, result.body.error.code];
  };

  assert.deepEqual(await refusal({ text: '   ', provider: 'deepseek' }), [400, 'text_required']);
  assert.deepEqual(await refusal({}), [400, 'text_required']);
  assert.deepEqual(await refusal({ text: 'hello', provider: 'gpt-6-astra' }), [400, 'provider_unsupported']);
  assert.deepEqual(await refusal({ text: 'hello', provider: 'deepseek', model: '../etc/passwd' }), [400, 'model_invalid']);
  assert.deepEqual(await refusal({ text: 'hello', provider: 'deepseek', effort: 'turbo' }), [400, 'effort_unknown']);
  assert.equal((await call(chat, {})).body.sessions.length, 1);
  assert.deepEqual((await children(chat, parentId)).body.children, []);
  await chat.close();
});

test('a busy parent is refused without creating a child', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const chat = makeChat(providerDouble(() => gate.then(() => ({ text: 'answer', status: 'succeeded' }))).runners);
  const parentId = (await session(chat)).body.session.id;
  assert.equal((await turn(chat, parentId, { text: 'Hold the parent', provider: 'deepseek' })).status, 202);

  const refused = await startChild(chat, parentId, CHILD_BODY());
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'chat_busy']);
  assert.deepEqual((await children(chat, parentId)).body.children, []);
  assert.equal((await call(chat, {})).body.sessions.length, 1);

  release();
  await waitIdle(chat, parentId);
  await chat.close();
});

test('a chat handed off for external use refuses a child until it is reclaimed', async () => {
  const stateRoot = tempDir();
  const first = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners, { stateRoot });
  const parentId = (await session(first)).body.session.id;
  await first.close();

  // The handoff is durable state the cockpit restores, so the store is marked the way it persists.
  const file = path.join(stateRoot, 'cockpit-chat.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.sessions[0].nativeControl = 'external';
  fs.writeFileSync(file, JSON.stringify(stored));

  const second = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners, { stateRoot });
  const restored = (await call(second, { path: `${BASE}/${parentId}` })).body.session;
  assert.equal(restored.nativeControl, 'external');
  const refused = await startChild(second, parentId, CHILD_BODY());
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'native_external']);
  assert.deepEqual((await children(second, parentId)).body.children, []);
  assert.equal((await call(second, {})).body.sessions.length, 1);
  await second.close();
});

test('a subagent chat cannot start a child of its own', async () => {
  const chat = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners);
  const parentId = (await session(chat)).body.session.id;
  const childId = (await startChild(chat, parentId, CHILD_BODY())).body.session.id;
  await waitIdle(chat, childId);

  const refused = await startChild(chat, childId, CHILD_BODY({ text: 'Nested' }));
  assert.deepEqual([refused.status, refused.body.error.code], [400, 'child_chat_nested']);
  assert.deepEqual((await children(chat, childId)).body.children, []);
  // The child itself is still an ordinary chat the user can keep talking to.
  assert.equal((await turn(chat, childId, { text: 'Follow up', provider: 'deepseek' })).status, 202);
  await waitIdle(chat, childId);
  await chat.close();
});

test('a child whose turn cannot start is removed again without touching any other session', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const chat = makeChat(providerDouble(() => gate.then(() => ({ text: 'answer', status: 'succeeded' }))).runners);
  const parentId = (await session(chat)).body.session.id;
  const first = (await session(chat)).body.session.id;
  const second = (await session(chat)).body.session.id;
  assert.equal((await turn(chat, first, { text: 'one', provider: 'deepseek' })).status, 202);
  assert.equal((await turn(chat, second, { text: 'two', provider: 'deepseek' })).status, 202);
  const idsBefore = (await call(chat, {})).body.sessions.map(entry => entry.id).sort();

  // Two running turns already hold the runtime's whole concurrency budget, so the child's own
  // turn cannot start: the route must give the child back rather than leave a chat that never ran.
  const refused = await startChild(chat, parentId, CHILD_BODY());
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'chat_busy']);

  // Only the new record is gone: every other session, and both running turns, are untouched.
  assert.deepEqual((await call(chat, {})).body.sessions.map(entry => entry.id).sort(), idsBefore);
  assert.deepEqual((await children(chat, parentId)).body.children, []);
  assert.equal((await call(chat, { path: `${BASE}/${first}` })).body.session.activeTurn.status, 'running');
  assert.equal((await call(chat, { path: `${BASE}/${second}` })).body.session.activeTurn.status, 'running');

  release();
  await waitIdle(chat, first);
  await waitIdle(chat, second);
  await chat.close();
});

test('fifty roots leave room for a worker child without eviction', async () => {
  const chat = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners);
  const parentId = (await session(chat)).body.session.id;
  for (let index = 1; index < 50; index += 1) await session(chat);
  const accepted = await startChild(chat, parentId, CHILD_BODY());
  assert.equal(accepted.status, 202);
  await waitIdle(chat, accepted.body.session.id);
  assert.equal((await call(chat, {})).body.sessions.length, 51);
  await chat.close();
});

test('the child link, its context size and its messages survive a restart', async () => {
  const stateRoot = tempDir();
  const first = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners, { stateRoot });
  const parentId = (await session(first)).body.session.id;
  await turn(first, parentId, { text: 'Parent question', provider: 'deepseek' });
  await waitIdle(first, parentId);
  const accepted = await startChild(first, parentId, CHILD_BODY());
  const childId = accepted.body.session.id;
  await waitIdle(first, childId);
  await first.close();

  const stored = JSON.parse(fs.readFileSync(path.join(stateRoot, 'cockpit-chat.json'), 'utf8'));
  const record = stored.sessions.find(entry => entry.id === childId);
  assert.deepEqual([record.relation, record.parentSessionId, record.contextMessageCount],
    ['subagent', parentId, 2]);

  const second = makeChat(providerDouble({ text: 'answer', status: 'succeeded' }).runners, { stateRoot });
  const restored = (await call(second, { path: `${BASE}/${childId}` })).body.session;
  assert.deepEqual([restored.relation, restored.parentSessionId, restored.contextMessageCount],
    ['subagent', parentId, 2]);
  assert.equal(restored.mode, 'plan');
  assert.deepEqual(restored.messages.map(message => message.content),
    ['Parent question', 'answer', 'Summarise the parent', 'answer']);

  const listed = (await children(second, parentId)).body.children;
  assert.deepEqual([listed.length, listed[0].id, listed[0].relation, listed[0].contextMessageCount],
    [1, childId, 'subagent', 2]);
  // The parent is still its own session with its own history.
  const parent = (await call(second, { path: `${BASE}/${parentId}` })).body.session;
  assert.deepEqual(parent.messages.map(message => message.content), ['Parent question', 'answer']);
  await second.close();
});

test('existing child history and context are preserved beyond the old transcript cap', async () => {
  const stateRoot = tempDir();
  const childId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const parentId = 'aaaaaaaa-0000-4000-8000-000000000002';
  const legacyId = 'aaaaaaaa-0000-4000-8000-000000000003';
  const message = index => ({ id: `bbbbbbbb-0000-4000-8000-${String(index).padStart(12, '0')}`,
    role: index % 2 ? 'assistant' : 'user', content: `message ${index}`, createdAt: 1000 + index,
    provider: null, model: null, trajectory: [] });
  const messages = count => Array.from({ length: count }, (unused, index) => message(index));
  // The response window stays at 200; durable history and inherited context are preserved.
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({ version: 1, projects: [], sessions: [
    { id: childId, title: 'Summarise', updatedAt: 1000, messages: messages(205), activeTurn: null,
      mode: 'plan', parentSessionId: parentId, relation: 'subagent', contextMessageCount: 40 },
    { id: legacyId, title: 'Legacy', updatedAt: 999, messages: messages(2), activeTurn: null }] }));

  const chat = makeChat(providerDouble({ text: 'child answer', status: 'succeeded' }).runners, { stateRoot });
  const loaded = (await call(chat, { path: `${BASE}/${childId}` })).body.session;
  assert.deepEqual([loaded.messages.length, loaded.contextMessageCount], [200, 40]);

  // Continuing preserves the inherited context instead of evicting it.
  assert.equal((await turn(chat, childId, { text: 'Continue', provider: 'deepseek' })).status, 202);
  const settled = await waitIdle(chat, childId);
  assert.deepEqual([settled.messages.length, settled.contextMessageCount], [200, 40]);

  await chat.store.flush();
  const durable = JSON.parse(fs.readFileSync(path.join(stateRoot, 'cockpit-chat.json'), 'utf8'));
  assert.equal(durable.sessions.find(x => x.id === childId).messages.length, 207);
  // A legacy session carries no count at all and keeps exactly the shape it had before the slice.
  const legacy = (await call(chat, { path: `${BASE}/${legacyId}` })).body.session;
  assert.deepEqual(Object.keys(legacy).sort(), ['activeTurn', 'id', 'messages', 'title']);
  assert.deepEqual(legacy.messages.map(entry => entry.content), ['message 0', 'message 1']);
  await chat.close();
});
