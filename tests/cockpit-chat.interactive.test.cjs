'use strict';

// Interactive cockpit-chat slice: persisted projects, session metadata (project/mode/archive/pin),
// brokered questions and approvals, cancellation and an honest restart. Every interactive adapter
// is injected here, so no SDK, CLI or child process is needed for a single test.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'test-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';
const PROJECTS = '/dashboard/api/chat/projects';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-interactive-'));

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

/** The legacy one-shot CLI double, used only to prove legacy calls still reach it. */
function legacyRunners(script) {
  const calls = [];
  const spawn = (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.prompt = '';
    child.stdin.on('data', chunk => { child.stdin.prompt += chunk.toString('utf8'); });
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null, 'SIGKILL')); return true; };
    calls.push({ file, args, options, child });
    setImmediate(() => script(child, args, options));
    return child;
  };
  return { calls, runners: { spawn, findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null) } };
}

function codexSuccess(child, args) {
  child.stdout.write(`${JSON.stringify({ type: 'thread.started' })}\n`);
  child.stdout.write(`${JSON.stringify({ id: 'resp-legacy-1', type: 'item.completed', item: { type: 'agent_message', text: 'legacy answer' } })}\n`);
  child.stdout.write(`${JSON.stringify({ type: 'turn.completed', model: args[args.indexOf('--model') + 1] })}\n`);
  setImmediate(() => { child.stdout.end(); child.emit('close', 0); });
}

function interactive(run) {
  const seen = [];
  const runner = options => { seen.push(options); return Promise.resolve().then(() => run(options)); };
  return { seen, runner };
}

function makeChat({ runners = {}, interactiveRunners = {}, options = {}, stateRoot = tempDir() } = {}) {
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null), ...runners },
    interactiveRunners, ...options });
  chat.stateRoot = stateRoot;
  return chat;
}

const createSession = (chat, body = {}) => call(chat, { method: 'POST', path: BASE, body });
const detail = (chat, id) => call(chat, { path: `${BASE}/${id}` });
const turn = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });

async function waitFor(chat, id, predicate) {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const body = (await detail(chat, id)).body;
    if (predicate(body)) return body;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('condition was never met');
}

const idle = (chat, id) => waitFor(chat, id, body => body.session.activeTurn === null).then(body => body.session);
const pending = (chat, id) => waitFor(chat, id, body => body.pendingInteractions.length > 0);

const QUESTION = { kind: 'question', provider: 'codex', nativeId: 'native-q-1',
  questions: [{ id: 'scope', header: 'Scope', question: 'Which scope should this release cover?',
    options: [{ label: 'Narrow', description: 'Only the cockpit' }, { label: 'Wide' }] }] };

test('projects are persisted with UUIDs, bound to sessions and patched only through validated writes', async () => {
  const chat = makeChat();
  assert.deepEqual((await call(chat, { path: PROJECTS })).body.projects, []);
  assert.equal((await call(chat, { method: 'POST', path: PROJECTS, body: {} })).body.error.code, 'project_name_required');
  const created = await call(chat, { method: 'POST', path: PROJECTS, body: { name: '  Website  ' } });
  assert.equal(created.status, 200);
  assert.match(created.body.project.id, UUID);
  assert.equal(created.body.project.name, 'Website');
  assert.equal((await call(chat, { method: 'POST', path: PROJECTS, body: { name: 'website' } })).body.error.code, 'project_name_taken');
  assert.equal((await call(chat, { path: PROJECTS })).body.projects.length, 1);

  // A session that names a project defaults to the read-only Plan mode and carries the metadata.
  const session = (await createSession(chat, { projectId: created.body.project.id })).body.session;
  assert.deepEqual(Object.keys(session).sort(),
    ['activeTurn', 'archived', 'id', 'messages', 'mode', 'parentSessionId', 'pinned', 'projectId', 'title']);
  assert.deepEqual([session.projectId, session.mode, session.archived, session.pinned], [created.body.project.id, 'plan', false, false]);
  assert.equal((await createSession(chat, { projectId: '00000000-0000-0000-0000-000000000000' })).body.error.code, 'project_not_found');
  assert.equal((await createSession(chat, { projectId: 'nope' })).body.error.code, 'project_invalid');
  assert.equal((await createSession(chat, { mode: 'turbo' })).body.error.code, 'mode_unknown');

  const id = session.id;
  const patch = body => call(chat, { method: 'PATCH', path: `${BASE}/${id}`, body });
  // PATCH is a write verb: the missing origin and the missing token are both refused.
  assert.deepEqual([
    (await call(chat, { method: 'PATCH', path: `${BASE}/${id}`, body: { title: 'x' }, origin: null })).status,
    (await call(chat, { method: 'PATCH', path: `${BASE}/${id}`, body: { title: 'x' }, token: null })).status], [403, 403]);
  assert.equal((await patch({})).body.error.code, 'patch_invalid');
  assert.equal((await patch({ nope: 1 })).body.error.code, 'patch_invalid');
  assert.equal((await patch({ title: '   ' })).body.error.code, 'title_invalid');
  assert.equal((await patch({ mode: 'turbo' })).body.error.code, 'mode_unknown');
  assert.equal((await patch({ archived: 'yes' })).body.error.code, 'flag_invalid');
  assert.equal((await patch({ projectId: '00000000-0000-0000-0000-000000000000' })).body.error.code, 'project_not_found');
  const refused = await patch({ projectId: '00000000-0000-0000-0000-000000000000' });
  assert.equal(refused.status, 404);

  const patched = (await patch({ title: 'Plan the release', mode: 'build', archived: true, pinned: true })).body.session;
  assert.deepEqual([patched.title, patched.mode, patched.archived, patched.pinned],
    ['Plan the release', 'build', true, true]);
  const stored = (await detail(chat, id)).body.session;
  assert.equal(stored.title, 'Plan the release');
  const listed = (await call(chat, {})).body.sessions.find(entry => entry.id === id);
  assert.deepEqual([listed.projectId, listed.mode, listed.archived, listed.pinned],
    [created.body.project.id, 'build', true, true]);
  // Projects and sessions survive a restart unchanged.
  await chat.close();
  const reopened = makeChat({ stateRoot: chat.stateRoot });
  assert.equal((await call(reopened, { path: PROJECTS })).body.projects[0].name, 'Website');
  assert.deepEqual([(await detail(reopened, id)).body.session.mode,
    (await detail(reopened, id)).body.session.pinned], ['build', true]);
  await reopened.close();
});

