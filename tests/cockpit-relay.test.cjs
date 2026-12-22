'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { randomUUID: uuid } = require('node:crypto');
const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
const relayModule = require('../src/chat/cockpit-relay.cjs');
const shim = require('../src/workers/cockpit-plan-mcp.cjs');
const BASE = '/dashboard/api/chat/sessions', PLAN = '/dashboard/api/chat/planning-tool';
const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const result = text => ({ status: 'completed', text, model: 'gpt-6-astra' });
async function until(fn) { for (let i = 0; i < 2000; i++) { const v = await fn(); if (v) return v; await new Promise(resolve => setTimeout(resolve, 1)); } throw Error('condition did not settle'); }
function call(chat, url = BASE, method = 'GET', body, headers = { 'x-dashboard-token': 'test', origin: 'http://localhost' }) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, headers, socket: { localPort: 32123, remoteAddress: '127.0.0.1' } });
  const res = { status: 0, writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(raw); } };
  return chat.handle(req, res, new URL(url, 'http://localhost'), {}).then(() => res);
}
function setup(t, { root, codex, claude, runners = {}, ...options } = {}) {
  root ||= fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-relay-'));
  const chat = createCockpitChat({ stateRoot: root, worktree: root,
    authorize: (req, level) => req.headers['x-dashboard-token'] === 'test' && (level === 'read' || req.headers.origin === 'http://localhost'),
    runners: { findCli: p => ['codex', 'claude'].includes(p) ? `${p}.exe` : null, ...runners },
    interactiveRunners: { codex: codex || (async () => result('answer')), claude: claude || (async () => result('claude answer')) }, ...options });
  t.after(() => chat.close());
  return { chat, root };
}
async function session(chat, mode = 'plan') { const r = await call(chat, BASE, 'POST', { mode }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.session.id; }
const detail = async (chat, id) => (await call(chat, `${BASE}/${id}`)).body.session;
const send = (chat, source, target, text = 'hello', requestId = uuid(), extra = {}) => call(chat, `${BASE}/${source}/relay`, 'POST', { sessionId: target, text, requestId, ...extra });
const inbox = async (chat, id) => (await call(chat, `${BASE}/${id}/inbox`)).body.messages;
const tool = (chat, cap, name, args) => call(chat, PLAN, 'POST', { tool: name, arguments: args }, { authorization: `Bearer ${cap.token}` });

// Actual backend routes, canonical messages and recipient-owned adapter settings.
test('API queues after active turn, preserves recipient settings/provenance and never inherits Build', async t => {
  const held = gate(), entered = gate(), received = [];
  const { chat } = setup(t, { claude: async p => { received.push(p); if (received.length === 1) { entered.resolve(); await held.promise; } return result('recipient answer'); } });
  t.after(() => held.resolve());
  const source = await session(chat, 'build'), target = await session(chat, 'plan');
  await call(chat, `${BASE}/${source}/turns`, 'POST', { text: 'PRIVATE SENDER HISTORY', provider: 'codex' });
  await until(async () => !(await detail(chat, source)).activeTurn);
  await call(chat, `${BASE}/${target}/turns`, 'POST', { text: 'original', provider: 'claude', effort: 'high' });
  await entered.promise;
  const accepted = await send(chat, source, target, 'explicit shared text');
  assert.equal(accepted.status, 202); assert.equal(accepted.body.receipt.status, 'queued');
  assert.equal(received.length, 1);
  assert.equal((await detail(chat, target)).messages.filter(m => m.relay).length, 0);
  held.resolve();
  await until(async () => (await inbox(chat, source))[0]?.status === 'delivered');
  await until(async () => !(await detail(chat, target)).activeTurn);
  assert.equal(received.length, 2); assert.equal(received[1].mode, 'plan'); assert.equal(received[1].effort, 'high');
  assert.ok(!received[1].prompt.includes('PRIVATE SENDER HISTORY'));
  assert.ok(received[1].prompt.includes(source)); assert.ok(received[1].prompt.includes('explicit shared text'));
  const message = (await detail(chat, target)).messages.find(m => m.relay);
  assert.equal(message.relay.sourceSessionId, source); assert.equal(message.content, accepted.body.receipt.text);
  assert.deepEqual(await inbox(chat, target), await inbox(chat, source));
  assert.ok((await inbox(chat, source))[0].turnId);
});

test('concurrent duplicates, lost HTTP ack and restart replay one receipt and one turn', async t => {
  let calls = 0;
  const first = setup(t, { codex: async () => { calls++; return result('done'); } });
  const a = await session(first.chat), b = await session(first.chat), requestId = uuid();
  const responses = await Promise.all(Array.from({ length: 8 }, () => send(first.chat, a, b, 'once', requestId)));
  assert.ok(responses.every(r => r.status === 202));
  assert.equal(new Set(responses.map(r => r.body.receipt.id)).size, 1);
  await until(async () => (await inbox(first.chat, a))[0]?.status === 'delivered');
  await until(async () => !(await detail(first.chat, b)).activeTurn);
  assert.equal(calls, 1);
  assert.equal((await send(first.chat, a, b, 'different', requestId)).status, 409);
  const c = await session(first.chat);
  assert.equal((await send(first.chat, a, c, 'once', requestId)).status, 409);
  await first.chat.close();
  const restarted = setup(t, { root: first.root, codex: async () => { calls++; return result('wrong'); } });
  assert.equal((await send(restarted.chat, a, b, 'once', requestId)).body.receipt.id, responses[0].body.receipt.id);
  await tick(); assert.equal(calls, 1);
});

test('auth, strict input, exact existing IDs, self/archive/child/external/reviewer refusal', async t => {
  const { chat, root } = setup(t);
  const a = await session(chat), b = await session(chat);
  assert.equal((await call(chat, `${BASE}/${a}/inbox`, 'GET', undefined, {})).status, 403);
  assert.equal((await call(chat, `${BASE}/${a}/relay`, 'POST', { sessionId: b, text: 'x', requestId: uuid() }, { 'x-dashboard-token': 'test' })).status, 403);
  for (const extra of [{ sourceSessionId: b }, { hop: 0 }, { provider: 'codex' }, { allowEdits: true }, { mode: 'build' }])
    assert.equal((await send(chat, a, b, 'x', uuid(), extra)).status, 400);
  assert.equal((await send(chat, a, a)).status, 409);
  assert.equal((await send(chat, a, uuid())).status, 403);
  assert.equal((await send(chat, a, b, 'x'.repeat(4001))).status, 400);
  await chat.close();
  const file = path.join(root, 'cockpit-chat.json');
  for (const flags of [{ archived: true }, { parentSessionId: a, relation: 'subagent' }, { nativeControl: 'external' }, { relayReviewer: true }]) {
    const state = JSON.parse(fs.readFileSync(file));
    Object.assign(state.sessions.find(s => s.id === b), { archived: false, parentSessionId: null, relation: null, nativeControl: 'dashboard', relayReviewer: false }, flags);
    fs.writeFileSync(file, JSON.stringify(state));
    const next = setup(t, { root }).chat;
    assert.equal((await send(next, a, b)).status, 403);
    assert.equal((await send(next, b, a)).status, 403);
    await next.close();
  }
});

test('actual root MCP routes validate independently, expose bounded private-safe reads, revoke on settle', async t => {
  const hold = gate(), entered = gate(); let cap;
  const { chat } = setup(t, { codex: async p => { cap = p.planningTools; entered.resolve(); await hold.promise; return result('done'); } });
  t.after(() => hold.resolve());
  const a = await session(chat), b = await session(chat);
  await call(chat, `${BASE}/${a}/turns`, 'POST', { text: 'own prompt', provider: 'codex' }); await entered.promise;
  const listing = await tool(chat, cap, 'chat_list', { limit: 1 }); assert.equal(listing.status, 200);
  const listed = JSON.parse(listing.body.text).sessions; assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['id', 'project', 'projectId', 'status', 'title']);
  for (const args of [{}, { sessionId: b, text: 'x', requestId: uuid(), sourceSessionId: b }, { sessionId: b, text: 'x', requestId: 'bad' }])
    assert.equal((await tool(chat, cap, 'chat_send', args)).status, 400);
  const sent = await tool(chat, cap, 'chat_send', { sessionId: b, text: 'Bearer secret-token-123', requestId: uuid() });
  assert.equal(sent.status, 200); assert.ok(!sent.body.text.includes('secret-token-123'));
  const read = await tool(chat, cap, 'chat_read', { sessionId: a, limit: 20 }); assert.equal(read.status, 200);
  const data = JSON.parse(read.body.text); assert.equal(data.inbox.length, 1);
  assert.ok(!read.body.text.includes(cap.token)); assert.ok(!read.body.text.includes('nativeSessions'));
  hold.resolve(); await until(async () => !(await detail(chat, a)).activeTurn);
  assert.equal((await tool(chat, cap, 'chat_list', {})).status, 403);
});

