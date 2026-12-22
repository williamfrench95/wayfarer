'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { createCockpitChat, SESSION_HISTORY_LIMITS: LIMITS } = require('../src/chat/cockpit-chat.cjs');
const BASE = '/dashboard/api/chat/sessions';
const row = (extra = {}) => ({ id: crypto.randomUUID(), title: 'history', updatedAt: 1,
  messages: [{ id: crypto.randomUUID(), role: 'user', content: 'preserve me' }], activeTurn: null, ...extra });
function call(chat, method = 'GET', route = BASE, body, headers = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, headers, socket: { remoteAddress: '127.0.0.1', localPort: 19083 } });
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  return chat.handle(req, res, new URL(route, 'http://127.0.0.1:19083'), {}).then(() => res);
}
async function idle(chat, id) {
  for (let n = 0; n < 1000; n++) {
    const res = await call(chat, 'GET', `${BASE}/${id}`);
    if (!res.body.session.activeTurn) return res.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw Error('mock turn did not settle');
}
function fixture(t, rows, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-capacity-'));
  const file = path.join(root, 'cockpit-chat.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: rows, projects: [] }));
  const chat = createCockpitChat({ stateRoot: root, worktree: root, authorize: () => true,
    interactiveRunners: {}, runners: { findCli: () => null, deepseek: async () => ({ text: 'text mock' }) }, ...options });
  t.after(() => chat.close());
  return { chat, file };
}
test('existing 50 = 17 roots + 33 workers, ten archives: new root, branch and Flash/AGY/manual children run', async t => {
  const roots = Array.from({ length: 17 }, (_, i) => row({ archived: i < 10 }));
  const rows = [...roots, ...Array.from({ length: 33 }, () => row({ relation: 'subagent', parentSessionId: roots[0].id }))];
  const observed = [];
  let chat;
  const codex = async props => {
    for (const tool of ['flash_inspect', 'agy_research']) {
      const result = await call(chat, 'POST', '/dashboard/api/chat/planning-tool',
        { tool, arguments: { prompt: 'mock task' } }, { authorization: `Bearer ${props.planningTools.token}` });
      observed.push(result);
    }
    return { text: 'parent mock' };
  };
  codex.available = () => true;
  const fx = fixture(t, rows, { interactiveRunners: { codex }, runners: {
    spawn: () => { throw Error('provider processes forbidden in capacity tests'); },
    findCli: kind => kind === 'codex' ? 'mock-codex' : null,
    flashInspect: async () => ({ text: 'flash evidence', status: 'completed' }),
    agy: async () => ({ text: 'agy evidence', status: 'completed' }),
    deepseek: async () => ({ text: 'manual child' }) } });
  chat = fx.chat;
  const created = await call(chat, 'POST', BASE, { mode: 'plan' });
  assert.equal(created.status, 200);
  const id = created.body.session.id;
  assert.equal((await call(chat, 'POST', `${BASE}/${id}/turns`, { text: 'mock work', provider: 'codex' })).status, 202);
  await idle(chat, id);
  assert.deepEqual(observed.map(x => [x.status, x.body.text]), [[200, 'flash evidence'], [200, 'agy evidence']]);
  const manual = await call(chat, 'POST', `${BASE}/${id}/children`, { text: 'mock child', provider: 'deepseek' });
  assert.equal(manual.status, 202); await idle(chat, manual.body.session.id);
  const branch = await call(chat, 'POST', `${BASE}/${roots[0].id}/branch`, { messageId: roots[0].messages[0].id });
  assert.equal(branch.status, 200);
  await chat.store.flush();
  const persisted = JSON.parse(fs.readFileSync(fx.file));
  assert.equal(persisted.sessions.length, 55);
  for (const original of rows) {
    const kept = persisted.sessions.find(x => x.id === original.id);
    assert.ok(kept);
    assert.deepEqual(kept.messages.map(x => [x.id, x.content]), original.messages.map(x => [x.id, x.content]));
    assert.equal(kept.archived, original.archived === true);
  }
});
test('worker history at hard limit cannot consume root slots; child refusals preserve every archive', async t => {
  const root = row();
  const rows = [root, ...Array.from({ length: LIMITS.children + 1 }, () => row({
    relation: 'subagent', parentSessionId: root.id, archived: true }))];
  const { chat, file } = fixture(t, rows);
  const res = await call(chat, 'POST', `${BASE}/${root.id}/children`, { text: 'mock child', provider: 'deepseek' });
  assert.equal(res.status, 409); assert.equal(res.body.error.code, 'session_limit');
  assert.match(res.body.error.message, /children.*5001\/5000.*preserved/i);
  assert.equal((await call(chat, 'POST', BASE, {})).status, 200);
  await chat.store.flush();
  const stored = JSON.parse(fs.readFileSync(file));
  assert.equal(stored.sessions.filter(x => x.archived).length, LIMITS.children + 1);
});
test('full root history blocks new root and branch but permits worker child', async t => {
  const rows = Array.from({ length: LIMITS.roots }, () => row());
  const { chat } = fixture(t, rows);
  assert.equal((await call(chat, 'POST', BASE, {})).body.error.code, 'session_limit');
  const branch = await call(chat, 'POST', `${BASE}/${rows[0].id}/branch`, { messageId: rows[0].messages[0].id });
  assert.equal(branch.body.error.code, 'session_limit');
  const child = await call(chat, 'POST', `${BASE}/${rows[0].id}/children`, { text: 'mock child', provider: 'deepseek' });
  assert.equal(child.status, 202); await idle(chat, child.body.session.id);
});
test('history hard limit refuses a turn before any model call or transcript loss', async t => {
  const original = row({ archived: true, messages: Array.from({ length: 10000 }, () => ({
    id: crypto.randomUUID(), role: 'user', content: 'keep' })) });
  let calls = 0;
  const { chat, file } = fixture(t, [original], { runners: { findCli: () => null,
    deepseek: async () => { calls++; return { text: 'should not run' }; } } });
  const denied = await call(chat, 'POST', `${BASE}/${original.id}/turns`, { text: 'more', provider: 'deepseek' });
  assert.equal(denied.body.error.code, 'history_limit'); assert.equal(calls, 0);
  await chat.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).sessions[0].messages.map(x => x.id), original.messages.map(x => x.id));
});