test('a legacy call keeps the version-1 shapes and never reaches an interactive adapter', async () => {
  const legacy = legacyRunners(codexSuccess);
  const spy = interactive(() => { throw new Error('the interactive adapter must not run for a legacy call'); });
  const chat = makeChat({ runners: legacy.runners, interactiveRunners: { codex: spy.runner } });
  const created = (await createSession(chat)).body.session;
  assert.deepEqual(created, { id: created.id, title: 'New chat', messages: [], activeTurn: null });

  assert.equal((await turn(chat, created.id, { text: 'Ping', provider: 'codex' })).status, 202);
  const settled = await idle(chat, created.id);
  assert.equal(settled.messages.at(-1).content, 'legacy answer');
  assert.deepEqual(Object.keys(settled.messages[0]).sort(),
    ['content', 'createdAt', 'id', 'model', 'provider', 'role', 'trajectory']);
  assert.deepEqual(Object.keys((await call(chat, {})).body.sessions[0]).sort(), ['id', 'title', 'updatedAt']);
  assert.equal(spy.seen.length, 0);
  assert.equal(legacy.calls.length, 1);
  // No persisted session record ever carries a mode for a legacy call.
  const stored = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
  assert.equal(stored.sessions[0].mode, null);
  assert.equal(JSON.stringify(stored).includes('"mode":"plan"'), false);
  await chat.close();

  // A mode request with no interactive adapter deployed still runs the legacy runner.
  const fallback = legacyRunners(codexSuccess);
  const plain = makeChat({ runners: fallback.runners });
  const id = (await createSession(plain, { mode: 'plan' })).body.session.id;
  await turn(plain, id, { text: 'Ping', provider: 'codex', mode: 'plan' });
  const done = await idle(plain, id);
  assert.equal(fallback.calls.length, 1);
  assert.deepEqual([done.messages.at(-1).mode, done.messages.at(-1).content], ['plan', 'legacy answer']);
  await plain.close();
});

test('Plan is read-only, Build never grants edits by itself and a manual pin is never swapped', async () => {
  const legacy = legacyRunners(codexSuccess);
  const codex = interactive(options => ({ text: `ran ${options.mode}`, model: options.model, kind: 'ok' }));
  const claude = interactive(options => ({ text: `ran ${options.mode}`, model: options.model, kind: 'ok' }));
  const dsh = () => Promise.resolve({ text: 'dsh answer', status: 'succeeded' });
  dsh.available = () => true;
  dsh.writeCapable = true;
  const chat = makeChat({ runners: { ...legacy.runners, dsh },
    interactiveRunners: { codex: codex.runner, claude: claude.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;

  // Plan is read-only: a conflicting edit request is refused instead of quietly ignored.
  const conflict = await turn(chat, id, { text: 'edit', provider: 'auto', mode: 'plan', allowEdits: true });
  assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'mode_conflict']);

  await turn(chat, id, { text: 'plan it', provider: 'auto', mode: 'plan' });
  const planned = await idle(chat, id);
  assert.deepEqual([planned.messages.at(-1).provider, planned.messages.at(-1).content], ['codex', 'ran plan']);
  assert.equal(planned.messages.at(-1).mode, 'plan');
  assert.equal(legacy.calls.length, 0);

  // Build without the explicit opt-in stays read-only on the provider the user pinned.
  await turn(chat, id, { text: 'build it', provider: 'claude', mode: 'build' });
  const built = await idle(chat, id);
  assert.deepEqual([built.messages.at(-1).provider, built.messages.at(-1).content, built.messages.at(-1).mode],
    ['claude', 'ran build', 'build']);
  assert.equal(legacy.calls.length, 0);

  // A manual pin with an edit request is refused, never silently swapped for the writer.
  const refused = await turn(chat, id, { text: 'edit', provider: 'claude', mode: 'build', allowEdits: true });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'edits_unsupported']);
  // Only the write-capable DSH worker edits, and only on an explicit opt-in.
  await turn(chat, id, { text: 'edit', provider: 'auto', mode: 'build', allowEdits: true });
  const edited = await idle(chat, id);
  assert.deepEqual([edited.messages.at(-1).provider, edited.messages.at(-1).content], ['dsh', 'dsh answer']);
  assert.equal(legacy.calls.length, 0); // the DSH worker was injected, no CLI was spawned
  assert.deepEqual(codex.seen.map(entry => entry.mode), ['plan']);
  assert.deepEqual(claude.seen.map(entry => entry.mode), ['build']);
  assert.match(codex.seen[0].executable, /codex\.exe$/);
  // The mode is remembered on the session, so the next call defaults to Plan/Build consistently.
  assert.equal((await detail(chat, id)).body.session.mode, 'build');
  await chat.close();
});

