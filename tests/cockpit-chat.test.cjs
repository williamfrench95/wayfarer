'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'test-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-chat-'));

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

function fakeChild(script) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.prompt = '';
  child.stdin.on('data', chunk => { child.stdin.prompt += chunk.toString('utf8'); });
  child.kill = () => {
    child.killed = true;
    setImmediate(() => child.emit('close', null, 'SIGKILL'));
    return true;
  };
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
    runners: { spawn, findCli: kind => (['codex', 'claude', 'agy'].includes(kind) ? `${kind}.exe` : null), ...extra },
  };
}

const emitJson = (child, value) => { child.stdout.write(`${JSON.stringify(value)}\n`); };
const finish = (child, code) => setImmediate(() => { child.stdout.end(); child.emit('close', code); });

/** A DSH adapter double: readiness and write capability are explicit, never inferred. */
function dshRunner({ available = true, writeCapable = false, run } = {}) {
  const adapter = props => (run ? run(props) : Promise.resolve({ text: 'dsh answer', status: 'succeeded' }));
  adapter.available = () => available === true;
  adapter.writeCapable = writeCapable === true;
  adapter.capabilities = { write: writeCapable === true };
  adapter.close = () => Promise.resolve();
  return adapter;
}

function codexSuccess(child, args) {
  emitJson(child, { type: 'thread.started' });
  emitJson(child, { id: 'resp-codex-1', type: 'item.completed', item: { type: 'agent_message', text: 'Hello from Codex' } });
  emitJson(child, { type: 'turn.completed', model: args[args.indexOf('--model') + 1], usage: { input_tokens: 12, output_tokens: 4, cached_tokens: 3 } });
  finish(child, 0);
}

/** A Claude run that reports whatever model it is told to claim. */
function claudeSays(model, text = 'Hello from Claude') {
  return child => {
    emitJson(child, { type: 'system', subtype: 'init', model });
    emitJson(child, { type: 'assistant', message: { id: 'msg-claude-1', model, content: [{ type: 'text', text }] } });
    emitJson(child, { type: 'result', subtype: 'success', result: text, usage: { input_tokens: 20, output_tokens: 6, cache_read_input_tokens: 2 } });
    finish(child, 0);
  };
}

/** The real CLI honours --model and reports the model it ran, so this double does too. */
function claudeSuccess(child, args) {
  claudeSays(args[args.indexOf('--model') + 1])(child);
  finish(child, 0);
}

const failure = message => child => {
  emitJson(child, { type: 'error', error: { message } });
  finish(child, 1);
};

async function waitIdle(chat, id) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const result = await call(chat, { path: `${BASE}/${id}` });
    if (result.body.session.activeTurn === null) return result.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('turn did not settle');
}

const session = (chat, options = {}) => call(chat, { ...options, method: 'POST', path: BASE });

function makeChat(runners, extra = {}) {
  const stateRoot = extra.stateRoot || tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: extra.worktree || stateRoot, authorize, runners, ...extra.options });
  chat.stateRoot = stateRoot;
  return chat;
}

test('nonce: every read needs the dashboard token, every write needs the same-origin token', async () => {
  const chat = makeChat();
  assert.equal((await call(chat, { token: null })).status, 403);
  assert.equal((await call(chat, { origin: 'http://evil.test' })).status, 403);
  assert.equal((await call(chat, { method: 'POST', path: BASE, origin: null })).status, 403);
  assert.equal((await call(chat, { method: 'POST', path: BASE, origin: 'http://evil.test' })).status, 403);
  assert.equal((await call(chat)).status, 200);
  assert.equal((await call(chat, { method: 'POST', path: BASE })).status, 200);
  await chat.close();
});

test('an unreadable or corrupt history refuses to start and is left byte-for-byte unchanged', async t => {
  const healthy = makeChat();
  await session(healthy);
  await healthy.close();
  const saved = fs.readFileSync(path.join(healthy.stateRoot, 'cockpit-chat.json'), 'utf8');
  assert.equal(JSON.parse(saved).sessions.length, 1);

  for (const [name, bytes] of [['truncated', saved.slice(0, -20)], ['empty', ''], ['null', 'null'],
    ['sessions missing', '{"version":1}'], ['sessions malformed', '{"sessions":{}}'],
    ['projects malformed', '{"sessions":[],"projects":{}}']]) {
    await t.test(name, () => {
      const stateRoot = tempDir();
      const file = path.join(stateRoot, 'cockpit-chat.json');
      fs.writeFileSync(file, bytes);
      assert.throws(() => makeChat(undefined, { stateRoot }),
        error => error.code === 'chat_store_corrupt' && error.message.includes(file));
      assert.equal(fs.readFileSync(file, 'utf8'), bytes);
      assert.deepEqual(fs.readdirSync(stateRoot), ['cockpit-chat.json'], 'nothing else was started or written');
    });
  }
  await t.test('unreadable', () => {
    const stateRoot = tempDir();
    fs.mkdirSync(path.join(stateRoot, 'cockpit-chat.json')); // a read fault that is not ENOENT on every platform
    assert.throws(() => makeChat(undefined, { stateRoot }), { code: 'chat_store_unreadable' });
  });
  await t.test('a store from before projects existed still loads', async () => {
    const stateRoot = tempDir();
    const { projects, ...legacy } = JSON.parse(saved);
    assert.deepEqual(projects, []);
    fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify(legacy));
    const chat = makeChat(undefined, { stateRoot });
    assert.equal((await call(chat)).body.sessions.length, 1);
    await chat.close();
  });
});

test('without an injected authorize callback every request is refused', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot });
  const result = await call(chat, {});
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, 'chat_not_configured');
  await chat.close();
});