test('reviewer MCP capability cannot list/read/send even with forged Plan arguments', async t => {
  const hold = gate(), entered = gate(); let cap;
  const { chat } = setup(t, { claude: async p => { cap = p.planningTools; entered.resolve(); await hold.promise; return result('review'); } });
  t.after(() => hold.resolve());
  const a = await session(chat), b = await session(chat);
  const started = await call(chat, `${BASE}/${a}/turns`, 'POST', { text: 'spawn Opus review this', provider: 'auto' });
  assert.equal(started.status, 202); await entered.promise; assert.equal(cap.mode, 'review');
  for (const name of relayModule.NAMES) assert.equal((await tool(chat, cap, name, { sessionId: b, text: 'x', requestId: uuid() })).status, 400);
  assert.equal((await send(chat, a, b)).status, 403);
  hold.resolve();
});

test('two-hop autonomous chain stops, with no automatic response forwarding', async t => {
  const seen = []; let a, b, c, d, chat;
  ({ chat } = setup(t, { codex: async p => {
    let target = p.prompt.includes('hop 2/2') ? d : p.prompt.includes('hop 1/2') ? c : b;
    const sent = await tool(chat, p.planningTools, 'chat_send', { sessionId: target, text: 'relay work', requestId: uuid() });
    seen.push(sent); return result('answer stays here');
  } }));
  [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, () => session(chat)));
  await call(chat, `${BASE}/${a}/turns`, 'POST', { text: 'start', provider: 'codex' });
  await until(() => seen.length === 3).catch(async error => { throw new Error(error.message + JSON.stringify({ seen: seen.map(r => ({ status: r.status, body: r.body })), inbox: await inbox(chat, a), b: await detail(chat, b), c: await detail(chat, c) })); });
  assert.deepEqual(seen.map(r => r.status), [200, 200, 409]);
  assert.equal(seen[2].body.error.code, 'relay_hop_limit');
  assert.equal((await detail(chat, d)).messages.length, 0);
  assert.equal((await inbox(chat, a)).length, 1);
});