test('a question is persisted before it is published and only a declared choice settles it', async () => {
  const codex = interactive(async options => {
    options.onText('thinking about it');
    const answer = await options.onInteraction(QUESTION);
    return { text: `scope: ${answer.answers.scope}`, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  assert.equal((await turn(chat, id, { text: 'pick a scope', provider: 'codex', mode: 'plan' })).status, 202);

  const waiting = await pending(chat, id);
  const [record] = waiting.pendingInteractions;
  assert.match(record.id, UUID);
  assert.deepEqual([record.sessionId, record.provider, record.kind, record.status, record.turnId],
    [id, 'codex', 'question', 'pending', (await detail(chat, id)).body.session.activeTurn.id]);
  assert.deepEqual(record.questions.map(question => question.id), ['scope']);
  assert.deepEqual(record.questions[0].options.map(option => option.label), ['Narrow', 'Wide']);
  // Bounded partial text is published while the provider is still streaming.
  assert.equal(waiting.partialText, 'thinking about it');
  assert.equal(waiting.session.activeTurn.status, 'waiting_for_user');
  assert.equal(waiting.session.activeTurn.waitingForUser, true);
  // The pending record is already durably stored before the UI could ever see it.
  const persisted = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
  assert.equal(persisted.sessions[0].interactions[0].status, 'pending');

  const submit = body => call(chat, { method: 'POST', path: `${BASE}/${id}/interactions/${record.id}`, body });
  // Free text, an unknown question and an undeclared choice are all refusals.
  assert.equal((await submit({ answers: { scope: 'whatever I like' } })).body.error.code, 'choice_unknown');
  assert.equal((await submit({ answers: { nope: 'Narrow' } })).body.error.code, 'question_unknown');
  assert.equal((await submit({ answers: {} })).body.error.code, 'answers_required');
  assert.equal((await submit({ answers: { scope: 'Narrow' }, decision: 'allow' })).body.error.code, 'decision_not_allowed');
  assert.equal((await submit({ answers: { scope: 'Narrow' }, note: 'hi' })).body.error.code, 'fields_invalid');
  assert.equal((await detail(chat, id)).body.pendingInteractions.length, 1);

  const accepted = await submit({ answers: { scope: 'Narrow' } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.interaction.status, 'resolved');
  assert.deepEqual(accepted.body.interaction.answer, { answers: { scope: 'Narrow' } });
  const settled = await idle(chat, id);
  assert.equal(settled.messages.at(-1).content, 'scope: Narrow');
  assert.equal(settled.messages.at(-1).mode, 'plan');
  // The resolution is stale afterwards: the same answer can never be replayed to a provider.
  assert.deepEqual([(await submit({ answers: { scope: 'Narrow' } })).status,
    (await submit({ answers: { scope: 'Wide' } })).body.error.code], [409, 'interaction_stale']);
  const after = (await detail(chat, id)).body;
  assert.deepEqual([after.pendingInteractions.length, after.partialText], [0, null]);
  await chat.close();
});

test('an approval takes only a decision, redacts the environment and never allows a broad grant', async () => {
  const claude = interactive(async options => {
    const answer = await options.onInteraction({ kind: 'approval', provider: 'claude', nativeId: 'native-a-1',
      action: 'run the test suite', message: 'Claude wants to run the suite.',
      details: { command: 'npm test', env: { DEEPSEEK_API_KEY: 'sk-secret' }, authorization: 'Bearer sk-live', nested: { token: 'abc' } } });
    return { text: `decision: ${answer.decision}`, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { claude: claude.runner } });
  const id = (await createSession(chat, { mode: 'build' })).body.session.id;
  await turn(chat, id, { text: 'run tests', provider: 'claude', mode: 'build' });
  const waiting = await pending(chat, id);
  const [record] = waiting.pendingInteractions;
  assert.equal(record.kind, 'approval');
  assert.equal(record.action, 'run the test suite');
  // The environment and every credential-shaped field are redacted before anything is stored.
  assert.deepEqual(record.details.env, '[redacted]');
  assert.equal(record.details.authorization, '[redacted]');
  assert.equal(record.details.nested.token, '[redacted]');
  assert.equal(record.details.command, 'npm test');
  assert.equal(JSON.stringify(waiting).includes('sk-secret'), false);
  assert.equal(JSON.stringify(waiting).includes('sk-live'), false);
  const stored = fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
  assert.equal(stored.includes('sk-secret'), false);

  const submit = body => call(chat, { method: 'POST', path: `${BASE}/${id}/interactions/${record.id}`, body });
  // Free-text answers are never an approval, and there is no blanket "always allow" decision.
  assert.deepEqual([(await submit({ answers: { allow: 'yes' } })).body.error.code,
    (await submit({ decision: 'always' })).body.error.code,
    (await submit({ decision: 'allow', scope: 'always' })).body.error.code],
  ['answers_not_allowed', 'decision_invalid', 'fields_invalid']);

  assert.equal((await submit({ decision: 'deny' })).status, 200);
  const denied = await idle(chat, id);
  assert.equal(denied.messages.at(-1).content, 'decision: deny');
  assert.equal((await submit({ decision: 'allow' })).body.error.code, 'interaction_stale');
  await chat.close();
});

test('a foreign request id is refused for another session and a cancel clears only its own turn', async () => {
  const codex = interactive(async options => {
    const answer = await options.onInteraction(QUESTION);
    return { text: `scope: ${answer.answers.scope}`, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const first = (await createSession(chat, { mode: 'plan' })).body.session.id;
  const second = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, first, { text: 'pick', provider: 'codex', mode: 'plan' });
  const waiting = await pending(chat, first);
  const [record] = waiting.pendingInteractions;

  const cross = await call(chat, { method: 'POST', path: `${BASE}/${second}/interactions/${record.id}`, body: { answers: { scope: 'Wide' } } });
  assert.deepEqual([cross.status, cross.body.error.code], [409, 'interaction_cross_session']);
  const unknown = await call(chat, { method: 'POST', path: `${BASE}/${second}/interactions/${crypto.randomUUID()}`, body: { answers: { scope: 'Wide' } } });
  assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'interaction_not_found']);
  // The cross-session attempt changed nothing: the request is still pending for its own session.
  assert.equal((await detail(chat, first)).body.pendingInteractions.length, 1);

  const cancelled = await call(chat, { method: 'POST', path: `${BASE}/${first}/cancel`, body: {} });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.cancelled, true);
  assert.equal(cancelled.body.turnId, record.turnId);
  const settled = await idle(chat, first);
  assert.deepEqual(settled.messages.at(-1).trajectory.map(entry => entry.status), ['cancelled']);
  assert.equal(settled.messages.at(-1).content, '');
  const after = (await detail(chat, first)).body;
  assert.deepEqual([after.pendingInteractions.length, after.session.activeTurn], [0, null]);
  assert.equal(after.interactions.at(-1).status, 'cancelled');
  assert.deepEqual(after.interactions.at(-1).answer, { decision: 'cancel' });
  // The answer can no longer be submitted, and the other session was never touched.
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${first}/interactions/${record.id}`, body: { answers: { scope: 'Wide' } } })).body.error.code,
    'interaction_stale');
  assert.equal((await detail(chat, second)).body.session.messages.length, 0);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${second}/cancel`, body: {} })).body.error.code, 'chat_idle');
  // The cancelled turn released the session, so a new turn is accepted immediately.
  await turn(chat, first, { text: 'again', provider: 'codex', mode: 'plan' });
  assert.equal((await pending(chat, first)).pendingInteractions.length, 1);
  await chat.close();
});