// The per-provider Build facts the console derives its labels from (docs/PERMISSIONS.md).
const expectedBuild = ({ codex, claude, dsh }) => ({
  codex: { available: codex, boundary: 'native-sandbox', approvals: 'relayed', sessionRules: true },
  claude: { available: claude, boundary: process.platform === 'win32' ? 'harness-permissions' : 'native-sandbox', approvals: 'relayed', sessionRules: true,
    note: process.platform === 'win32' ? 'No OS sandbox on this host: scoped edits auto-allowed inside write roots, shell and out-of-scope edits ask.' : null },
  dsh: { available: dsh, boundary: 'git-worktree', approvals: 'none', note: 'Edits only inside its linked git worktree; no filesystem or network containment.' },
  agy: { available: false, boundary: 'none', approvals: 'none', reason: 'research-only' },
  deepseek: { available: false, boundary: 'none', approvals: 'none', reason: 'text-only' },
});
const PUBLISHED_MODELS = Object.fromEntries(Object.entries(require('../src/chat/cockpit-models.cjs').CATALOG)
  .map(([key, entry]) => [key, entry.models]));

test('capabilities report only actually installed or injected runners', async () => {
  const bare = createCockpitChat({ stateRoot: tempDir(), worktree: tempDir(), authorize, runners: { findCli: () => null } });
  assert.deepEqual((await call(bare, {})).body.capabilities,
    { projectExecution: true, models: PUBLISHED_MODELS, codex: false, claude: false, deepseek: !!process.env.DEEPSEEK_API_KEY, deepseekMode: 'text-only', agy: false, dsh: false,
      dshWriteCapable: false, executionProfile: 'restricted',
      localImplementation: { available: false, provider: 'dsh', scope: 'selected-worktree', tool: 'dsh_implement' },
      // The bare mount still loads the per-workspace DSH factory; with a key present it can build somewhere.
      build: expectedBuild({ codex: false, claude: false, dsh: !!process.env.DEEPSEEK_API_KEY }) });
  await bare.close();

  const wired = runner(codexSuccess, { dsh: async () => ({ text: 'x' }) });
  const chat = makeChat(wired.runners);
  assert.deepEqual((await call(chat, {})).body.capabilities,
    { projectExecution: true, models: PUBLISHED_MODELS, codex: true, claude: true, deepseek: !!process.env.DEEPSEEK_API_KEY, deepseekMode: 'text-only', agy: true, dsh: true,
      dshWriteCapable: false, executionProfile: 'restricted',
      localImplementation: { available: false, provider: 'dsh', scope: 'selected-worktree', tool: 'dsh_implement' },
      // Restricted profile: no interactive Build for the frontiers; the injected DSH has no write capability.
      build: expectedBuild({ codex: false, claude: false, dsh: false }) });
  await chat.close();
});