// Pure journal crash/fault tests use precisely the same createRelay engine as the actual routes.
function journal(options = {}) {
  const a = { id: uuid(), mode: 'plan', messages: [] }, b = { id: uuid(), mode: 'plan', messages: [] };
  const state = options.state || { sessions: [a, b], projects: [] }, receipts = new Map();
  let starts = 0, stored;
  const engine = relayModule.createRelay({ state, persist: async () => { stored = JSON.parse(JSON.stringify(state)); },
    closed: () => false, busy: s => !!s.activeTurn, receiptFor: (s, id) => receipts.get(id),
    start: async (s, r) => { starts++; const receipt = { turnId: uuid() }; receipts.set(r.id, receipt); return receipt; }, ...options });
  return { a: state.sessions[0], b: state.sessions[1], state, engine, receipts, get starts() { return starts; }, get stored() { return stored; } };
}
test('durable queued restart delivers; unknown without receipt never replays; known receipt reconciles', async () => {
  const first = journal(); first.b.activeTurn = { id: uuid() };
  await first.engine.send(first.a.id, { sessionId: first.b.id, text: 'queued', requestId: uuid() }); await first.engine.flush();
  const state = first.stored; state.sessions[1].activeTurn = null;
  const next = journal({ state }); await next.engine.kick(32123); assert.equal(next.starts, 1); assert.equal(state.relay[0].status, 'delivered');
  state.relay[0].status = 'delivery_unknown'; delete state.relay[0].turnId;
  const unknown = journal({ state: JSON.parse(JSON.stringify(state)) });
  await unknown.engine.kick(32123); await unknown.engine.kick(32123);
  assert.equal(unknown.starts, 0); assert.equal(unknown.state.relay[0].status, 'delivery_unknown');
  unknown.receipts.set(state.relay[0].id, { turnId: 'durable-turn' });
  await unknown.engine.kick(32123); assert.equal(unknown.starts, 0); assert.equal(unknown.state.relay[0].turnId, 'durable-turn');
});