test('a restart marks a waiting request interrupted instead of pretending the provider is alive', async () => {
  const codex = interactive(async options => {
    const answer = await options.onInteraction(QUESTION);
    return { text: `scope: ${answer.answers.scope}`, model: options.model, kind: 'ok' };
  });
  const stateRoot = tempDir();
  const chat = makeChat({ stateRoot, interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'pick', provider: 'codex', mode: 'plan' });
  const waiting = await pending(chat, id);
  const [record] = waiting.pendingInteractions;
  await chat.close();

  const reopened = makeChat({ stateRoot, interactiveRunners: { codex: codex.runner } });
  const after = (await detail(reopened, id)).body;
  assert.equal(after.interactions.length, 1);
  assert.equal(after.interactions[0].status, 'interrupted');
  assert.deepEqual(after.pendingInteractions, []);
  assert.equal(after.session.activeTurn, null);
  assert.deepEqual(after.session.messages.at(-1).trajectory.map(entry => entry.status), ['interrupted']);
  // The interrupted request is explicitly unanswerable, and the durable record agrees.
  const stale = await call(reopened, { method: 'POST', path: `${BASE}/${id}/interactions/${record.id}`, body: { answers: { scope: 'Narrow' } } });
  assert.deepEqual([stale.status, stale.body.error.code], [409, 'interaction_stale']);
  const stored = JSON.parse(fs.readFileSync(path.join(stateRoot, 'cockpit-chat.json'), 'utf8'));
  assert.equal(JSON.stringify(stored).includes('"status":"pending"'), false);
  await reopened.close();
});

test('full root history refuses admission and preserves archives', async () => {
  const { SESSION_HISTORY_LIMITS } = require('../src/chat/cockpit-chat.cjs');
  const stateRoot = tempDir();
  const seeded = Array.from({ length: SESSION_HISTORY_LIMITS.roots }, (_, index) => ({
    id: crypto.randomUUID(), title: `chat ${index}`, updatedAt: 1000 + index,
    messages: [], activeTurn: null, archived: index === 0 }));
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({ version: 1, sessions: seeded, projects: [] }));
  const chat = makeChat({ stateRoot });
  const refused = await createSession(chat);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'session_limit']);
  assert.match(refused.body.error.message, /roots.*500.*preserved/i);
  assert.deepEqual((await call(chat, {})).body.sessions.map(x => x.id).sort(), seeded.map(x => x.id).sort());
  await chat.close();
});

test('a branch records its parent, project and mode while the source history stays intact', async () => {
  const codex = interactive(options => ({ text: 'branched answer', model: options.model, kind: 'ok' }));
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const project = (await call(chat, { method: 'POST', path: PROJECTS, body: { name: 'Album' } })).body.project;
  const source = (await createSession(chat, { projectId: project.id, mode: 'build' })).body.session;
  await turn(chat, source.id, { text: 'First', provider: 'codex', mode: 'build' });
  const settled = await idle(chat, source.id);

  const forked = await call(chat, { method: 'POST', path: `${BASE}/${source.id}/branch`, body: { messageId: settled.messages[0].id } });
  assert.equal(forked.status, 200);
  const branch = forked.body.session;
  assert.notEqual(branch.id, source.id);
  assert.deepEqual([branch.parentSessionId, branch.projectId, branch.mode, branch.archived, branch.pinned],
    [source.id, project.id, 'build', false, false]);
  assert.deepEqual(branch.messages.map(message => message.content), ['First']);
  // The source keeps every message, and the branch is durable after a restart.
  assert.deepEqual((await detail(chat, source.id)).body.session.messages.map(message => message.content),
    ['First', 'branched answer']);
  const listed = (await call(chat, {})).body.sessions.find(entry => entry.id === branch.id);
  assert.deepEqual([listed.mode, listed.projectId], ['build', project.id]);
  await chat.close();
  const reopened = makeChat({ stateRoot: chat.stateRoot });
  assert.equal((await detail(reopened, branch.id)).body.session.parentSessionId, source.id);
  await reopened.close();
});

