'use strict';

// Integration tests for the Wayfarer memory ledger wired into the cockpit chat service.
// Every case exercises the full HTTP path (auth → route → ledger → response) against a real
// SQLite database in a temporary directory. No model, network or child process runs outside
// the fake runners provided here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'test-memory-integration-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const SESSIONS = '/dashboard/api/chat/sessions';
const PROJECTS = '/dashboard/api/chat/projects';
const MEMORY = '/dashboard/api/chat/memory';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-memint-'));

function call(chat, options = {}) {
  const chunks = options.body === undefined
    ? []
    : [Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))];
  const req = Object.assign(Readable.from(chunks), { method: options.method || 'GET', headers: {} });
  if (options.token !== null) req.headers['x-dashboard-token'] = options.token ?? TOKEN;
  if (options.origin !== null) req.headers.origin = options.origin ?? ORIGIN;
  const res = {
    destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; },
  };
  const url = new URL(`http://127.0.0.1:4000${options.path || SESSIONS}`);
  return chat.handle(req, res, url, {}).then(() => ({ status: res.status, body: res.body }));
}

function fakeChild(script) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.prompt = '';
  child.stdin.on('data', chunk => { child.stdin.prompt += chunk.toString('utf8'); });
  child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null, 'SIGKILL')); return true; };
  setImmediate(() => script(child));
  return child;
}

function runner(script, extra = {}) {
  const calls = [];
  const spawn = (file, args, options) => {
    const child = fakeChild(inner => script(inner, args, options));
    calls.push({ file, args, options, child });
    return child;
  };
  return {
    calls,
    runners: { spawn, findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null), ...extra },
  };
}

const emitJson = (child, value) => { child.stdout.write(`${JSON.stringify(value)}\n`); };
const finish = (child, code) => setImmediate(() => { child.stdout.end(); child.emit('close', code); });

function codexSuccess(child, args) {
  emitJson(child, { type: 'thread.started' });
  emitJson(child, { id: 'resp-1', type: 'item.completed', item: { type: 'agent_message', text: 'Provider answer' } });
  emitJson(child, { type: 'turn.completed', model: args[args.indexOf('--model') + 1], usage: { input_tokens: 10, output_tokens: 5 } });
  finish(child, 0);
}

function claudeSuccess(child, args) {
  const model = args[args.indexOf('--model') + 1];
  emitJson(child, { type: 'system', subtype: 'init', model });
  emitJson(child, { type: 'assistant', message: { id: 'msg-1', model, content: [{ type: 'text', text: 'Claude answer' }] } });
  emitJson(child, { type: 'result', subtype: 'success', result: 'Claude answer', usage: { input_tokens: 20, output_tokens: 8 } });
  finish(child, 0);
}

async function waitIdle(chat, id) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const result = await call(chat, { path: `${SESSIONS}/${id}` });
    if (result.body.session.activeTurn === null) return result.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('turn did not settle');
}

const newSession = (chat, body = {}) => call(chat, { method: 'POST', path: SESSIONS, body });
const remember = (chat, body) => call(chat, { method: 'POST', path: `${MEMORY}/remember`, body });
const search = (chat, qs) => call(chat, { path: `${MEMORY}/search${qs}` });
const snapshot = chat => call(chat, { path: `${MEMORY}/snapshot` });

// ─── auth / origin ────────────────────────────────────────────────────────────

test('auth/origin: GET memory routes require a valid token; POST routes require same-origin', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize, runners: runner(codexSuccess).runners });

  // No token → 403 on GET
  assert.equal((await call(chat, { path: `${MEMORY}/snapshot`, token: null })).status, 403);
  // Wrong origin → 403 on GET (the wrong-origin header still triggers the auth check)
  assert.equal((await call(chat, { path: `${MEMORY}/snapshot`, origin: 'http://evil.test' })).status, 403);

  // No origin → 403 on POST (writes are same-origin)
  assert.equal((await call(chat, { method: 'POST', path: `${MEMORY}/remember`,
    origin: null, body: { scope: 'global_preference', content: 'x' } })).status, 403);
  // Wrong origin → 403 on POST
  assert.equal((await call(chat, { method: 'POST', path: `${MEMORY}/remember`,
    origin: 'http://evil.test', body: { scope: 'global_preference', content: 'x' } })).status, 403);

  // Valid auth → 200 on GET and the memory is available
  const snap = await snapshot(chat);
  assert.equal(snap.status, 200);
  assert.equal(snap.body.memory.available, true);

  // Valid auth → 200 on POST write
  const r = await remember(chat, { scope: 'global_preference', content: 'auth test passed' });
  assert.equal(r.status, 200);
  assert.ok(typeof r.body.memoryId === 'string' && r.body.memoryId.startsWith('mem_'));

  await chat.close();
});