test('lost startTurn acknowledgement uses its durable receipt; absent receipt fails closed', async () => {
  const receipt = { turnId: uuid() }; let starts = 0, accepted = false;
  const j = journal({ start: async () => { starts++; accepted = true; throw Error('lost ack'); }, receiptFor: () => accepted ? receipt : null });
  const request = { sessionId: j.b.id, text: 'one', requestId: uuid() };
  await j.engine.send(j.a.id, request); await j.engine.kick(32123); await j.engine.flush();
  assert.equal(j.state.relay[0].turnId, receipt.turnId); assert.equal(j.state.relay[0].status, 'delivered');
  await j.engine.send(j.a.id, request); assert.equal(starts, 1);
  const unknown = journal({ start: async () => { throw Error('unknown'); } });
  await unknown.engine.send(unknown.a.id, { sessionId: unknown.b.id, text: 'one', requestId: uuid() });
  await unknown.engine.kick(32123); await unknown.engine.flush();
  assert.equal(unknown.state.relay[0].status, 'delivery_unknown');
});

test('bounded full queue refuses new sends but replays existing receipt; failed admission starts nothing', async () => {
  const j = journal(); j.b.activeTurn = { id: uuid() };
  const first = { sessionId: j.b.id, text: 'first', requestId: uuid() };
  await j.engine.send(j.a.id, first);
  for (let i = 1; i < relayModule.QUEUE_LIMIT; i++) await j.engine.send(j.a.id, { ...first, requestId: uuid() });
  assert.equal(j.state.relay.length, relayModule.QUEUE_LIMIT);
  await assert.rejects(j.engine.send(j.a.id, { ...first, requestId: uuid() }), { code: 'relay_full' });
  assert.ok((await j.engine.send(j.a.id, first)).receipt.id);
  assert.equal(j.starts, 0);
  const broken = journal({ persist: async () => { throw Error('disk fault'); } });
  await assert.rejects(broken.engine.send(broken.a.id, { ...first, sessionId: broken.b.id }));
  assert.equal(broken.state.relay.length, 0); assert.equal(broken.starts, 0);
});