test('free text is only accepted where it was declared and every required question is enforced', async () => {
  const free = { kind: 'question', provider: 'codex', nativeId: 'native-f-1',
    questions: [{ id: 'scope', header: 'Scope', question: 'Which scope?', allowFreeText: true,
        options: [{ label: 'Narrow' }, { label: 'Wide' }] },
      { id: 'notes', header: 'Notes', question: 'Any release notes?', freeText: true },
      // An ordinary token budget is a normal free-text answer, never mistaken for a credential ask.
      { id: 'budget', header: 'Budget', question: 'How many tokens should this release use?', freeText: true },
      { id: 'flavour', header: 'Flavour', question: 'Pick a flavour', options: [{ label: 'Vanilla' }] }] };
  let received = null;
  const codex = interactive(async options => {
    received = await options.onInteraction(free);
    return { text: `${received.answers.scope}/${received.answers.notes}/${received.answers.budget}/${received.answers.flavour}`,
      model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'scope it', provider: 'codex', mode: 'plan' });
  const [record] = (await pending(chat, id)).pendingInteractions;
  assert.deepEqual(record.questions.map(question => [question.id, question.freeText === true, question.required !== false]),
    [['scope', true, true], ['notes', true, true], ['budget', true, true], ['flavour', false, true]]);

  const submit = body => call(chat, { method: 'POST', path: `${BASE}/${id}/interactions/${record.id}`, body });
  // Free text is refused where the provider never declared it, and an unknown id is always refused.
  assert.equal((await submit({ answers: { flavour: 'Strawberry' } })).body.error.code, 'choice_unknown');
  assert.equal((await submit({ answers: { nope: 'x', scope: 'Narrow', notes: 'ok', flavour: 'Vanilla' } })).body.error.code, 'question_unknown');
  // A missing required answer is a refusal, never a silently partial settlement.
  assert.equal((await submit({ answers: { scope: 'Narrow', notes: 'ok', budget: '4000' } })).body.error.code, 'answers_required');
  // A question is never an approval: a decision field can never ride along with an answer.
  assert.equal((await submit({ answers: { scope: 'Narrow', notes: 'ok', budget: '4000', flavour: 'Vanilla' },
    decision: 'allow' })).body.error.code, 'decision_not_allowed');

  const accepted = await submit({ answers: { scope: 'Ship just the cockpit', notes: 'Keep it quiet', budget: '4000', flavour: 'Vanilla' } });
  assert.equal(accepted.status, 200);
  // The adapter receives plain strings, exactly like a declared label.
  assert.deepEqual(accepted.body.interaction.answer, { answers: {
    scope: 'Ship just the cockpit', notes: 'Keep it quiet', budget: '4000', flavour: 'Vanilla' } });
  assert.deepEqual(received.answers, { scope: 'Ship just the cockpit', notes: 'Keep it quiet', budget: '4000', flavour: 'Vanilla' });
  assert.deepEqual([typeof received.answers.scope, typeof received.answers.budget], ['string', 'string']);
  assert.deepEqual([received.decision, received.kind], [undefined, undefined]);
  // The callback value is the one that reaches the provider and the answer message.
  assert.equal((await idle(chat, id)).messages.at(-1).content, 'Ship just the cockpit/Keep it quiet/4000/Vanilla');
  await chat.close();
});

test('a credential-shaped question is declined before it is persisted', async () => {
  const secret = { kind: 'question', provider: 'codex', nativeId: 'native-s-1',
    // The explicit flag wins even with a declared choice list and an innocuous header.
    questions: [{ id: 'tone', header: 'Tone', question: 'Which tone?', isSecret: true, options: [{ label: 'Calm' }] },
      { id: 'apiKey', header: 'API key', question: 'Paste your OpenAI API key', allowFreeText: true }] };
  const codex = interactive(async options => {
    await options.onInteraction(secret);
    return { text: 'unreachable', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'connect', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const after = (await detail(chat, id)).body;
  assert.deepEqual([after.pendingInteractions.length, after.interactions.length], [0, 0]);
  assert.equal(settled.messages.at(-1).trajectory.at(-1).status, 'error');
  // Nothing about the declined request reached the store.
  const stored = fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
  assert.equal(stored.includes('apiKey'), false);
  assert.equal(stored.includes('tone'), false);
  await chat.close();
});

test('a failure after any partial text is never replayed to another provider', async () => {
  let dshCalls = 0;
  const dsh = () => { dshCalls += 1; return Promise.resolve({ text: 'dsh answer', status: 'succeeded' }); };
  dsh.available = () => true;
  dsh.writeCapable = true;
  const codex = interactive(async options => {
    options.onText('half an answer');
    return { text: '', kind: 'quota', model: options.model };
  });
  const chat = makeChat({ runners: { dsh }, interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'Anything left?', provider: 'auto', mode: 'plan' });
  const settled = await idle(chat, id);
  // The streamed half-answer is real output: the failed quota turn stays on Codex, never DSH.
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).content], ['codex', 'half an answer']);
  assert.deepEqual(settled.messages.at(-1).trajectory.map(entry => entry.status), ['error']);
  assert.equal(dshCalls, 0);
  await chat.close();
});

test('a non-cooperative interactive adapter cannot hold a cancelled read slot', async () => {
  const codex = interactive(() => new Promise(() => {}));
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'hang', provider: 'codex', mode: 'plan' });
  const cancelled = await call(chat, { method: 'POST', path: `${BASE}/${id}/cancel`, body: {} });
  assert.deepEqual([cancelled.status, cancelled.body.cancelled], [200, true]);
  const settled = await idle(chat, id);
  assert.deepEqual(settled.messages.at(-1).trajectory.map(entry => entry.status), ['cancelled']);
  // The read slot is free as soon as the cancel lands, though the adapter never settled itself.
  assert.equal((await turn(chat, id, { text: 'again', provider: 'codex', mode: 'plan' })).status, 202);
  await call(chat, { method: 'POST', path: `${BASE}/${id}/cancel`, body: {} });
  assert.equal((await idle(chat, id)).activeTurn, null);
  await chat.close();
});

test('a non-cooperative interactive adapter is settled by the turn deadline', async () => {
  const timers = { setTimeout: callback => { timers.deadline = callback; return 1; }, clearTimeout: () => {}, deadline: null };
  const codex = interactive(async options => { await options.onInteraction(QUESTION); return new Promise(() => {}); });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner }, options: { timers } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'pick', provider: 'codex', mode: 'plan' });
  await pending(chat, id); // the provider is genuinely blocked on the user
  assert.equal(typeof timers.deadline, 'function');
  timers.deadline(); // the configured deadline expires
  const settled = await idle(chat, id);
  assert.deepEqual(settled.messages.at(-1).trajectory.map(entry => entry.status), ['timeout']);
  // The deadline cleared the pending request honestly instead of leaving it looking alive.
  const after = (await detail(chat, id)).body;
  assert.deepEqual([after.pendingInteractions.length, after.interactions[0].status], [0, 'cancelled']);
  assert.deepEqual([after.session.activeTurn, chat.isBusy()], [null, false]);
  await chat.close();
});