test('a turn answers 202 at once, then settles as one assistant message with an attempt trajectory', async () => {
  const wired = runner(codexSuccess);
  const chat = makeChat(wired.runners);
  const created = (await session(chat)).body.session;
  assert.deepEqual(created, { id: created.id, title: 'New chat', messages: [], activeTurn: null });

  const accepted = await call(chat, { method: 'POST', path: `${BASE}/${created.id}/turns`, body: { text: 'Ping', provider: 'codex' } });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.sessionId, created.id);
  assert.match(accepted.body.turnId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const settled = await waitIdle(chat, created.id);
  assert.equal(settled.title, 'Ping');
  assert.deepEqual(settled.messages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual(Object.keys(settled.messages[0]).sort(), ['content', 'createdAt', 'id', 'model', 'provider', 'role', 'trajectory']);
  const assistant = settled.messages[1];
  assert.equal(assistant.content, 'Hello from Codex');
  assert.equal(assistant.provider, 'codex');
  assert.equal(assistant.model, 'gpt-6-astra');
  assert.deepEqual(Object.keys(assistant.trajectory[0]).sort(), ['durationMs', 'id', 'model', 'startedAt', 'status']);
  assert.equal(assistant.trajectory[0].status, 'completed');
  assert.ok(assistant.trajectory[0].durationMs >= 0);

  const args = wired.calls[0].args;
  assert.deepEqual(args.slice(0, 5), ['--ask-for-approval', 'never', 'exec', '-', '--model']);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(args.includes('--ephemeral') && args.includes('--json'));
  assert.equal(wired.calls[0].options.cwd, chat.stateRoot);
  const sentPrompt = wired.calls[0].child.stdin.prompt;
  assert.ok(sentPrompt.startsWith('Do not spawn, delegate to, or invoke any other agent'));
  assert.ok(sentPrompt.endsWith('User: Ping'));
  await chat.close();
});

test('history survives a restart; a branch forks a new session and clear starts a new history', async () => {
  const stateRoot = tempDir();
  const first = makeChat(runner(codexSuccess).runners, { stateRoot });
  const created = (await session(first)).body.session;
  await call(first, { method: 'POST', path: `${BASE}/${created.id}/turns`, body: { text: 'First' } });
  const afterFirst = await waitIdle(first, created.id);
  await call(first, { method: 'POST', path: `${BASE}/${created.id}/turns`, body: { text: 'Second' } });
  await waitIdle(first, created.id);
  await first.close();
  assert.ok(fs.existsSync(path.join(stateRoot, 'cockpit-chat.json')));

  const second = makeChat(runner(codexSuccess).runners, { stateRoot });
  const restored = (await call(second, { path: `${BASE}/${created.id}` })).body.session;
  assert.equal(restored.messages.length, 4);
  assert.equal((await call(second, { path: `${BASE}/${created.id}?limit=2` })).body.session.messages.length, 2);
  assert.equal((await call(second, { path: `${BASE}/${created.id}?limit=0` })).status, 400);
  assert.equal((await call(second, { path: `${BASE}/${created.id}?limit=nope` })).status, 400);
  const listed = (await call(second, {})).body.sessions;
  assert.deepEqual([listed.length, listed[0].id, listed[0].title, Object.keys(listed[0]).sort()],
    [1, created.id, 'First', ['id', 'title', 'updatedAt']]);
  assert.equal(typeof listed[0].updatedAt, 'number');

  const branched = await call(second, { method: 'POST', path: `${BASE}/${created.id}/branch`, body: { messageId: afterFirst.messages[0].id } });
  assert.equal(branched.status, 200);
  const forked = branched.body.session;
  assert.notEqual(forked.id, created.id);
  assert.match(forked.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(forked.title, 'First');
  assert.deepEqual(forked.messages.map(message => message.content), ['First']);
  assert.equal((await call(second, { method: 'POST', path: `${BASE}/${created.id}/branch`, body: { messageId: 'not-a-message' } })).status, 404);

  // The source session keeps every message: branching never truncates the history it came from.
  const intact = (await call(second, { path: `${BASE}/${created.id}` })).body.session;
  assert.deepEqual(intact.messages.map(message => message.content),
    ['First', 'Hello from Codex', 'Second', 'Hello from Codex']);
  assert.deepEqual((await call(second, {})).body.sessions.map(entry => entry.id).sort(), [created.id, forked.id].sort());
  await second.close();

  // The fork is a durable session of its own, and the source still clears independently.
  const third = makeChat(runner(codexSuccess).runners, { stateRoot });
  assert.deepEqual((await call(third, { path: `${BASE}/${forked.id}` })).body.session.messages.map(message => message.content), ['First']);
  const cleared = await call(third, { method: 'POST', path: `${BASE}/${created.id}/clear`, body: {} });
  assert.deepEqual(cleared.body.session, { id: created.id, title: 'New chat', messages: [], activeTurn: null });
  assert.deepEqual((await call(third, { path: `${BASE}/${forked.id}` })).body.session.messages.map(message => message.content), ['First']);
  await third.close();
});

test('one turn per session and at most two running turns', async () => {
  const wired = runner(() => {});
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  const a = (await session(chat)).body.session.id;
  const b = (await session(chat)).body.session.id;
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${a}/turns`, body: { text: 'a' } })).status, 202);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${a}/turns`, body: { text: 'b' } })).status, 409);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${b}/turns`, body: { text: 'c' } })).status, 202);
  const third = await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'd' } });
  assert.deepEqual([third.status, third.body.error.code], [409, 'chat_busy']);
  assert.equal(chat.isBusy(), true);
  assert.equal((await call(chat, { method: 'POST', path: `${BASE}/${a}/clear`, body: {} })).status, 409);
  await chat.close();
  assert.equal(chat.isBusy(), false);
  assert.equal(wired.calls.every(entry => entry.child.killed), true);
});

test('unknown providers, models, effort levels and unsupported edits fail explicitly', async () => {
  const wired = runner(codexSuccess, { deepseek: async () => ({ text: 'ok' }), dsh: async () => ({ text: 'ok' }) });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  const turn = body => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
  const code = async body => (await turn(body)).body.error?.code;

  assert.equal(await code({ text: 'x', provider: 'gemini' }), 'provider_unknown');
  assert.equal(await code({ text: 'x', provider: 'codex', model: 'gpt-9-made-up' }), 'model_unavailable');
  assert.equal(await code({ text: 'x', provider: 'claude', model: 'gpt-6-astra' }), 'model_unavailable');
  assert.equal(await code({ text: 'x', provider: 'claude', model: 'claude-opus-4-8' }), 'model_unavailable');
  assert.equal(await code({ text: 'x', provider: 'codex', effort: 'extreme' }), 'effort_unknown');
  assert.equal(await code({ text: 'x', provider: 'auto', model: 'claude-opus-9' }), 'model_unavailable');
  assert.equal(await code({ text: 'x', provider: 'claude', allowEdits: true }), 'edits_unsupported');
  assert.equal(await code({ text: 'x', provider: 'dsh', allowEdits: true }), 'edits_unsupported');
  assert.equal(await code({ text: 'x', provider: 'dsh' }), undefined);
  assert.equal(await code({ text: 'x', provider: 'agy', model: 'gemini-4-carbon-xhigh' }), 'model_unavailable');
  assert.equal(await code({ text: '' }), 'text_required');
  await waitIdle(chat, id);
  await chat.close();
});

test('manual edit requests are rejected for every role and never reach a CLI', async () => {
  const wired = runner(codexSuccess, { deepseek: async () => ({ text: 'ok' }),
    dsh: dshRunner({ available: true, writeCapable: false }) });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  const turn = body => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
  const refused = [];
  for (const provider of ['codex', 'claude', 'deepseek', 'agy', 'dsh']) {
    const result = await turn({ text: 'edit', provider, allowEdits: true });
    refused.push([provider, result.status, result.body.error?.code]);
  }
  assert.deepEqual(refused, [['codex', 409, 'edits_unsupported'], ['claude', 409, 'edits_unsupported'],
    ['deepseek', 409, 'edits_unsupported'], ['agy', 409, 'edits_unsupported'], ['dsh', 409, 'edits_unsupported']]);
  // Auto + edits is the single path to the writer, and a worker without verified write capability is refused.
  const auto = await turn({ text: 'edit', provider: 'auto', allowEdits: true });
  assert.deepEqual([auto.status, auto.body.error.code], [409, 'edits_unsupported']);
  assert.equal(wired.calls.length, 0); // no CLI was spawned and no lease was taken
  assert.equal(chat.isBusy(), false);
  assert.deepEqual((await call(chat, { path: `${BASE}/${id}` })).body.session.messages, []);

  // A plain Codex turn keeps its read-only sandbox inside the fixed worktree.
  await turn({ text: 'read', provider: 'codex' });
  await waitIdle(chat, id);
  const args = wired.calls[0].args;
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args.some(arg => /bypass|dangerous|full-auto/.test(arg)), false);
  assert.equal(wired.calls[0].options.cwd, stateOf(chat));
  assert.equal(wired.calls[0].options.shell, false);
  await chat.close();
});

const stateOf = chat => chat.stateRoot;

test('a quota failure on an unpinned auto turn hands the job to DSH and never retries auth or model failures', async () => {
  const seen = [];
  const quota = runner(failure('429 rate limit exceeded'), { dsh: async () => ({ text: 'dsh answer', status: 'succeeded' }) });
  const chat = makeChat(quota.runners, { options: { onUsage: entry => seen.push(entry) } });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Review', provider: 'auto' } });
  const settled = await waitIdle(chat, id);
  assert.equal(quota.calls.length, 1); // the CLI ran once; DSH is an in-process adapter
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.content, 'dsh answer');
  assert.deepEqual([assistant.provider, assistant.model], ['dsh', 'deepseek-flash']);
  assert.deepEqual(assistant.trajectory.map(entry => [entry.model, entry.status]), [['gpt-6-astra', 'error'], ['deepseek-flash', 'completed']]);
  assert.ok(assistant.trajectory.every(entry => typeof entry.id === 'string' && entry.durationMs >= 0));
  assert.equal(seen.length, 0); // DSH usage arrives through its JSONL collector, not onUsage

  // Direct Flash is a different provider and keeps reporting usage through the same hook.
  const flash = runner(codexSuccess, { deepseek: async () => ({ text: 'flash answer', usage: { input_tokens: 5, output_tokens: 2 } }) });
  const other = makeChat(flash.runners, { options: { onUsage: entry => seen.push(entry) } });
  const flashId = (await session(other)).body.session.id;
  await call(other, { method: 'POST', path: `${BASE}/${flashId}/turns`, body: { text: 'Flash please', provider: 'deepseek' } });
  const flashed = await waitIdle(other, flashId);
  assert.equal(flashed.messages.at(-1).content, 'flash answer');
  assert.deepEqual(seen.map(entry => entry.value.model), ['deepseek-flash']);

  for (const message of ['401 unauthorized', 'invalid model gpt-6-astra', 'permission denied for /etc']) {
    const strict = runner(failure(message));
    const other = makeChat(strict.runners);
    const sessionId = (await session(other)).body.session.id;
    await call(other, { method: 'POST', path: `${BASE}/${sessionId}/turns`, body: { text: 'Review', provider: 'auto' } });
    const failed = await waitIdle(other, sessionId);
    assert.equal(strict.calls.length, 1, message);
    assert.deepEqual(failed.messages.at(-1).trajectory.map(entry => entry.status), ['error']);
    await other.close();
  }
  await chat.close();
  await other.close();
});

test('a saturated main Codex window routes auto turns to a ready DSH worker and pauses without one', async () => {
  const now = Date.now();
  const limits = [{ id: 'codex', at: now, primary: { usedPercent: 85, resetsAt: Math.floor((now + 3600000) / 1000) } }];
  const resources = () => ({ codex: { limits } });
  const wired = runner(claudeSuccess, { dsh: dshRunner({ available: true }) });
  const chat = makeChat(wired.runners, { options: { getResources: resources } });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Anything left?', provider: 'auto' } });
  const settled = await waitIdle(chat, id);
  // Pressure at 85% with a ready worker is a DSH job: the primaries are neither called nor swapped.
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).model], ['dsh', 'deepseek-flash']);
  assert.equal(settled.messages.at(-1).content, 'dsh answer');
  assert.equal(wired.calls.length, 0);

  // An explicit model on an auto turn never pins the provider away from the pressure decision.
  const pinnedId = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${pinnedId}/turns`, body: { text: 'Anything left?', provider: 'auto', model: 'gpt-6-astra' } });
  const pinned = await waitIdle(chat, pinnedId);
  assert.deepEqual([pinned.messages.at(-1).provider, pinned.messages.at(-1).model], ['dsh', 'deepseek-flash']);
  assert.equal(wired.calls.length, 0);
  await chat.close();
  const stored = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
  const storedFirst = stored.sessions.find(entry => entry.id === id).messages.at(-1);
  assert.deepEqual([storedFirst.content, storedFirst.requested], ['dsh answer', { provider: 'auto', model: null }]);

  // The same pressure with no ready worker pauses the job instead of silently switching primary.
  // No DSH and no AGY: with the research agent as the last resort, only a deployment without it pauses.
  const cold = makeChat(runner(claudeSuccess, { dsh: null, findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null) }).runners, { options: { getResources: resources } });
  const coldId = (await session(cold)).body.session.id;
  const paused = await call(cold, { method: 'POST', path: `${BASE}/${coldId}/turns`, body: { text: 'Anything left?', provider: 'auto' } });
  assert.deepEqual([paused.status, paused.body.error.code], [409, 'dispatch_paused']);
  assert.match(paused.body.error.message, /dsh_unavailable/);
  assert.equal(cold.isBusy(), false);
  await cold.close();
});