test('shim independently enforces exact schemas and excludes reviewers; adapter tool lists agree', () => {
  for (const mode of ['plan', 'build']) {
    const defs = shim.toolDefinitions(undefined, mode);
    for (const name of relayModule.NAMES) assert.deepEqual(defs.find(t => t.name === name).inputSchema, relayModule.schemas[name]);
    const args = { sessionId: uuid(), text: 'x', requestId: uuid() };
    assert.deepEqual(shim.validateToolArguments('chat_send', args, undefined, mode), args);
    for (const invalid of [{ ...args, hop: 0 }, { ...args, sourceSessionId: uuid() }, { ...args, text: '' }, { ...args, requestId: 'bad' }])
      assert.throws(() => shim.validateToolArguments('chat_send', invalid, undefined, mode));
    assert.throws(() => shim.validateToolArguments('chat_read', { sessionId: uuid(), limit: 21 }, undefined, mode));
    assert.throws(() => shim.validateToolArguments('chat_list', { limit: 51 }, undefined, mode));
  }
  for (const name of relayModule.NAMES) {
    assert.ok(!shim.toolDefinitions(undefined, 'review').some(t => t.name === name));
    assert.throws(() => shim.validateToolArguments(name, {}, undefined, 'review'));
  }
  const codex = require('../src/workers/cockpit-codex-interactive.cjs');
  for (const name of relayModule.NAMES) {
    assert.ok(codex.PLANNING_MCP_ENABLED_TOOLS.includes(name));
    assert.ok(codex.PLANNING_MCP_BUILD_ENABLED_TOOLS.includes(name));
  }
});

test('real backend restarts deliver queued entries and reconcile accepted unknowns without replay', async t => {
  const held = gate(), entered = gate(); let calls = 0;
  const first = setup(t, { codex: async () => { calls++; entered.resolve(); await held.promise; return result('settled'); } });
  t.after(() => held.resolve());
  const a = await session(first.chat), b = await session(first.chat);
  await call(first.chat, `${BASE}/${b}/turns`, 'POST', { text: 'busy', provider: 'codex' }); await entered.promise;
  const queued = await send(first.chat, a, b, 'survive restart'); assert.equal(queued.body.receipt.status, 'queued');
  await first.chat.close(); held.resolve();
  const next = setup(t, { root: first.root, codex: async () => { calls++; return result('delivered after restart'); } });
  await until(async () => (await inbox(next.chat, a))[0]?.status === 'delivered');
  await until(async () => !(await detail(next.chat, b)).activeTurn);
  assert.equal(calls, 2); await next.chat.close();
  const file = path.join(first.root, 'cockpit-chat.json'), state = JSON.parse(fs.readFileSync(file));
  const record = state.relay[0]; record.status = 'delivery_unknown'; delete record.turnId;
  state.relay.push({ ...record, id: uuid(), requestId: uuid() });
  fs.writeFileSync(file, JSON.stringify(state));
  const recovered = setup(t, { root: first.root, codex: async () => { calls++; return result('must not replay'); } });
  await until(async () => (await inbox(recovered.chat, a)).some(r => r.id === record.id && r.status === 'delivered'));
  const receipts = await inbox(recovered.chat, a);
  assert.equal(receipts.find(r => r.id !== record.id).status, 'delivery_unknown');
  assert.equal(calls, 2);
});

test('MCP JSON-RPC shim reaches actual backend through injected HTTP transport', async t => {
  const held = gate(), entered = gate(); let cap, calls = 0;
  const { chat } = setup(t, { codex: async p => { if (!cap) { cap = p.planningTools; entered.resolve(); await held.promise; } return result('done'); } });
  t.after(() => held.resolve());
  const a = await session(chat), b = await session(chat);
  await call(chat, `${BASE}/${a}/turns`, 'POST', { text: 'coordinate', provider: 'codex' }); await entered.promise;
  const httpModule = { request(url, options, callback) {
    const req = new (require('node:events').EventEmitter)();
    req.destroy = error => { if (error) req.emit('error', error); req.emit('close'); };
    req.end = async raw => {
      calls++;
      const response = await call(chat, url.pathname, 'POST', JSON.parse(raw), { authorization: options.headers.Authorization });
      const stream = Readable.from([Buffer.from(JSON.stringify(response.body))]);
      stream.statusCode = response.status; stream.headers = {}; callback(stream); stream.once('end', () => req.emit('close'));
    };
    return req;
  } };
  const mcp = shim.createPlanMcpServer({ httpModule, env: { WAYFARER_PLAN_URL: cap.url, WAYFARER_PLAN_TOKEN: cap.token, WAYFARER_PLAN_MODE: 'plan' } });
  t.after(() => mcp.close());
  const rpc = (name, args) => mcp.handleMessage({ jsonrpc: '2.0', id: uuid(), method: 'tools/call', params: { name, arguments: args } });
  const args = { sessionId: b, text: 'transport message', requestId: uuid() };
  assert.ok((await rpc('chat_send', { ...args, sourceSessionId: b })).error); assert.equal(calls, 0);
  const response = await rpc('chat_send', args);
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.receipt.sourceSessionId, a); assert.equal(payload.receipt.targetSessionId, b);
  assert.equal(calls, 1);
  const read = await rpc('chat_read', { sessionId: a });
  assert.equal(JSON.parse(read.result.content[0].text).inbox[0].id, payload.receipt.id);
  held.resolve();
});