test('live adapter activity reaches the active turn and stays on the saved attempt', async () => {
  let liveModel = null;
  const codex = interactive(async options => {
    liveModel = options.model;
    options.onTrajectory({ phase: 'starting', at: 1700000000000, model: options.model });
    options.onText('reading');
    options.onTrajectory({ phase: 'tool', status: 'start', tool: 'Read', at: 1700000000100, durationMs: 0 });
    // A heartbeat is a liveness tick: it advances lastProgressAt and never becomes an activity row.
    options.onTrajectory({ phase: 'running', heartbeat: true, at: 1700000000200, model: options.model });
    const answer = await options.onInteraction(QUESTION);
    options.onTrajectory({ phase: 'tool', status: 'end', tool: { name: 'Read', id: 'toolu_01' },
      at: 1700000000500, durationMs: 400 });
    options.onTrajectory({ phase: 'completed', outcome: 'ok', at: 1700000000600, model: options.model });
    return { text: `scope: ${answer.answers.scope}`, model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'pick a scope', provider: 'codex', mode: 'plan' });
  assert.equal(typeof codex.seen[0].onTrajectory, 'function');

  // While the adapter is genuinely blocked on the user, the ordinary detail poll already carries
  // the live activity: no push channel, no extra route and no prompt text anywhere in the record.
  const waiting = await pending(chat, id);
  const live = waiting.session.activeTurn.trajectory.at(-1);
  assert.equal(waiting.session.activeTurn.status, 'waiting_for_user');
  assert.equal(waiting.partialText, 'reading');
  assert.deepEqual(live.activity.map(event => event.phase), ['starting', 'tool']);
  assert.deepEqual(live.activity.map(event => event.at), [1700000000000, 1700000000100]);
  assert.deepEqual(live.activity[1], { phase: 'tool', at: 1700000000100, status: 'start',
    tool: { name: 'Read' }, durationMs: 0 });
  assert.equal(live.phase, 'tool');
  assert.equal(live.lastProgressAt, 1700000000200);

  const [record] = waiting.pendingInteractions;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/interactions/${record.id}`,
    body: { answers: { scope: 'Narrow' } } });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);
  assert.deepEqual(attempt.activity.map(event => event.phase), ['starting', 'tool', 'tool', 'completed']);
  assert.deepEqual(attempt.activity.at(-1), { phase: 'completed', at: 1700000000600, model: liveModel, outcome: 'ok' });
  assert.equal(attempt.phase, 'completed');
  assert.equal(attempt.lastProgressAt, 1700000000600);
  // No assistant text, tool input/output or path is stored beside the allowlisted metadata.
  assert.deepEqual(Object.keys(attempt.activity[1]).sort(), ['at', 'durationMs', 'phase', 'status', 'tool']);
  // The store persists on its own queue, so the disk read waits through the public flush() seam:
  // it must observe the settled write rather than whatever the file held before it landed.
  await chat.store.flush();
  const stored = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
  const persisted = stored.sessions[0].messages.at(-1).trajectory.at(-1);
  assert.deepEqual(persisted.activity, attempt.activity);
  assert.deepEqual([persisted.phase, persisted.lastProgressAt], ['completed', 1700000000600]);
  await chat.close();
});

test('the activity log keeps the newest 100 events and drops the earlier ones', async () => {
  const codex = interactive(options => {
    for (let index = 0; index < 150; index += 1) {
      options.onTrajectory({ phase: 'running', seq: index, at: 1700000000000 + index });
    }
    return { text: 'finished', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'keep going', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);
  assert.equal(attempt.activity.length, 100);
  assert.deepEqual([attempt.activity[0].seq, attempt.activity.at(-1).seq], [50, 149]);
  assert.equal(attempt.lastProgressAt, 1700000000149);
  assert.equal(attempt.phase, 'running');
  await chat.close();
});

test('adapter activity is allowlisted again so no prompt, tool payload or path is ever stored', async () => {
  const codex = interactive(options => {
    options.onTrajectory({ phase: 'tool', status: 'start', at: 1700000000000, durationMs: 12,
      model: 'claude-opus-5', tool: { name: 'Read', id: 'toolu_01', input: { file_path: 'C:\\dev\\private.txt' } },
      toolInput: { command: 'rm -rf /' }, prompt: 'THE SECRET PROMPT', text: 'THE SECRET ANSWER',
      toolOutput: 'THE SECRET OUTPUT', path: 'C:\\dev\\private.txt', transcript: ['raw event'], raw: { payload: 'secret' } });
    // A tool name that is not an opaque token, a phase outside the allowlist, a bare string and
    // null all carry nothing storable, so they can never reach the attempt or the store.
    options.onTrajectory({ phase: 'not-a-phase', tool: 'C:/dev/private.txt', at: 1700000000001 });
    options.onTrajectory('Read');
    options.onTrajectory(null);
    return { text: 'ok', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'read the file', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);
  assert.equal(attempt.status, 'completed');
  assert.deepEqual(attempt.activity, [{ phase: 'tool', at: 1700000000000, status: 'start',
    tool: { name: 'Read', id: 'toolu_01' }, model: 'claude-opus-5', durationMs: 12 }]);
  assert.equal(attempt.phase, 'tool');
  const stored = fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
  for (const secret of ['THE SECRET PROMPT', 'THE SECRET ANSWER', 'THE SECRET OUTPUT', 'file_path',
    'private.txt', 'rm -rf /', 'raw event']) {
    assert.equal(stored.includes(secret), false, `${secret} must never be persisted`);
  }
  await chat.close();
});

test('the chat-only summary, detail preview and parent linkage are allowlisted and scrubbed', async () => {
  const longDetail = `${'d'.repeat(2500)}`;
  const codex = interactive(options => {
    options.onTrajectory({ phase: 'tool', status: 'start', at: 1700000000000,
      tool: { name: 'commandExecution', id: 'c1' }, summary: 's'.repeat(500),
      detail: `Authorization: Bearer sk-abcdef0123456789abcdef\napi_key=supersecret\n${longDetail}`,
      parentId: 'th-parent' });
    // A non-string summary, an oversized/illegal parent token and an illegal detail are all dropped.
    options.onTrajectory({ phase: 'running', at: 1700000000001, summary: { text: 'no' },
      detail: 42, parentId: 'x'.repeat(400) });
    return { text: 'ok', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'go', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);

  const [toolEvent, extraEvent] = attempt.activity;
  assert.deepEqual(toolEvent.tool, { name: 'commandExecution', id: 'c1' });
  assert.equal(toolEvent.summary.length, 300);
  assert.equal(toolEvent.detail.length, 2000);
  assert.equal(toolEvent.detail.includes('supersecret'), false);
  assert.equal(toolEvent.detail.includes('sk-abcdef0123456789abcdef'), false);
  assert.match(toolEvent.detail, /\[redacted\]/);
  assert.equal(toolEvent.parentId, 'th-parent');
  // The malformed optional fields never reach the record.
  assert.deepEqual(extraEvent, { phase: 'running', at: 1700000000001 });
  const stored = fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
  assert.equal(stored.includes('supersecret'), false);
  await chat.close();
});

test('rate-limit billing evidence is allowlisted, kept as attempt.providerUsage and survives the ring', async () => {
  const codex = interactive(options => {
    options.onTrajectory({ phase: 'running', at: 1700000000000, summary: 'Using usage credits',
      providerUsage: { status: 'allowed_warning', limitType: 'five_hour', usageMode: 'credits',
        usedPercent: 87.5, resetsAt: 1893456000,
        // Raw SDK rate-limit keys must never reach the attempt or the store.
        canUserPurchaseCredits: true, errorCode: 'credits_required', overageDisabledReason: 'out_of_credits',
        hasChargeableSavedPaymentMethod: true, limitScope: 'group_pool', overageResetsAt: 111, surpassedThreshold: 0.9 } });
    // More than a full ring of later tool rows: the rate-limit row is evicted, but the attempt keeps
    // its newest providerUsage.
    for (let index = 0; index < 150; index += 1) {
      options.onTrajectory({ phase: 'tool', status: 'start', tool: { name: 'Read', id: `t${index}` },
        at: 1700000000001 + index });
    }
    return { text: 'done', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'go', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);

  assert.deepEqual(attempt.providerUsage, {
    status: 'allowed_warning', limitType: 'five_hour', usageMode: 'credits', usedPercent: 87.5, resetsAt: 1893456000,
  });
  assert.deepEqual(Object.keys(attempt.providerUsage).sort(),
    ['limitType', 'resetsAt', 'status', 'usageMode', 'usedPercent']);
  // The ring kept the newest 100 rows and dropped the oldest, which held the rate-limit row.
  assert.equal(attempt.activity.length, 100);
  assert.equal(attempt.activity.some(event => event.providerUsage), false,
    'the rate-limit row has scrolled out of the ring');
  const stored = fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
  for (const forbidden of ['canUserPurchaseCredits', 'credits_required', 'overageDisabledReason', 'out_of_credits',
    'hasChargeableSavedPaymentMethod', 'limitScope', 'group_pool', 'overageResetsAt', 'surpassedThreshold']) {
    assert.equal(stored.includes(forbidden), false, `${forbidden} must never be persisted`);
  }
  await chat.close();
});

test('a late rate-limit event after settlement never changes the stored providerUsage', async () => {
  let emit = null;
  const codex = interactive(options => {
    emit = options.onTrajectory;
    options.onTrajectory({ phase: 'running', at: 1700000000000, providerUsage: {
      status: 'allowed', limitType: 'seven_day', usageMode: 'included', overageInUse: false } });
    return { text: 'done', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'go', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const before = settled.messages.at(-1).trajectory.at(-1).providerUsage;
  assert.deepEqual(before, { status: 'allowed', limitType: 'seven_day', usageMode: 'included' });

  // The turn has settled: the adapter's onTrajectory closure ignores a later event, so the terminal
  // billing evidence can never be rewritten.
  emit({ phase: 'running', at: 1700000000900, providerUsage: {
    status: 'rejected', limitType: 'overage', usageMode: 'credits' } });
  const after = (await detail(chat, id)).body.session;
  assert.deepEqual(after.messages.at(-1).trajectory.at(-1).providerUsage, before);
  assert.equal(after.activeTurn, null);
  await chat.close();
});

test('a real codex adapter streams provider-normalized activity through the chat allowlist', async () => {
  const { runCodexInteractive } = require('../src/workers/cockpit-codex-interactive.cjs');
  // The chat validates a Codex native session id as a canonical UUID, so the fake must reuse one.
  const THREAD = '01a08df0-cc70-7ad1-8b5a-da26d4fbd424';
  const child = new EventEmitter();
  child.pid = 777;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = signal => { child.signalCode = signal || 'SIGTERM'; child.emit('exit', null, child.signalCode); return true; };
  child.stdin.setEncoding('utf8');
  const send = message => child.stdout.write(`${JSON.stringify(message)}\n`);
  let buffer = '';
  child.stdin.on('data', chunk => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') send({ id: message.id, result: {} });
      else if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: THREAD }, model: 'gpt-6-astra' } });
      else if (message.method === 'turn/start') {
        send({ id: message.id, result: { turn: { id: 'tu-1' } } });
        send({ method: 'turn/started', params: { threadId: THREAD, turn: { id: 'tu-1', status: 'inProgress' } } });
        send({ method: 'item/started', params: { threadId: THREAD, turnId: 'tu-1', startedAtMs: 1,
          item: { id: 'c1', type: 'commandExecution', command: 'rg -n token', cwd: '/x',
            commandActions: [{ type: 'search' }], status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId: THREAD, turnId: 'tu-1',
          item: { id: 'c1', type: 'commandExecution', command: 'rg -n token', cwd: '/x',
            commandActions: [{ type: 'search' }], status: 'completed', exitCode: 0, aggregatedOutput: '2 matches' } } });
        send({ method: 'item/agentMessage/delta', params: { threadId: THREAD, turnId: 'tu-1', itemId: 'm1', delta: 'done' } });
        send({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: 'tu-1', status: 'completed' } } });
      }
    }
  });
  const spawnFn = (command, args, options) => (command === 'taskkill' ? new EventEmitter() : child);
  const runner = options => runCodexInteractive({ ...options, spawnFn, timeoutMs: 2000 });
  const chat = makeChat({ interactiveRunners: { codex: runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'find token', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);

  assert.equal(attempt.status, 'completed');
  assert.ok(Array.isArray(attempt.activity), 'the live activity reached the saved attempt');
  assert.ok(attempt.activity.some(event => event.phase === 'tool' && event.tool && event.tool.name === 'commandExecution'));
  assert.ok(attempt.activity.some(event => event.phase === 'completed' && event.outcome === 'ok'));
  // The stored record carries only the allowlisted activity, never a raw provider frame or prompt.
  const stored = fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8');
  assert.equal(stored.includes('aggregatedOutput'), false);
  assert.equal(stored.includes('inProgress'), false);
  assert.equal(stored.includes('"params"'), false);
  await chat.close();
});

test('a hostile adapter cannot smuggle quoted, env-prefixed, JWT or private-key secrets through a preview', async () => {
  const codex = interactive(options => {
    options.onTrajectory({ phase: 'running', at: 1700000000000, detail: [
      '{"access_token":"json-secret-value"}',
      'ANTHROPIC_API_KEY=env-secret-value',
      'token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijkl',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'PRIVATEKEYBODY',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n') });
    return { text: 'ok', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'go', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const detail = settled.messages.at(-1).trajectory.at(-1).activity.find(event => event.detail).detail;
  for (const secret of ['json-secret-value', 'env-secret-value', 'eyJhbGciOiJIUzI1NiJ9', 'PRIVATEKEYBODY']) {
    assert.equal(detail.includes(secret), false, `${secret} must be redacted by the consumer too`);
  }
  assert.match(detail, /\[redacted\]/);
  await chat.close();
});

test('a throwing activity callback is swallowed and can never fail the turn', async () => {
  const codex = interactive(async options => {
    // A getter that throws is exactly the hazard a careless adapter hands a listener; the
    // callback must absorb it, because rejecting here would fail a turn that is otherwise fine.
    assert.doesNotThrow(() => options.onTrajectory({ get phase() { throw new Error('telemetry exploded'); } }));
    assert.doesNotThrow(() => options.onTrajectory({ phase: 'thinking', at: 1700000000000,
      tool: { get name() { throw new Error('tool exploded'); } } }));
    options.onTrajectory({ phase: 'running', at: 1700000000002 });
    return { text: 'still answered', model: options.model, kind: 'ok' };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'go', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  assert.equal(settled.messages.at(-1).content, 'still answered');
  const attempt = settled.messages.at(-1).trajectory.at(-1);
  assert.equal(attempt.status, 'completed');
  assert.deepEqual(attempt.activity.map(event => [event.phase, event.at]),
    [['thinking', 1700000000000], ['running', 1700000000002]]);
  await chat.close();
});

test('an adapter that publishes no activity keeps the legacy attempt shape', async () => {
  const codex = interactive(options => ({ text: 'plain', model: options.model, kind: 'ok' }));
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat, { mode: 'plan' })).body.session.id;
  await turn(chat, id, { text: 'plain', provider: 'codex', mode: 'plan' });
  const settled = await idle(chat, id);
  const attempt = settled.messages.at(-1).trajectory.at(-1);
  assert.deepEqual(Object.keys(attempt).sort(), ['durationMs', 'id', 'model', 'startedAt', 'status']);
  assert.equal(JSON.stringify(settled).includes('"activity"'), false);
  assert.equal(JSON.stringify(settled).includes('"phase"'), false);
  assert.equal(JSON.stringify(settled).includes('"lastProgressAt"'), false);
  await chat.close();
});


test('streamed progress is checkpointed before completion and restored after a restart', async () => {
  const codex = interactive(options => {
    options.onText('Saved response in progress.');
    options.onTrajectory({ phase: 'tool', tool: { name: 'read_file' }, status: 'start', at: Date.now() });
    return new Promise(() => {});
  });
  const stateRoot = tempDir();
  const chat = makeChat({ stateRoot, interactiveRunners: { codex: codex.runner } });
  const id = (await createSession(chat)).body.session.id;
  try {
    assert.equal((await turn(chat, id, { text: 'inspect', provider: 'codex', mode: 'plan' })).status, 202);
    await waitFor(chat, id, body => body.partialText === 'Saved response in progress.');
    // Read the actual checkpoint before close() can persist anything itself.
    await new Promise(resolve => setTimeout(resolve, 1150));
    await chat.store.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(stateRoot, 'cockpit-chat.json'), 'utf8'));
    assert.equal(saved.sessions.find(s => s.id === id).activeTurn.partialText, 'Saved response in progress.');
    assert.equal(saved.sessions.find(s => s.id === id).activeTurn.trajectory.at(-1).activity.at(-1).tool.name, 'read_file');
  } finally { await chat.close(); }
  codex.seen[0].onText(' LATE OUTPUT MUST NOT APPEAR');
  const reopened = makeChat({ stateRoot, interactiveRunners: { codex: codex.runner } });
  try {
    const restored = (await detail(reopened, id)).body.session;
    assert.equal(restored.activeTurn, null);
    assert.equal(restored.messages.at(-1).content, 'Saved response in progress.');
    assert.equal(restored.messages.at(-1).trajectory.at(-1).status, 'interrupted');
    assert.equal(codex.seen.length, 1, 'restart must never replay a potentially mutating turn');
  } finally { await reopened.close(); }
});

test('creating and completing another conversation leaves the first running turn intact', async () => {
  let finishFirst;
  const codex = interactive(options => {
    if (!finishFirst) return new Promise(resolve => { finishFirst = () => resolve({ text: 'First complete', kind: 'ok', model: options.model }); });
    return { text: 'Second complete', kind: 'ok', model: options.model };
  });
  const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
  try {
    const first = (await createSession(chat)).body.session.id;
    await turn(chat, first, { text: 'first', provider: 'codex', mode: 'plan' });
    await waitFor(chat, first, body => body.session.activeTurn && !!finishFirst);
    const second = (await createSession(chat)).body.session.id;
    assert.notEqual(second, first);
    assert.equal((await turn(chat, second, { text: 'second', provider: 'codex', mode: 'plan' })).status, 202);
    assert.equal((await idle(chat, second)).messages.at(-1).content, 'Second complete');
    assert.ok((await detail(chat, first)).body.session.activeTurn);
    finishFirst();
    assert.equal((await idle(chat, first)).messages.at(-1).content, 'First complete');
  } finally { await chat.close(); }
});


test('broker accepts only a declared Codex session grant, preserves its preview and prevents replay', async () => {
  for (const offered of [false, true]) {
    const requestedAccess = JSON.stringify({ fileSystem: { write: Array.from({length: 8}, (_, i) => '/fixture/' + 'long-folder-name-'.repeat(5) + i) } });
    const codex = interactive(async options => {
      const answer = await options.onInteraction({ kind: 'approval', action: 'permissions',
        details: { canAllowSession: offered, requestedAccess } });
      return { kind: 'ok', text: answer.decision, model: options.model };
    });
    const chat = makeChat({ interactiveRunners: { codex: codex.runner } });
    const id = (await createSession(chat, { mode: 'build' })).body.session.id;
    await turn(chat, id, { text: 'use the approved fixture', provider: 'codex', mode: 'build' });
    const record = (await pending(chat, id)).pendingInteractions[0];
    assert.equal(record.details.requestedAccess, requestedAccess);
    const submit = decision => call(chat, { method: 'POST', path: `${BASE}/${id}/interactions/${record.id}`, body: { decision } });
    assert.equal((await submit('allow_session')).status, offered ? 200 : 400);
    if (!offered) await submit('deny');
    assert.equal((await idle(chat, id)).messages.at(-1).content, offered ? 'allow_session' : 'deny');
    assert.equal((await submit('allow_session')).body.error.code, 'interaction_stale');
    await chat.close();
  }
});