test('a timeout kills only the owned child and records a timeout attempt', async () => {
  const wired = runner(() => {});
  const timers = { setTimeout: callback => { setImmediate(callback); return 1; }, clearTimeout: () => {} };
  const chat = makeChat(wired.runners, { options: { timers } });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'slow', provider: 'codex' } });
  const settled = await waitIdle(chat, id);
  assert.equal(wired.calls[0].child.killed, true);
  assert.deepEqual(settled.messages.at(-1).trajectory.map(entry => entry.status), ['timeout']);
  assert.equal(settled.messages.at(-1).content, '');
  await chat.close();
});

test('a persisted running turn is marked interrupted after a restart, never invented output', async () => {
  const stateRoot = tempDir();
  const wired = runner(() => {});
  const chat = makeChat(wired.runners, { stateRoot });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'long', provider: 'codex' } });
  await chat.close();

  const reloaded = makeChat(runner(codexSuccess).runners, { stateRoot });
  const settled = (await call(reloaded, { path: `${BASE}/${id}` })).body.session;
  assert.equal(settled.activeTurn, null);
  assert.deepEqual(settled.messages.map(message => message.role), ['user', 'assistant']);
  assert.equal(settled.messages[1].content, '');
  assert.deepEqual(settled.messages[1].trajectory.map(entry => entry.status), ['interrupted']);
  await reloaded.close();
});

test('bounded body, bounded text, unknown routes and wrong methods fail explicitly', async () => {
  const chat = makeChat();
  const big = await call(chat, { method: 'POST', path: BASE, body: { pad: 'x'.repeat(70000) } });
  assert.deepEqual([big.status, big.body.error.code], [413, 'body_too_large']);
  const id = (await session(chat)).body.session.id;
  const long = await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'y'.repeat(20000) } });
  assert.deepEqual([long.status, long.body.error.code], [413, 'text_too_large']);
  assert.equal((await call(chat, { path: '/dashboard/api/chat/nope' })).status, 404);
  assert.equal((await call(chat, { path: `${BASE}/00000000-0000-0000-0000-000000000000` })).status, 404);
  assert.equal((await call(chat, { path: `${BASE}/${id}/turns` })).status, 405);
  assert.equal((await call(chat, { method: 'POST', path: '/dashboard/api/chat/sessions', body: '{oops' })).status, 400);
  await chat.close();
});