test('large Unicode reads remain within the MCP byte ceiling', () => {
  const j = journal();
  j.b.messages = Array.from({ length: 20 }, () => ({ id: uuid(), role: 'assistant', content: '字'.repeat(4000), createdAt: 1 }));
  const read = j.engine.read({ sessionId: j.b.id, limit: 20 });
  assert.ok(Buffer.byteLength(JSON.stringify({ text: JSON.stringify(read) })) < shim.RESPONSE_LIMIT);
  assert.equal(read.truncated, true);
});

test('user-created branches are main chats for listing, reading, API sends and live MCP sends', async t => {
  const held = gate(), entered = gate(); let cap;
  const { chat } = setup(t, { codex: async p => {
    if (p.prompt.includes('hold branch turn')) { cap = p.planningTools; entered.resolve(); await held.promise; }
    return result('answer');
  } });
  t.after(() => held.resolve());
  const parent = await session(chat), peer = await session(chat);
  await call(chat, `${BASE}/${parent}/turns`, 'POST', { text: 'seed', provider: 'codex' });
  await until(async () => !(await detail(chat, parent)).activeTurn);
  const messageId = (await detail(chat, parent)).messages[0].id;
  const fork = await call(chat, `${BASE}/${parent}/branch`, 'POST', { messageId });
  assert.equal(fork.status, 200); const branch = fork.body.session.id;
  assert.equal(fork.body.session.parentSessionId, parent);
  const incoming = await send(chat, peer, branch, 'branch receives'); assert.equal(incoming.status, 202);
  await until(async () => (await inbox(chat, branch))[0]?.status === 'delivered');
  await until(async () => !(await detail(chat, branch)).activeTurn);
  const outgoing = await send(chat, branch, peer, 'branch sends'); assert.equal(outgoing.status, 202);
  await until(async () => (await inbox(chat, peer))[0]?.status === 'delivered');
  await call(chat, `${BASE}/${branch}/turns`, 'POST', { text: 'hold branch turn', provider: 'codex' });
  await entered.promise; assert.ok(cap, 'branch receives the root planning seam');
  const listing = await tool(chat, cap, 'chat_list', {});
  assert.ok(JSON.parse(listing.body.text).sessions.some(s => s.id === branch));
  assert.equal((await tool(chat, cap, 'chat_read', { sessionId: branch })).status, 200);
  assert.equal((await tool(chat, cap, 'chat_send', { sessionId: peer, text: 'MCP from branch', requestId: uuid() })).status, 200);
  held.resolve();
});