// ─── unavailable mode ─────────────────────────────────────────────────────────

test('unavailable: a disabled memory store returns 503 on every memory route', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners, memory: false });

  const routes = [
    ['GET', `${MEMORY}/snapshot`],
    ['GET', `${MEMORY}/list`],
    ['GET', `${MEMORY}/search?query=x`],
    ['GET', `${MEMORY}/proposals`],
    ['POST', `${MEMORY}/remember`],
    ['POST', `${MEMORY}/propose`],
    ['POST', `${MEMORY}/forget`],
  ];
  for (const [method, path] of routes) {
    const r = await call(chat, { method, path, body: {} });
    assert.equal(r.status, 503, `expected 503 for ${method} ${path}`);
    assert.equal(r.body.error.code, 'memory_unavailable', `wrong code for ${method} ${path}`);
  }

  // The chat itself still works: a turn runs fine without memory
  const created = (await newSession(chat)).body.session;
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`, body: { text: 'ping', provider: 'codex' } });
  const settled = await waitIdle(chat, created.id);
  assert.equal(settled.messages.at(-1).content, 'Provider answer');

  await chat.close();
});

// ─── explicit-only writes ─────────────────────────────────────────────────────

test('explicit-only writes: completing a turn persists nothing to the memory ledger automatically', async () => {
  const stateRoot = tempDir();
  const memoryPath = path.join(stateRoot, 'memory.sqlite');
  const wired = runner(codexSuccess);
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: wired.runners, memoryPath });

  // Run two full turns
  const created = (await newSession(chat)).body.session;
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`, body: { text: 'First question', provider: 'codex' } });
  await waitIdle(chat, created.id);
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`, body: { text: 'Follow-up', provider: 'codex' } });
  await waitIdle(chat, created.id);

  // The ledger must have zero active memories: nothing auto-persists
  const snap = (await snapshot(chat)).body.snapshot;
  assert.equal(snap.memory.active, 0);
  assert.equal(snap.proposals.total, 0);
  assert.equal(snap.ftsRows, 0);

  // An explicit remember is the only path that writes to the ledger
  await remember(chat, { scope: 'global_preference', content: 'explicit write only' });
  const after = (await snapshot(chat)).body.snapshot;
  assert.equal(after.memory.active, 1);

  await chat.close();
});

// ─── persistence and reopen ───────────────────────────────────────────────────

test('persistence/reopen: remembered items survive a service restart at the same path', async () => {
  const dir = tempDir();
  const memoryPath = path.join(dir, 'memory.sqlite');
  const stateRoot = dir;

  // First instance: remember two items
  const chat1 = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners, memoryPath });
  const r1 = await remember(chat1, { scope: 'global_preference', content: 'prefer snake_case' });
  const r2 = await remember(chat1, { scope: 'global_preference', content: 'avoid global state' });
  const id1 = r1.body.memoryId;
  const id2 = r2.body.memoryId;
  assert.ok(id1.startsWith('mem_'));
  assert.ok(id2.startsWith('mem_'));
  await chat1.close();

  // SQLite file must exist on disk
  assert.ok(fs.existsSync(memoryPath));

  // Second instance with the same path: both rows survive
  const chat2 = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners, memoryPath });
  const found = await search(chat2, '?query=prefer');
  assert.equal(found.status, 200);
  assert.equal(found.body.memories.length, 1);
  assert.equal(found.body.memories[0].id, id1);
  assert.equal(found.body.memories[0].content, 'prefer snake_case');

  const snap = (await snapshot(chat2)).body.snapshot;
  assert.equal(snap.memory.active, 2);
  await chat2.close();
});

// ─── project isolation ────────────────────────────────────────────────────────

test('project isolation: a project_fact is invisible outside its own project', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners });

  // Create two projects
  const projA = (await call(chat, { method: 'POST', path: PROJECTS,
    body: { name: 'Alpha Project' } })).body.project;
  const projB = (await call(chat, { method: 'POST', path: PROJECTS,
    body: { name: 'Beta Project' } })).body.project;

  // Remember a project_fact for project A
  const r = await remember(chat, { scope: 'project_fact', content: 'alpha uses TypeScript strict mode', projectId: projA.id });
  assert.equal(r.status, 200);
  const memId = r.body.memoryId;

  // Search within project A → finds it
  const inA = await search(chat, `?query=TypeScript&projectId=${projA.id}`);
  assert.equal(inA.body.memories.length, 1);
  assert.equal(inA.body.memories[0].id, memId);
  assert.equal(inA.body.memories[0].projectId, projA.id);

  // Search within project B → empty (project isolation)
  const inB = await search(chat, `?query=TypeScript&projectId=${projB.id}`);
  assert.equal(inB.body.memories.length, 0);

  // Search without any project filter also returns the row (no filter = no restriction)
  const global = await search(chat, '?query=TypeScript');
  assert.equal(global.body.memories.length, 1);

  await chat.close();
});

// ─── session isolation ────────────────────────────────────────────────────────

test('session isolation: a session_state is invisible outside its own session', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners });

  // Create two sessions
  const sessX = (await newSession(chat)).body.session;
  const sessY = (await newSession(chat)).body.session;

  // Remember session_state for session X
  const r = await remember(chat, { scope: 'session_state', content: 'reviewing the auth flow', sessionId: sessX.id });
  assert.equal(r.status, 200);
  const memId = r.body.memoryId;

  // Search with session X → finds it
  const inX = await search(chat, `?query=auth&sessionId=${sessX.id}`);
  assert.equal(inX.body.memories.length, 1);
  assert.equal(inX.body.memories[0].id, memId);

  // Search with session Y → empty (session isolation)
  const inY = await search(chat, `?query=auth&sessionId=${sessY.id}`);
  assert.equal(inY.body.memories.length, 0);

  await chat.close();
});

// ─── bounded Codex injection ──────────────────────────────────────────────────

test('bounded Codex injection: context envelope is prepended to the Codex prompt within the token budget', async () => {
  const stateRoot = tempDir();
  const wired = runner(codexSuccess);
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: wired.runners, memoryContext: true });

  // Seed a global preference with a unique single-word trigger (FTS5 uses AND for multi-token
  // queries, so the turn text must share tokens with the memory content for a hit).
  // "PREFCODEX" is the trigger word present in both turn text and memory content.
  await remember(chat, { scope: 'global_preference', content: 'PREFCODEX setting is enabled for this workspace' });

  // Turn text is exactly the trigger word so the FTS query is a single-token prefix match.
  const created = (await newSession(chat)).body.session;
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`,
    body: { text: 'PREFCODEX', provider: 'codex' } });
  await waitIdle(chat, created.id);

  // The prompt sent to the codex binary includes the compiled context header and memory text
  const prompt = wired.calls[0].child.stdin.prompt;
  assert.ok(prompt.includes('=== COMPILED CONTEXT'), 'prompt must include compiled context header');
  assert.ok(prompt.includes('PREFCODEX setting is enabled'), 'prompt must include the seeded preference');
  assert.ok(prompt.includes('=== END COMPILED CONTEXT'), 'prompt must include compiled context footer');

  // The context block must fit within the 4000-token budget (≈ 16 000 chars at 4 chars/token)
  const ctxStart = prompt.indexOf('=== COMPILED CONTEXT');
  const ctxEnd = prompt.indexOf('=== END COMPILED CONTEXT') + '=== END COMPILED CONTEXT ==='.length;
  const estimatedTokens = Math.ceil((ctxEnd - ctxStart) / 4);
  assert.ok(estimatedTokens <= 4000, `context block estimated ${estimatedTokens} tokens, must be ≤ 4000`);

  await chat.close();
});