test('usage is reported once per real provider response with cache counters and the response id', async () => {
  const seen = [];
  const wired = runner(codexSuccess);
  const chat = makeChat(wired.runners, { options: { onUsage: entry => seen.push(entry) } });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Ping' } });
  await waitIdle(chat, id);
  assert.deepEqual(seen, [{ id: 'resp-codex-1', at: seen[0].at, value: { model: 'gpt-6-astra', usage: { input_tokens: 12, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } } } }]);
  assert.equal(typeof seen[0].at, 'number');
  assert.equal(JSON.stringify(seen).includes('Ping'), false);

  const empty = runner(failure('boom'));
  const strict = makeChat(empty.runners, { options: { onUsage: entry => seen.push(entry) } });
  const other = (await session(strict)).body.session.id;
  await call(strict, { method: 'POST', path: `${BASE}/${other}/turns`, body: { text: 'Ping' } });
  await waitIdle(strict, other);
  assert.equal(seen.length, 1);
  await chat.close();
  await strict.close();
});

// Every byte boundary inside "é" (2), "—" (3) and "🎼" (4) falls between two chunks somewhere below.
const MULTIBYTE = 'é—🎼 done';
const byteByByte = (stream, value) => { for (const byte of Buffer.from(value)) stream.write(Buffer.from([byte])); };

test('multi-byte text split across output chunks reaches the transcript intact', async t => {
  const replies = {
    codex: child => {
      byteByByte(child.stdout, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: MULTIBYTE } }) + '\n');
      finish(child, 0);
    },
    agy: child => {
      byteByByte(child.stdout, JSON.stringify({ conversation_id: 'agy-split', status: 'SUCCESS', result: MULTIBYTE }));
      finish(child, 0);
    },
  };
  for (const [provider, reply] of Object.entries(replies)) {
    await t.test(provider, async () => {
      const chat = makeChat(runner(reply).runners);
      const id = (await session(chat)).body.session.id;
      await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Ping', provider } });
      assert.equal((await waitIdle(chat, id)).messages.at(-1).content, MULTIBYTE);
      await chat.close();
    });
  }
  await t.test('deepseek', async st => {
    const key = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = 'test-key-never-sent';
    st.after(() => { if (key === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = key; });
    st.mock.method(https, 'request', (url, options, onResponse) => {
      const request = new EventEmitter();
      request.setTimeout = () => request;
      request.destroy = () => {};
      request.end = () => {
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        onResponse(response);
        byteByByte(response, `data: ${JSON.stringify({ choices: [{ delta: { content: MULTIBYTE } }] })}\n\n`);
        response.end('data: [DONE]\n\n');
      };
      return request;
    });
    const chat = makeChat({});
    const id = (await session(chat)).body.session.id;
    await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Ping', provider: 'deepseek' } });
    assert.equal((await waitIdle(chat, id)).messages.at(-1).content, MULTIBYTE);
    await chat.close();
  });
});

test('the AGY adapter runs the installed exe in the isolated research worktree and parses real usage', async () => {
  const wired = runner(child => {
    child.stdout.write(JSON.stringify({ conversation_id: 'agy-conv-9', status: 'SUCCESS', result: 'Cited findings',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, total_tokens: 177, thinking_tokens: 57 } }));
    finish(child, 0);
  });
  const seen = [];
  const chat = makeChat(wired.runners, { options: { onUsage: entry => seen.push(entry) } });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Research the topic', provider: 'agy' } });
  const settled = await waitIdle(chat, id);
  const args = wired.calls[0].args;
  assert.equal(args[0], '--print');
  assert.ok(args[1].includes('Research the topic') && args[1].includes('User query:'));
  assert.ok(args.includes('--sandbox') && args.includes('--disable-slash-commands'));
  assert.deepEqual(args.slice(-4), ['--output-format', 'json', '--print-timeout', '30m']);
  assert.equal(wired.calls[0].options.cwd, path.join(chat.stateRoot, '.handoff-runtime', 'research'));
  assert.equal(wired.calls[0].child.stdin.prompt, '');
  assert.equal(settled.messages.at(-1).content, 'Cited findings');
  assert.equal(settled.messages.at(-1).trajectory[0].model, 'gemini-4-neon-medium');
  assert.deepEqual(seen[0].value.usage, { input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, total_tokens: 177, thinking_tokens: 57 });
  assert.equal(seen[0].provider, 'agy');
  assert.equal(seen[0].value.conversation_id, 'agy-conv-9');
  assert.equal(seen[0].id, 'agy-conv-9');

  const silent = runner(child => { child.stdout.write(JSON.stringify({ conversation_id: 'agy-conv-10', status: 'SUCCESS', result: '' })); finish(child, 0); });
  const second = makeChat(silent.runners);
  const other = (await session(second)).body.session.id;
  await call(second, { method: 'POST', path: `${BASE}/${other}/turns`, body: { text: 'Research', provider: 'agy' } });
  const empty = await waitIdle(second, other);
  assert.equal(empty.messages.at(-1).content, '');
  assert.deepEqual(empty.messages.at(-1).trajectory.map(entry => entry.status), ['error']);
  await chat.close();
  await second.close();
});