test('REST inbox keeps newest whole receipts and bounds actual UTF-8 JSON including escaping', async t => {
  for (const text of ['字'.repeat(4000), '\u0001'.repeat(4000)]) {
    const j = journal(); j.b.activeTurn = { id: uuid() };
    for (let n = 0; n < 20; n++) await j.engine.send(j.a.id, { sessionId: j.b.id, text, requestId: uuid() });
    await j.engine.flush();
    const state = JSON.parse(JSON.stringify(j.state));
    for (const r of state.relay) r.status = 'delivery_unknown';
    state.sessions[1].activeTurn = null;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-inbox-bounds-'));
    fs.writeFileSync(path.join(root, 'cockpit-chat.json'), JSON.stringify(state));
    const { chat } = setup(t, { root, codex: async () => { assert.fail('unknown entries cannot run'); } });
    const response = await call(chat, `${BASE}/${j.a.id}/inbox`);
    assert.equal(response.status, 200); assert.equal(response.body.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(response.body), 'utf8') <= relayModule.INBOX_BYTE_LIMIT);
    assert.ok(response.body.messages.length > 0 && response.body.messages.length < 20);
    assert.deepEqual(response.body.messages.map(r => r.id), state.relay.slice(-response.body.messages.length).reverse().map(r => r.id));
    for (const receipt of response.body.messages) assert.equal(receipt.text, state.relay.find(r => r.id === receipt.id).text);
    await chat.close();
  }
});

test('malformed persisted journal cannot crash routes or forget identity protection across restart', async t => {
  const seed = journal(); seed.b.activeTurn = { id: uuid() };
  const request = { sessionId: seed.b.id, text: 'keep receipt', requestId: uuid() };
  await seed.engine.send(seed.a.id, request); await seed.engine.flush();
  const valid = seed.state.relay[0];
  const broken = [null, false, 3, 'bad', [], {}, { ...valid, id: 'bad' }, { ...valid, status: 'made-up' },
    { ...valid, text: 'x'.repeat(5000) }, { ...valid, hop: 0 }, { ...valid, digest: {} },
    { ...valid, turnId: {} }, { ...valid, createdAt: 'yesterday' }];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-malformed-'));
  fs.writeFileSync(path.join(root, 'cockpit-chat.json'), JSON.stringify({ ...seed.state, relay: [valid, ...broken] }));
  let calls = 0;
  const first = setup(t, { root, codex: async () => { calls++; return result('must not run'); } }).chat;
  const response = await call(first, `${BASE}/${seed.a.id}/inbox`);
  assert.equal(response.status, 200); assert.equal(response.body.error.code, 'relay_journal_invalid');
  assert.equal(response.body.messages.length, 1); assert.equal(response.body.messages[0].id, valid.id);
  assert.equal((await send(first, seed.a.id, seed.b.id)).body.error.code, 'relay_journal_invalid');
  assert.equal((await call(first, `${BASE}/${seed.a.id}`)).status, 200);
  await first.close();
  const recovered = setup(t, { root, codex: async () => { calls++; return result('must not run'); } }).chat;
  assert.equal((await send(recovered, seed.a.id, seed.b.id)).body.error.code, 'relay_journal_invalid');
  assert.equal(calls, 0);
});

test('non-array, oversized and duplicate journals fail closed; valid delivering entries recover unknown', async () => {
  const seed = journal(); seed.b.activeTurn = { id: uuid() };
  await seed.engine.send(seed.a.id, { sessionId: seed.b.id, text: 'x', requestId: uuid() }); await seed.engine.flush();
  const record = seed.state.relay[0];
  for (const relay of [null, {}, 'bad', [record, record], Array(relayModule.JOURNAL_LIMIT + 1).fill(record)]) {
    const state = { ...seed.state, relay };
    const recovered = journal({ state });
    assert.equal(state.relayFault, true); assert.ok(state.relay.length <= relayModule.JOURNAL_LIMIT);
    await recovered.engine.kick(32123); assert.equal(recovered.starts, 0);
    await assert.rejects(recovered.engine.send(seed.a.id, { sessionId: seed.b.id, text: 'new', requestId: uuid() }), { code: 'relay_journal_invalid' });
  }
  const recovered = journal({ state: { ...seed.state, relay: [{ ...record, status: 'delivering', unexpected: { private: 'discard' } }] } });
  assert.equal(recovered.state.relayFault, false); assert.equal(recovered.state.relay[0].status, 'delivery_unknown');
  assert.equal(recovered.state.relay[0].unexpected, undefined);
  await recovered.engine.kick(32123); assert.equal(recovered.starts, 0);
});