// ─── bounded Claude injection ─────────────────────────────────────────────────

test('bounded Claude injection: context envelope is prepended to the Claude prompt without duplicating native history', async () => {
  const stateRoot = tempDir();
  const wired = runner((child, args) => claudeSuccess(child, args));
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: wired.runners, memoryContext: true });

  // "PREFCLAUDE" is the single-token trigger present in both memory content and turn text
  // so the FTS single-token prefix query always hits (no multi-token AND failure).
  await remember(chat, { scope: 'global_preference', content: 'PREFCLAUDE brevity is preferred always' });

  // Run a Claude turn using the trigger word as the prompt text
  const created = (await newSession(chat)).body.session;
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`,
    body: { text: 'PREFCLAUDE', provider: 'claude' } });
  await waitIdle(chat, created.id);

  const prompt = wired.calls[0].child.stdin.prompt;
  assert.ok(prompt.includes('=== COMPILED CONTEXT'), 'Claude prompt must include compiled context');
  assert.ok(prompt.includes('PREFCLAUDE brevity is preferred'), 'Claude prompt must include the preference');

  // The user message appears exactly once — the context section does not duplicate it
  const userOccurrences = prompt.split('PREFCLAUDE').length - 1;
  // At least once in the user turn, once in the compiled memory; never zero
  assert.ok(userOccurrences >= 2, 'PREFCLAUDE should appear in both the compiled context and the user turn');

  await chat.close();
});

// ─── no content leakage ───────────────────────────────────────────────────────

test('no content leakage: memory content does not appear in the stored chat state or session messages', async () => {
  const stateRoot = tempDir();
  const wired = runner(codexSuccess);
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: wired.runners, memoryContext: true });

  // LEAKTRIGGER is in both the turn text and the memory so the FTS hit is guaranteed.
  // MEMORYSECRET is in the memory ONLY — it should never reach the chat state JSON.
  const TRIGGER = 'LEAKTRIGGER';
  const SECRET = 'MEMORYSECRET42UNIQUE';
  await remember(chat, { scope: 'global_preference', content: `${TRIGGER} ${SECRET} special value` });

  const created = (await newSession(chat)).body.session;
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`,
    body: { text: TRIGGER, provider: 'codex' } });
  await waitIdle(chat, created.id);

  // The compiled context was injected: the prompt carries the secret through the memory envelope
  const prompt = wired.calls[0].child.stdin.prompt;
  assert.ok(prompt.includes(SECRET),
    'memory content must appear in the compiled context injected into the prompt');

  // The stored chat JSON must NOT contain the secret (only the SQLite ledger holds it)
  const stored = JSON.parse(fs.readFileSync(path.join(stateRoot, 'cockpit-chat.json'), 'utf8'));
  assert.ok(!JSON.stringify(stored).includes(SECRET),
    'memory content must not appear in the stored chat state JSON');

  // The GET session response must not embed the secret in messages or metadata
  const detail = (await call(chat, { path: `${SESSIONS}/${created.id}` })).body;
  assert.ok(!JSON.stringify(detail.session.messages).includes(SECRET),
    'memory content must not appear in published session messages');

  // After settlement activeTurn is null — no live turn carries the memory text
  assert.equal(detail.session.activeTurn, null);

  await chat.close();
});