test('genuine child history limit reaches planning before any worker runs', async t => {
  const root = row({ mode: 'plan' });
  const rows = [root, ...Array.from({ length: LIMITS.children }, () => row({
    relation: 'subagent', parentSessionId: root.id, archived: true }))];
  let chat, refusal, workerCalls = 0;
  const codex = async props => {
    refusal = await call(chat, 'POST', '/dashboard/api/chat/planning-tool',
      { tool: 'flash_inspect', arguments: { prompt: 'mock task' } },
      { authorization: `Bearer ${props.planningTools.token}` });
    return { text: 'capacity reported' };
  };
  codex.available = () => true;
  ({ chat } = fixture(t, rows, { interactiveRunners: { codex }, runners: {
    findCli: kind => kind === 'codex' ? 'mock-codex' : null,
    spawn: () => { throw Error('provider processes forbidden'); },
    flashInspect: async () => { workerCalls++; return { text: 'must not run', status: 'completed' }; }
  } }));
  assert.equal((await call(chat, 'POST', `${BASE}/${root.id}/turns`, { text: 'mock task', provider: 'codex' })).status, 202);
  await idle(chat, root.id);
  assert.equal(refusal.status, 409); assert.equal(refusal.body.error.code, 'session_limit');
  assert.match(refusal.body.error.message, /children.*5000\/5000.*preserved/);
  assert.equal(workerCalls, 0);
});

test('direct DeepSeek is explicit text-only; Build, automatic Flash and tool-required sends fail before dispatch', async t => {
  let calls = 0, prompt;
  const { chat } = fixture(t, [], { runners: { findCli: () => null,
    deepseek: async props => { calls++; prompt = props.prompt; return { text: 'text answer' }; } } });
  assert.equal((await call(chat)).body.capabilities.deepseekMode, 'text-only');
  const id = (await call(chat, 'POST', BASE, { mode: 'build' })).body.session.id;
  for (const body of [
    { text: 'hello', provider: 'deepseek' },
    { text: 'hello', provider: 'deepseek', mode: 'build' },
    { text: 'hello', provider: 'deepseek', mode: 'plan', requiresTools: true },
    { text: 'ask Flash to inspect', provider: 'auto', mode: 'plan' }
  ]) {
    const refused = await call(chat, 'POST', `${BASE}/${id}/turns`, body);
    assert.equal(refused.body.error.code, 'capability_unsupported');
    assert.match(refused.body.error.message, /text-only/);
  }
  const child = await call(chat, 'POST', `${BASE}/${id}/children`,
    { text: 'inspect', provider: 'deepseek', requiresTools: true });
  assert.equal(child.body.error.code, 'capability_unsupported');
  assert.equal((await call(chat)).body.sessions.length, 1);
  assert.equal(calls, 0);
  assert.equal((await call(chat, 'POST', `${BASE}/${id}/turns`,
    { text: 'explain this text', provider: 'deepseek', mode: 'plan' })).status, 202);
  await idle(chat, id); assert.equal(calls, 1); assert.match(prompt, /explicit text-only chat/);
});
test('empty direct DeepSeek response is an error with a visible capability explanation', async t => {
  const { chat, file } = fixture(t, [], { runners: { findCli: () => null, deepseek: async () => ({ text: '' }) } });
  const id = (await call(chat, 'POST', BASE, {})).body.session.id;
  await call(chat, 'POST', `${BASE}/${id}/turns`, { text: 'hello', provider: 'deepseek' });
  const message = (await idle(chat, id)).messages.at(-1);
  assert.match(message.content, /returned no text.*no tool runtime/);
  await chat.store.flush();
  assert.equal(JSON.parse(fs.readFileSync(file)).sessions[0].messages.at(-1).synthetic, true);
  assert.equal(message.trajectory.at(-1).status, 'error');
});