test('auto routes only explicit leading commands and records the routing reason', async () => {
  const wired = runner((child, args) => (args.includes('--ask-for-approval') ? codexSuccess(child, args) : claudeSuccess(child, args)),
    { deepseek: async () => ({ text: 'flash answer' }) });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  const turn = text => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text, provider: 'auto' } });

  await turn('spawn Opus and summarise the diff');
  const afterOpus = await waitIdle(chat, id);
  assert.deepEqual([afterOpus.messages.at(-1).provider, afterOpus.messages.at(-1).model], ['claude', 'claude-opus-5-5']);
  await turn('Please spawn Astra later, but first read this file'); // not a leading command
  const afterProse = await waitIdle(chat, id);
  assert.deepEqual([afterProse.messages.at(-1).provider, afterProse.messages.at(-1).model], ['codex', 'gpt-6-astra']);
  const refusedFlash = await turn('ask Flash to rewrite the parser');
  assert.deepEqual([refusedFlash.status, refusedFlash.body.error.code], [409, 'capability_unsupported']);
  // "get Luna review" is a read-only review role on Codex Luna now that the catalog offers it.
  await turn('get Luna review of the diff');
  const afterLuna = await waitIdle(chat, id);
  assert.deepEqual([afterLuna.messages.at(-1).provider, afterLuna.messages.at(-1).model], ['codex', 'gpt-5.6-luna']);
  assert.equal(wired.calls.length, 3);
  await chat.close();

  const stored = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8')).sessions[0].messages;
  assert.deepEqual(stored.filter(message => message.role === 'assistant').map(message => message.routing),
    ['spawn Opus', null, 'get Luna review']);
  assert.deepEqual(stored.filter(message => message.role === 'assistant').map(message => message.requested),
    [{ provider: 'auto', model: 'claude-opus-5-5' }, { provider: 'auto', model: null }, { provider: 'auto', model: 'gpt-5.6-luna' }]);
});

test('a manual provider selection is never rerouted by an embedded command', async () => {
  const wired = runner((child, args) => (args.includes('--ask-for-approval') ? codexSuccess(child, args) : claudeSuccess(child, args)));
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'spawn Astra', provider: 'claude' } });
  const settled = await waitIdle(chat, id);
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).model], ['claude', 'claude-fable-5-2']);
  assert.ok(wired.calls[0].args.includes('claude-fable-5-2'));
  await chat.close();
});

test('injected worker hooks stay available and a protected worktree is refused', async () => {
  const wired = runner(codexSuccess, { dsh: async () => ({ text: 'dsh answer' }) });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Delegate', provider: 'dsh' } });
  assert.equal((await waitIdle(chat, id)).messages.at(-1).content, 'dsh answer');
  assert.equal(wired.calls.length, 0);
  await chat.close();

  const stateRoot = tempDir();
  const protectedRoot = tempDir();
  assert.throws(() => createCockpitChat({ stateRoot, worktree: protectedRoot, authorize, protectedRoots: [protectedRoot] }), /protected root/);
  assert.equal(createCockpitChat({ stateRoot, worktree: tempDir(), authorize, timeoutMs: 7200000 }).constructor.name, 'Object');
});

test('an auth failure that also mentions quota never falls back to the worker', async () => {
  const wired = runner(failure('401 unauthorized: quota exhausted'), { dsh: async () => ({ text: 'worker answer' }) });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Review', provider: 'auto' } });
  const settled = await waitIdle(chat, id);
  assert.equal(wired.calls.length, 1); // one attempt; an auth rejection is never retried on DSH
  const assistant = settled.messages.at(-1);
  assert.deepEqual(assistant.trajectory.map(entry => [entry.model, entry.status]), [['gpt-6-astra', 'error']]);
  assert.deepEqual([assistant.provider, assistant.content], ['codex', '']);
  await chat.close();
});

test('exit code 0 with no assistant text is an empty failure, never a completed turn', async () => {
  const wired = runner(child => { emitJson(child, { type: 'thread.started' }); finish(child, 0); });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Ping', provider: 'codex' } });
  const settled = await waitIdle(chat, id);
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.content, '');
  assert.deepEqual(assistant.trajectory.map(entry => entry.status), ['error']);
  assert.ok(assistant.trajectory.every(entry => entry.durationMs >= 0));
  // The empty result is a provider failure, not a persistence fault, and it is not rerouted.
  assert.deepEqual([assistant.provider, assistant.model], ['codex', 'gpt-6-astra']);
  assert.equal(chat.status().storeError, null);
  await chat.close();
});

test('a persistence failure is answered with a sanitized code and never leaks the state path', async () => {
  const base = tempDir();
  const sentinel = path.join(base, 'chat-store-sentinel');
  fs.writeFileSync(sentinel, 'a file where the state root should be');
  const wired = runner(codexSuccess, { dsh: null });
  const chat = makeChat(wired.runners, { stateRoot: sentinel, worktree: tempDir() });

  const refused = await session(chat);
  assert.deepEqual([refused.status, refused.body.error.code], [500, 'store_unavailable']);
  assert.equal(JSON.stringify(refused.body).includes('chat-store-sentinel'), false);
  assert.equal(JSON.stringify(refused.body).includes('ENOTDIR'), false);
  assert.ok(chat.status().storeError instanceof Error); // the raw fault stays inside the runtime
  assert.equal(fs.statSync(sentinel).isFile(), true); // the sentinel file is never replaced

  const listed = await call(chat);
  assert.equal(listed.status, 200);
  const id = listed.body.sessions[0].id;
  const detail = await call(chat, { path: `${BASE}/${id}` });
  assert.deepEqual([detail.status, detail.body.storeError], [200, 'store_unavailable']);
  assert.equal(JSON.stringify(detail.body).includes('chat-store-sentinel'), false);
  const cleared = await call(chat, { method: 'POST', path: `${BASE}/${id}/clear`, body: {} });
  assert.deepEqual([cleared.status, cleared.body.error.code], [500, 'store_unavailable']);
  await chat.close();
});