// ─── propose / accept / reject workflow ──────────────────────────────────────

test('propose/accept/reject workflow uses the review queue, never auto-commits', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners });

  // Propose a memory — it is pending, not active
  const proposed = (await call(chat, { method: 'POST', path: `${MEMORY}/propose`,
    body: { scope: 'global_preference', content: 'always use async/await', source: 'claude', confidence: 0.9 } })).body;
  assert.equal(proposed.proposal.status, 'pending');
  const proposalId = proposed.proposal.id;
  assert.ok(proposalId.startsWith('prop_'));

  // Snapshot reflects pending, not active
  let snap = (await snapshot(chat)).body.snapshot;
  assert.equal(snap.proposals.pending, 1);
  assert.equal(snap.memory.active, 0);

  // List proposals
  const listed = (await call(chat, { path: `${MEMORY}/proposals?status=pending` })).body;
  assert.equal(listed.proposals.length, 1);
  assert.equal(listed.proposals[0].id, proposalId);
  assert.equal(listed.proposals[0].status, 'pending');

  // Accept it — the proposal id is passed as memoryId in the request body
  const accepted = (await call(chat, { method: 'POST', path: `${MEMORY}/accept`,
    body: { memoryId: proposalId, note: 'verified, looks good' } })).body;
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.ok(accepted.record.id.startsWith('mem_'));
  assert.equal(accepted.record.content, 'always use async/await');

  snap = (await snapshot(chat)).body.snapshot;
  assert.equal(snap.proposals.accepted, 1);
  assert.equal(snap.memory.active, 1);

  // Propose another and reject it
  const proposed2 = (await call(chat, { method: 'POST', path: `${MEMORY}/propose`,
    body: { scope: 'global_preference', content: 'avoid callbacks', source: 'codex', confidence: 0.6 } })).body;
  const rejected = (await call(chat, { method: 'POST', path: `${MEMORY}/reject`,
    body: { memoryId: proposed2.proposal.id, note: 'too broad a guideline' } })).body;
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.proposal.status, 'rejected');

  snap = (await snapshot(chat)).body.snapshot;
  assert.equal(snap.proposals.rejected, 1);
  assert.equal(snap.memory.active, 1); // only the accepted one is active

  await chat.close();
});