test('auto edit turns hold the writer lease on a write-capable DSH worker and refuse a second writer', async () => {
  const seen = [];
  let releaseEdit = null;
  const dsh = dshRunner({ available: true, writeCapable: true, run: props => new Promise(resolve => {
    seen.push(props);
    releaseEdit = () => resolve({ text: 'edited', status: 'succeeded' });
  }) });
  const wired = runner(codexSuccess, { dsh });
  const chat = makeChat(wired.runners);
  const first = (await session(chat)).body.session.id;
  const second = (await session(chat)).body.session.id;

  const started = await call(chat, { method: 'POST', path: `${BASE}/${first}/turns`,
    body: { text: 'apply the patch', provider: 'auto', allowEdits: true } });
  assert.equal(started.status, 202);
  assert.equal(chat.isBusy(), true);          // a held writer lease is busy before any output
  assert.equal(chat.status().writerBusy, true);
  const refused = await call(chat, { method: 'POST', path: `${BASE}/${second}/turns`,
    body: { text: 'also edit', provider: 'auto', allowEdits: true } });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'workspace_busy']);

  assert.equal(typeof releaseEdit, 'function');
  releaseEdit();
  const settled = await waitIdle(chat, first);
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).model], ['dsh', 'deepseek-flash']);
  assert.equal(settled.messages.at(-1).content, 'edited');
  assert.deepEqual([seen.length, seen[0].allowEdits, seen[0].worktree], [1, true, chat.stateRoot]);
  assert.equal(wired.calls.length, 0);        // an edit turn never reaches a read-only CLI
  await chat.close();
  assert.equal(chat.isBusy(), false);
  assert.equal(chat.status().writerBusy, false);
});

test('an unconfirmed teardown keeps the worktree busy and a late close still clears it', async () => {
  const timers = { setTimeout: callback => { setImmediate(callback); return 1; }, clearTimeout: () => {} };
  let lateClose = null;
  // The child acknowledges SIGKILL with nothing: no 'close' ever arrives on its own.
  const wired = runner(child => {
    child.kill = () => { child.killed = true; return true; };
    lateClose = () => child.emit('close', null, 'SIGKILL');
  });
  const chat = makeChat(wired.runners, { options: { timers } });
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'slow', provider: 'codex' } });
  await waitIdle(chat, id);
  assert.equal(wired.calls[0].child.killed, true);
  // No 'close' confirmed the teardown, so the worktree is not free even with no turn running.
  assert.equal(chat.isBusy(), true);
  assert.equal(chat.status().writerBusy, true);

  assert.equal(typeof lateClose, 'function');
  lateClose();
  await new Promise(resolve => setImmediate(resolve));
  // A close that lands after the grace still clears the pending teardown.
  assert.equal(chat.status().writerBusy, false);
  assert.equal(chat.isBusy(), false);
  await chat.close();
});

test('auto with a selected Claude model answers for Claude and balances to DSH under pressure', async () => {
  const wired = runner((child, args) => (args.includes('--ask-for-approval') ? codexSuccess(child, args) : claudeSuccess(child, args)),
    { dsh: dshRunner({ available: true }) });
  const now = Date.now();
  const healthy = makeChat(wired.runners);
  const id = (await session(healthy)).body.session.id;
  // The auto-balance control sits on a Claude model: the dispatcher answers for that model's primary.
  await call(healthy, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Anything left?', provider: 'auto', model: 'claude-fable-5-1' } });
  const settled = await waitIdle(healthy, id);
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).model], ['claude', 'claude-fable-5-1']);
  assert.equal(settled.messages.at(-1).content, 'Hello from Claude');
  assert.equal(wired.calls.length, 1);
  assert.ok(wired.calls[0].args.includes('claude-fable-5-1'));
  assert.equal((await call(healthy, { path: `${BASE}/${id}` })).body.storeError, null);

  // A leading command is more specific than the selected model and still wins.
  await call(healthy, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'spawn Astra and summarise', provider: 'auto', model: 'claude-fable-5-1' } });
  const routed = await waitIdle(healthy, id);
  assert.deepEqual([routed.messages.at(-1).provider, routed.messages.at(-1).model], ['codex', 'gpt-6-astra']);
  assert.equal(wired.calls.length, 2);
  await healthy.close();

  // A manual provider is still validated against its own catalogue and is never inferred or remapped.
  const manual = makeChat(wired.runners);
  const manualId = (await session(manual)).body.session.id;
  const rejected = await call(manual, { method: 'POST', path: `${BASE}/${manualId}/turns`, body: { text: 'x', provider: 'codex', model: 'claude-fable-5-1' } });
  assert.deepEqual([rejected.status, rejected.body.error.code], [400, 'model_unavailable']);
  await manual.close();

  // Fresh Claude pressure balances the same turn onto DSH, and the pinned model stays on record.
  const pressure = makeChat(wired.runners, { options: { getResources: () => ({ claude: { quota: { at: now,
    five_hour: { usedPercent: 85, resetsAt: Math.floor((now + 3600000) / 1000) } } } }) } });
  const pressureId = (await session(pressure)).body.session.id;
  await call(pressure, { method: 'POST', path: `${BASE}/${pressureId}/turns`, body: { text: 'Anything left?', provider: 'auto', model: 'claude-fable-5-1' } });
  const balanced = await waitIdle(pressure, pressureId);
  assert.deepEqual([balanced.messages.at(-1).provider, balanced.messages.at(-1).model], ['dsh', 'deepseek-flash']);
  await pressure.close();
  const storedTurn = JSON.parse(fs.readFileSync(path.join(pressure.stateRoot, 'cockpit-chat.json'), 'utf8'))
    .sessions.find(entry => entry.id === pressureId).messages.at(-1);
  assert.deepEqual([storedTurn.routing, storedTurn.requested],
    ['quota_pressure', { provider: 'auto', model: 'claude-fable-5-1' }]);
  assert.equal(wired.calls.length, 2); // no additional CLI attempt: the hand-off happened before dispatch
});