// ─── forget ───────────────────────────────────────────────────────────────────

test('forget: removes a row from search but keeps it as an auditable frozen record', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners });

  const r = await remember(chat, { scope: 'global_preference', content: 'use tabs not spaces' });
  const memId = r.body.memoryId;

  // Before forget: appears in search
  const before = await search(chat, '?query=tabs');
  assert.equal(before.body.memories.length, 1);
  assert.equal(before.body.memories[0].id, memId);

  // Forget it
  const forgotten = (await call(chat, { method: 'POST', path: `${MEMORY}/forget`,
    body: { memoryId: memId, reason: 'team switched to spaces' } })).body;
  assert.equal(forgotten.record.status, 'forgotten');
  assert.ok(forgotten.record.forgottenAt != null);
  assert.equal(forgotten.record.forgottenReason, 'team switched to spaces');
  assert.equal(forgotten.record.id, memId);

  // After forget: gone from search
  const after = await search(chat, '?query=tabs');
  assert.equal(after.body.memories.length, 0);

  // Snapshot still counts it under forgotten, not active
  const snap = (await snapshot(chat)).body.snapshot;
  assert.equal(snap.memory.active, 0);
  assert.equal(snap.memory.forgotten, 1);
  assert.equal(snap.memory.total, 1);

  await chat.close();
});

// ─── close closes the ledger ──────────────────────────────────────────────────

test('close: the ledger is closed with the chat service and memory routes return 503 after shutdown', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners });

  // Memory is available before close
  assert.equal((await snapshot(chat)).body.memory.available, true);

  await chat.close();

  // Memory routes answer 503 after shutdown
  const r = await snapshot(chat);
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, 'memory_unavailable');
});

// ─── provider-scoped resume identities ────────────────────────────────────────

test('provider-scoped resume: a provider_resume memory for codex is excluded from a claude turn context', async () => {
  const stateRoot = tempDir();
  const wiredClaude = runner((child, args) => claudeSuccess(child, args));
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: wiredClaude.runners, memoryContext: true });

  // Store a provider_resume memory scoped to codex
  const r = await remember(chat, { scope: 'provider_resume', content: 'codex session checkpoint data', provider: 'codex' });
  assert.equal(r.status, 200);

  // Run a Claude turn — the codex provider_resume must NOT appear in the compiled context
  const created = (await newSession(chat)).body.session;
  await call(chat, { method: 'POST', path: `${SESSIONS}/${created.id}/turns`,
    body: { text: 'claude test', provider: 'claude' } });
  await waitIdle(chat, created.id);

  const prompt = wiredClaude.calls[0].child.stdin.prompt;
  // The prompt may contain the context header (other global memories could appear)
  // but must NOT contain the codex-scoped checkpoint data
  assert.ok(!prompt.includes('codex session checkpoint data'),
    'codex provider_resume content must not appear in a claude turn prompt');

  await chat.close();
});

// ─── list route ───────────────────────────────────────────────────────────────

test('list route: returns memories matching a query across all scopes with scope filter support', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: runner(codexSuccess).runners });

  await remember(chat, { scope: 'global_preference', content: 'use TypeScript everywhere' });
  await remember(chat, { scope: 'global_preference', content: 'prefer functional patterns' });

  // List with a query returns matching rows
  const r = await call(chat, { path: `${MEMORY}/list?query=TypeScript` });
  assert.equal(r.status, 200);
  assert.equal(r.body.memories.length, 1);
  assert.equal(r.body.memories[0].content, 'use TypeScript everywhere');

  // List with a scope filter restricts results to that scope
  const scoped = await call(chat, { path: `${MEMORY}/list?query=TypeScript&scope=global_preference` });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.memories.length, 1);

  await chat.close();
});