test('a Claude rate-limit advisory never fails a successful turn and the assistant model outranks modelUsage', async () => {
  // The real CLI shape: an advisory event, the assistant's own model, then a final result whose
  // modelUsage lists an auxiliary Haiku before the main Fable entry.
  const advisory = { rateLimitType: 'seven_day', utilization: 0.68, overage_included: 0.95,
    resetsAt: Math.floor(Date.now() / 1000) + 3600 };
  const wired = runner(child => {
    emitJson(child, { type: 'system', subtype: 'init', model: 'claude-fable-5-1' });
    emitJson(child, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', ...advisory } });
    emitJson(child, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', ...advisory } });
    emitJson(child, { type: 'assistant', message: { id: 'msg-fable', model: 'claude-fable-5-1', content: [{ type: 'text', text: 'FABLE_PONG' }] } });
    emitJson(child, { type: 'result', subtype: 'success', is_error: false, result: 'FABLE_PONG',
      modelUsage: { 'claude-haiku-4-5': { input_tokens: 3, output_tokens: 1 }, 'claude-fable-5-1': { input_tokens: 20, output_tokens: 6 } } });
    finish(child, 0);
  }, { dsh: async () => ({ text: 'dsh answer', status: 'succeeded' }) });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Ping', provider: 'auto', model: 'claude-fable-5-1' } });
  const settled = await waitIdle(chat, id);
  const assistant = settled.messages.at(-1);
  assert.equal(assistant.content, 'FABLE_PONG');
  assert.deepEqual([assistant.provider, assistant.model], ['claude', 'claude-fable-5-1']);
  assert.deepEqual(assistant.trajectory.map(entry => [entry.model, entry.status]), [['claude-fable-5-1', 'completed']]);
  assert.equal(wired.calls.length, 1); // an advisory is informational: no DSH hand-off, no retry
  await chat.close();
});

test('modelUsage is only a fallback: a single entry applies, an ambiguous one never guesses', async () => {
  const single = runner(child => {
    emitJson(child, { type: 'result', subtype: 'success', is_error: false, result: 'usage only',
      modelUsage: { 'claude-haiku-4-5': { input_tokens: 1, output_tokens: 2 } } });
    finish(child, 0);
  });
  const first = makeChat(single.runners);
  const firstId = (await session(first)).body.session.id;
  await call(first, { method: 'POST', path: `${BASE}/${firstId}/turns`, body: { text: 'Ping', provider: 'claude' } });
  const onlyUsage = await waitIdle(first, firstId);
  assert.deepEqual([onlyUsage.messages.at(-1).model, onlyUsage.messages.at(-1).content], ['claude-haiku-4-5', 'usage only']);
  await first.close();

  const ambiguous = runner(child => {
    emitJson(child, { type: 'result', subtype: 'success', is_error: false, result: 'two keys',
      modelUsage: { 'claude-haiku-4-5': { input_tokens: 1 }, 'claude-fable-5-1': { input_tokens: 2 } } });
    finish(child, 0);
  });
  const second = makeChat(ambiguous.runners);
  const secondId = (await session(second)).body.session.id;
  await call(second, { method: 'POST', path: `${BASE}/${secondId}/turns`, body: { text: 'Ping', provider: 'claude' } });
  const twoKeys = await waitIdle(second, secondId);
  assert.deepEqual([twoKeys.messages.at(-1).model, twoKeys.messages.at(-1).content], ['claude-fable-5-2', 'two keys']);
  await second.close();
});

test('a rejected Claude rate limit is a real failure and still hands an unpinned auto turn to DSH', async () => {
  const rejected = { rateLimitType: 'seven_day', utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 };
  const manual = runner(child => {
    emitJson(child, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...rejected } });
    finish(child, 0);
  });
  const chat = makeChat(manual.runners);
  const id = (await session(chat)).body.session.id;
  await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body: { text: 'Ping', provider: 'claude' } });
  const settled = await waitIdle(chat, id);
  assert.equal(settled.messages.at(-1).content, '');
  assert.deepEqual(settled.messages.at(-1).trajectory.map(entry => entry.status), ['error']);
  await chat.close();

  const auto = runner(child => {
    emitJson(child, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...rejected } });
    finish(child, 0);
  }, { dsh: async () => ({ text: 'dsh answer', status: 'succeeded' }) });
  const fallback = makeChat(auto.runners);
  const autoId = (await session(fallback)).body.session.id;
  await call(fallback, { method: 'POST', path: `${BASE}/${autoId}/turns`, body: { text: 'Ping', provider: 'auto' } });
  const handed = await waitIdle(fallback, autoId);
  assert.deepEqual([handed.messages.at(-1).provider, handed.messages.at(-1).content], ['dsh', 'dsh answer']);
  assert.deepEqual(handed.messages.at(-1).trajectory.map(entry => entry.status), ['error', 'completed']);
  await fallback.close();
});

test('a pinned AGY model is accepted and the answer comes from response, never from a denied action', async () => {
  const wired = runner(child => {
    child.stdout.write(JSON.stringify({ conversation_id: 'agy-conv-11', status: 'SUCCESS', response: 'Cited findings' }));
    finish(child, 0);
  });
  const chat = makeChat(wired.runners);
  const id = (await session(chat)).body.session.id;
  const accepted = await call(chat, { method: 'POST', path: `${BASE}/${id}/turns`,
    body: { text: 'Research the topic', provider: 'agy', model: 'claude-sonnet-5-5-high' } });
  assert.equal(accepted.status, 202);
  const settled = await waitIdle(chat, id);
  assert.equal(settled.messages.at(-1).content, 'Cited findings');
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).model], ['agy', 'claude-sonnet-5-5-high']);
  const args = wired.calls[0].args;
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'claude-sonnet-5-5-high']);
  await chat.close();

  // A SUCCESS envelope with no answer, or with denied actions, is never a completed turn.
  const payloads = [
    { conversation_id: 'agy-conv-12', status: 'SUCCESS', response: '' },
    { conversation_id: 'agy-conv-13', status: 'SUCCESS', response: '', denied_actions: ['write_file'] },
    { conversation_id: 'agy-conv-14', status: 'SUCCESS', response: 'partial', denied_actions: ['spawn_agent'] },
  ];
  for (const payload of payloads) {
    const silent = runner(child => { child.stdout.write(JSON.stringify(payload)); finish(child, 0); });
    const empty = makeChat(silent.runners);
    const emptyId = (await session(empty)).body.session.id;
    await call(empty, { method: 'POST', path: `${BASE}/${emptyId}/turns`, body: { text: 'Research', provider: 'agy' } });
    const failed = await waitIdle(empty, emptyId);
    assert.deepEqual(failed.messages.at(-1).trajectory.map(entry => entry.status), ['error'], JSON.stringify(payload));
    await empty.close();
  }
});
