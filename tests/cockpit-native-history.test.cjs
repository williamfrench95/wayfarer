'use strict';

// Focused regressions for the read-only native session catalog: the shape of the Codex
// app-server read (source kinds, state-DB-only list, no turn), the Claude SDK read, the
// bounds (timeout, cache, single-flight), and the two authenticated cockpit routes.
// Every provider seam is injected here, so no CLI, SDK or child process runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const {
 createNativeHistory, buildCodexArgs, CODEX_SOURCE_KINDS, CODEX_PUBLIC_SOURCE_KINDS,
  CODEX_INTERNAL_SOURCE_KINDS, normalizeIncludeInternal, MESSAGE_LIMIT,
  CONTENT_LIMIT, ITEM_PAGE, TURN_PAGE,
} = require('../src/chat/cockpit-native-history.cjs');
const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'test-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const NATIVE_CODEX = '0f6b6a4e-2f5c-4a1e-9c4a-1f2c3d4e5f60';
const NATIVE_CLAUDE = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

/** A scripted `codex app-server --stdio` child: it answers JSON-RPC lines and records argv. */
function fakeAppServer(respond) {
  const spawns = [];
  const spawnFn = (command, args, options) => {
    spawns.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    let buffer = '';
    let closed = false;
    child.stdin = {
      write(chunk) {
        if (closed) return false;
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          const message = JSON.parse(line);
          if (message.id !== undefined) {
            const result = respond(message);
            // `undefined` means "no answer at all": the caller's deadline has to fire.
            if (result !== undefined) {
              child.stdout.emit('data', `${JSON.stringify({ id: message.id, result })}\n`);
            }
          }
          index = buffer.indexOf('\n');
        }
        return true;
      },
      end() { closed = true; },
      get destroyed() { return closed; },
    };
    return child;
  };
  return { spawnFn, spawns };
}

const codexThread = (overrides = {}) => ({
  id: NATIVE_CODEX,
  name: 'Viewer host-mode reply ordering',
  preview: 'the first user message',
  cwd: 'C:\\dev\\atlas',
  projectId: 'project-1',
  source: 'appServer',
  status: { type: 'idle' },
  updatedAt: 1757500000,
  ...overrides,
});

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-native-history-'));

test('the Codex catalog is one disposable read-only app-server child per page', async () => {
  const projectList = { data: [{ id: 'project-1', name: 'Atlas' }], nextCursor: null };
  const seen = [];
  const { spawnFn, spawns } = fakeAppServer(message => {
    seen.push(message);
    if (message.method === 'thread/list') {
      return { data: [codexThread(), codexThread({ id: NATIVE_CLAUDE, name: null, projectId: null, cwd: 'C:\\dev\\other' })],
        nextCursor: 'page-2' };
    }
    if (message.method === 'project/list') return projectList;
    return {};
  });
  const history = createNativeHistory({ spawnFn, executables: { codex: 'codex.exe' } });

  const page = await history.list('codex', { limit: 2 });
  assert.equal(page.available, true);
  assert.equal(page.source, 'codex-app-server:thread/list');
  assert.equal(page.nextCursor, 'page-2');
  assert.equal(page.sessions.length, 2);

  // A native project id is resolved to its real name; a thread with no project is grouped by its
  // own working directory and says so.
  assert.deepEqual(page.sessions[0], {
    id: NATIVE_CODEX, provider: 'codex', title: 'Viewer host-mode reply ordering', titleSource: 'name',
    project: { id: 'project-1', name: 'Atlas', path: 'C:\\dev\\atlas', source: 'codex-project' },
    updatedAt: 1757500000000, status: 'idle',
  });
  assert.equal(page.sessions[1].titleSource, 'preview');
  assert.equal(page.sessions[1].title, 'the first user message');
  assert.deepEqual(page.sessions[1].project,
    { id: null, name: 'other', path: 'C:\\dev\\other', source: 'working-directory' });

  // Exactly one child, and every read method is a catalog read: no turn, no name write, no delete.
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, buildCodexArgs());
  assert.deepEqual(spawns[0].args.slice(-2), ['app-server', '--stdio']);
  const methods = seen.filter(message => message.id !== undefined).map(message => message.method);
  assert.deepEqual(methods, ['initialize', 'thread/list', 'project/list']);
  // The app-server only exposes project/list behind this capability; without it the whole read
  // fails with -32601.
  const initParams = seen.find(message => message.method === 'initialize').params;
  assert.equal(initParams.capabilities.experimentalApi, true);
  const listParams = seen.find(message => message.method === 'thread/list').params;
  // The exact catalog request: the interactive kinds only, the non-archived filter stated
  // explicitly, a state-DB-only read, and no title/search/parent filter that could hide a
  // session by heuristic.
  assert.deepEqual(listParams, {
    limit: 2, cursor: null, sortKey: 'updated_at', sortDirection: 'desc',
    sourceKinds: CODEX_PUBLIC_SOURCE_KINDS, archived: false, useStateDbOnly: true,
  });
  assert.deepEqual([...CODEX_SOURCE_KINDS].sort(),
    [...CODEX_PUBLIC_SOURCE_KINDS, ...CODEX_INTERNAL_SOURCE_KINDS].sort());
  assert.equal(page.includeInternal, false);

  // The page is cached: a second identical poll reuses it instead of spawning again.
  await history.list('codex', { limit: 2 });
  assert.equal(spawns.length, 1);
});

test('includeInternal is strict, opt-in, and only widens the provider source filter', async () => {
  // A query string's "false" is truthy in JavaScript, so only real `true` / "true" open the
  // internal catalog; everything else keeps the default page.
  assert.equal(normalizeIncludeInternal(true), true);
  assert.equal(normalizeIncludeInternal('true'), true);
  assert.equal(normalizeIncludeInternal(' true '), true);
  for (const value of ['false', '1', 'yes', 1, 0, null, undefined, {}, []]) {
    assert.equal(normalizeIncludeInternal(value), false);
  }

  const seen = [];
  const { spawnFn } = fakeAppServer(message => {
    if (message.id !== undefined) seen.push(message);
    if (message.method === 'thread/list') {
      return { data: [codexThread({ source: 'subAgent', name: 'Worker: internal approval' })], nextCursor: null };
    }
    if (message.method === 'project/list') return { data: [{ id: 'project-1', name: 'Atlas' }] };
    return {};
  });
  const history = createNativeHistory({ spawnFn, executables: { codex: 'codex.exe' } });

  const internal = await history.list('codex', { limit: 5, cursor: 'page-2', includeInternal: true });
  assert.equal(internal.includeInternal, true);
  // Only the source kinds and the flag change: the exact provider cursor and page bound are
  // passed through, and the non-archived filter is still stated.
  assert.deepEqual(seen.find(message => message.method === 'thread/list').params, {
    limit: 5, cursor: 'page-2', sortKey: 'updated_at', sortDirection: 'desc',
    sourceKinds: CODEX_SOURCE_KINDS, archived: false, useStateDbOnly: true,
  });
  // Provider-native title and project cross unchanged: no title heuristic rewrites or hides an
  // internal row, it is only in the page because the provider was asked for that kind.
  assert.equal(internal.sessions[0].title, 'Worker: internal approval');
  assert.equal(internal.sessions[0].titleSource, 'name');
  assert.deepEqual(internal.sessions[0].project,
    { id: 'project-1', name: 'Atlas', path: 'C:\\dev\\atlas', source: 'codex-project' });
});

test('the list cache partitions on includeInternal and keeps the cursor exact', async () => {
  const { spawnFn, spawns } = fakeAppServer(message => {
    if (message.method === 'thread/list') return { data: [codexThread()], nextCursor: null };
    if (message.method === 'project/list') return { data: [] };
    return {};
  });
  const history = createNativeHistory({ spawnFn, executables: { codex: 'codex.exe' } });

  await history.list('codex', { limit: 3 });
  await history.list('codex', { limit: 3 });
  assert.equal(spawns.length, 1);
  // A page asked for with internal rollouts is a different entry, so it can never be served
  // from the default page's cache (or the other way round).
  await history.list('codex', { limit: 3, includeInternal: true });
  assert.equal(spawns.length, 2);
  await history.list('codex', { limit: 3, includeInternal: true });
  assert.equal(spawns.length, 2);
  // A different cursor is a different page in both catalogs, and the cursor string is opaque.
  await history.list('codex', { limit: 3, cursor: 'cursor-7' });
  await history.list('codex', { limit: 3, cursor: 'cursor-7', includeInternal: true });
  assert.equal(spawns.length, 4);
});

test('the Claude catalog is unaffected by includeInternal', async () => {
  const calls = [];
  const sessions = [{ sessionId: NATIVE_CLAUDE, summary: 'auto summary',
    lastModified: 1757600000123, cwd: 'C:\\dev\\atlas' }];
  const sdk = { async listSessions(options) { calls.push(options); return sessions; } };
  const history = createNativeHistory({ sdk });

  const page = await history.list('claude', { limit: 5, includeInternal: true });
  // The SDK read is byte-for-byte what it was, and the page shape carries no internal flag: the
  // Claude SDK exposes no worker/internal dimension here and none is invented.
  assert.deepEqual(calls, [{ limit: 6, offset: 0 }]);
  assert.equal(page.available, true);
  assert.equal(Object.prototype.hasOwnProperty.call(page, 'includeInternal'), false);
  assert.equal(page.sessions[0].titleSource, 'summary');
  assert.equal(page.nextCursor, null);
});

test('a Codex session detail returns user and assistant text only, in order', async () => {
  // `thread/turns/list {sortDirection:'desc', itemsView:'full'}` answers newest turn first, and
  // the items inside one turn are already chronological.
  const turns = [
    { id: 't2', status: 'completed', itemsView: 'full', items: [
      { id: 'i2', type: 'userMessage', content: [{ type: 'text', text: 'second question' }] },
      { id: 'i2b', type: 'commandExecution', command: 'dir /s', aggregatedOutput: 'SECRET PATHS' },
      { id: 'i3', type: 'agentMessage', text: 'second answer' },
    ] },
    { id: 't1', status: 'completed', itemsView: 'full', items: [
      { id: 'i0', type: 'userMessage', content: [{ type: 'text', text: 'first question' }] },
      { id: 'i1', type: 'agentMessage', text: 'first answer' },
    ] },
  ];
  const seen = [];
  const { spawnFn, spawns } = fakeAppServer(message => {
    if (message.id !== undefined) seen.push(message);
    if (message.method === 'thread/read') return { thread: codexThread() };
    if (message.method === 'thread/turns/list') return { data: turns, nextCursor: null, backwardsCursor: null };
    if (message.method === 'project/list') return { data: [{ id: 'project-1', name: 'Atlas' }] };
    return {};
  });
  const history = createNativeHistory({ spawnFn, executables: { codex: 'codex.exe' } });

  const view = await history.read('codex', NATIVE_CODEX);
  assert.equal(view.available, true);
  assert.equal(view.session.id, NATIVE_CODEX);
  assert.equal(view.session.title, 'Viewer host-mode reply ordering');
  assert.deepEqual(view.session.messages, [
    { id: 'i0', role: 'user', content: 'first question' },
    { id: 'i1', role: 'assistant', content: 'first answer' },
    { id: 'i2', role: 'user', content: 'second question' },
    { id: 'i3', role: 'assistant', content: 'second answer' },
  ]);
  // The command item's output never crosses this seam, and the metadata read asked for no turns.
  assert.equal(JSON.stringify(view.session).includes('SECRET PATHS'), false);
  assert.equal(spawns[0].args.includes('turn/start'), false);
  // The turn page is the experimental read seam: bounded, newest first, with full item text.
  assert.deepEqual(seen.find(message => message.method === 'thread/turns/list').params,
    { threadId: NATIVE_CODEX, limit: TURN_PAGE, sortDirection: 'desc', itemsView: 'full' });
  assert.deepEqual(seen.filter(message => message.id !== undefined).map(message => message.method),
    ['initialize', 'thread/read', 'thread/turns/list', 'project/list']);
});

test('a newest-first Codex turn page is reversed into chronological visible text', async () => {
  // Five turns of thirty text items: more than MESSAGE_LIMIT, so the bound has to keep the
  // newest text. A reader that forgot to reverse the descending page would render the oldest
  // turn's text as the tail of the transcript.
  const text = (turn, index) => `turn ${turn} item ${index}`;
  const turnOf = number => ({
    id: `t${number}`, status: 'completed', itemsView: 'full',
    items: Array.from({ length: 30 }, (unused, index) => (index % 2 === 0
      ? { id: `u${number}-${index}`, type: 'userMessage', content: [{ type: 'text', text: text(number, index) }] }
      : { id: `a${number}-${index}`, type: 'agentMessage', text: text(number, index) })),
  });
  const turns = Array.from({ length: TURN_PAGE }, (unused, index) => turnOf(TURN_PAGE - index));
  const { spawnFn } = fakeAppServer(message => {
    if (message.method === 'thread/read') return { thread: codexThread() };
    if (message.method === 'thread/turns/list') return { data: turns, nextCursor: 'older-turns', backwardsCursor: null };
    if (message.method === 'project/list') return { data: [] };
    return {};
  });
  const view = await createNativeHistory({ spawnFn, executables: { codex: 'codex.exe' } })
    .read('codex', NATIVE_CODEX);

  const chronological = [];
  for (let turn = 1; turn <= TURN_PAGE; turn += 1) {
    for (let index = 0; index < 30; index += 1) chronological.push(text(turn, index));
  }
  assert.deepEqual(view.session.messages.map(message => message.content), chronological.slice(-MESSAGE_LIMIT));
  // The newest text is the tail, the oldest turn fell off the front, and the page cursor is honest.
  assert.equal(view.session.messages.at(-1).content, text(TURN_PAGE, 29));
  assert.equal(view.session.messages.some(message => message.content === text(1, 0)), false);
  assert.equal(view.truncated, true);
});

test('a Codex read that never answers is bounded by the deadline and cached as unavailable', async () => {
  const { spawnFn, spawns } = fakeAppServer(() => undefined);
  const history = createNativeHistory({ spawnFn, executables: { codex: 'codex.exe' }, timeoutMs: 500 });

  const page = await history.list('codex', { limit: 5 });
  assert.equal(page.available, false);
  assert.equal(page.sessions.length, 0);
  assert.equal(page.error.code, 'codex_timeout');
  // The failure is cached, so a polling UI cannot spawn a child per poll.
  await history.list('codex', { limit: 5 });
  assert.equal(spawns.length, 1);
});

test('the Claude catalog reads listSessions and groups by the session own cwd', async () => {
  const calls = [];
  const sessions = [
    { sessionId: NATIVE_CLAUDE, summary: 'auto summary', customTitle: 'My renamed session',
      lastModified: 1757600000123, cwd: 'C:\\dev\\atlas', firstPrompt: 'first prompt' },
    { sessionId: NATIVE_CODEX, summary: 'only a summary', lastModified: 1757500000000, cwd: 'C:\\dev\\other' },
  ];
  const sdk = {
    async listSessions(options) {
      calls.push(options);
      return sessions.slice(options.offset || 0, (options.offset || 0) + options.limit);
    },
  };
  const history = createNativeHistory({ sdk });

  const page = await history.list('claude', { limit: 1 });
  assert.equal(page.available, true);
  assert.equal(page.source, 'claude-agent-sdk:listSessions');
  assert.deepEqual(calls, [{ limit: 2, offset: 0 }]);
  assert.equal(page.sessions.length, 1);
  assert.deepEqual(page.sessions[0], {
    id: NATIVE_CLAUDE, provider: 'claude', title: 'My renamed session', titleSource: 'custom',
    project: { id: null, name: 'atlas', path: 'C:\\dev\\atlas', source: 'working-directory' },
    updatedAt: 1757600000123, status: 'unknown',
  });
  assert.equal(page.nextCursor, '1');

  const second = await history.list('claude', { limit: 1, cursor: '1' });
  assert.deepEqual(calls[1], { limit: 2, offset: 1 });
  assert.equal(second.nextCursor, null);
});

test('a Claude session detail returns user and assistant text only', async () => {
  const sdk = {
    async listSessions() { return []; },
    async getSessionInfo(id) {
      return { sessionId: id, summary: 'a session', cwd: 'C:\\dev\\atlas', lastModified: 1757600000123 };
    },
    async getSessionMessages() {
      return [
        { uuid: 'm1', type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
        { uuid: 'm2', type: 'assistant', message: { role: 'assistant', content: [
          { type: 'tool_use', name: 'Bash', input: { command: 'dir' } },
          { type: 'text', text: 'the answer' },
        ] } },
        { uuid: 'm3', type: 'system', message: { content: 'compact boundary' } },
      ];
    },
  };
  const history = createNativeHistory({ sdk });
  const view = await history.read('claude', NATIVE_CLAUDE);

  assert.equal(view.available, true);
  assert.equal(view.session.title, 'a session');
  assert.equal(view.session.titleSource, 'summary');
  assert.deepEqual(view.session.messages, [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: 'the answer' },
  ]);
});

test('a provider that is not installed reports unavailable instead of an empty history', async () => {
  const missing = createNativeHistory({ executables: { codex: null }, sdk: {} });
  const codex = await missing.list('codex', {});
  assert.deepEqual([codex.available, codex.error.code], [false, 'codex_unavailable']);
  const claude = await missing.list('claude', {});
  assert.deepEqual([claude.available, claude.error.code], [false, 'claude_unavailable']);
});

test('a Claude read whose SDK never answers is bounded and reuses the same pending call', async () => {
  let calls = 0;
  const sdk = {
    async listSessions() { return []; },
    async getSessionInfo(id) {
      return { sessionId: id, summary: 'hanging', cwd: 'C:\\dev\\atlas', lastModified: 1 };
    },
    getSessionMessages() { calls += 1; return new Promise(() => {}); },
  };
  const history = createNativeHistory({ sdk, timeoutMs: 500 });

  const view = await history.read('claude', NATIVE_CLAUDE);
  assert.equal(view.available, false);
  assert.equal(view.error.code, 'native_timeout');
  // The shared slot stays with the pending call, so a polling UI cannot start a second one.
  const again = await history.read('claude', NATIVE_CLAUDE);
  assert.equal(again.error.code, 'native_timeout');
  assert.equal(calls, 1);
});

test('a Codex detail says truncated for a clipped message or a page cursor', async () => {
  const long = 'x'.repeat(CONTENT_LIMIT + 25);
  const pageOf = (text, nextCursor) => fakeAppServer(message => {
    if (message.method === 'thread/read') return { thread: codexThread() };
    if (message.method === 'thread/turns/list') {
      return { data: [{ id: 't1', status: 'completed', itemsView: 'full',
        items: [{ id: 'i1', type: 'agentMessage', text }] }], nextCursor, backwardsCursor: null };
    }
    if (message.method === 'project/list') return { data: [] };
    return {};
  }).spawnFn;

  const cursorPage = await createNativeHistory({ spawnFn: pageOf('ok', 'more'), executables: { codex: 'codex.exe' } })
    .read('codex', NATIVE_CODEX);
  assert.equal(cursorPage.truncated, true);
  assert.deepEqual(cursorPage.session.messages, [{ id: 'i1', role: 'assistant', content: 'ok' }]);

  const clipped = await createNativeHistory({ spawnFn: pageOf(long, null), executables: { codex: 'codex.exe' } })
    .read('codex', NATIVE_CODEX);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.session.messages[0].content.length, CONTENT_LIMIT);
});

test('a Claude detail says truncated for a clipped string or a full item page', async () => {
  const build = list => createNativeHistory({ sdk: {
    async listSessions() { return []; },
    async getSessionInfo(id) {
      return { sessionId: id, summary: 'a session', cwd: 'C:\\dev\\atlas', lastModified: 1 };
    },
    async getSessionMessages() { return list; },
  } });
  const entry = (uuid, text) => ({ uuid, type: 'assistant', message: { content: [{ type: 'text', text }] } });

  const clipped = await build([entry('m1', 'y'.repeat(CONTENT_LIMIT + 10))]).read('claude', NATIVE_CLAUDE);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.session.messages[0].content.length, CONTENT_LIMIT);

  const full = await build(Array.from({ length: ITEM_PAGE }, (unused, index) => entry(`m${index}`, 'short')))
    .read('claude', NATIVE_CLAUDE);
  assert.equal(full.truncated, true);

  const short = await build([entry('m1', 'short')]).read('claude', NATIVE_CLAUDE);
  assert.equal(short.truncated, false);
});

// ---- cockpit route integration ------------------------------------------------------------

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

function call(chat, options = {}) {
  const chunks = options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))];
  const req = Object.assign(Readable.from(chunks), { method: options.method || 'GET', headers: {} });
  if (options.token !== null) req.headers['x-dashboard-token'] = options.token ?? TOKEN;
  if (options.origin !== null) req.headers.origin = options.origin ?? ORIGIN;
  const res = {
    destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; },
  };
  const url = new URL(`http://127.0.0.1:4000${options.path}`);
  return chat.handle(req, res, url, {}).then(() => ({ status: res.status, body: res.body }));
}

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };

/** A linked chat: one interactive turn announces a Codex native id, exactly like production. */
async function linkedChat() {
  const stateRoot = tempDir();
  const seen = [];
  const interactive = options => {
    seen.push(options);
    return Promise.resolve().then(async () => {
      await options.onSession(NATIVE_CODEX);
      return { text: 'answer', model: options.model, kind: 'ok' };
    });
  };
  const chat = createCockpitChat({
    stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null) },
    interactiveRunners: { codex: interactive },
  });
  const created = await call(chat, { method: 'POST', path: '/dashboard/api/chat/sessions', body: { mode: 'plan' } });
  await call(chat, { method: 'POST', path: `/dashboard/api/chat/sessions/${created.body.session.id}/turns`,
    body: { text: 'hello', provider: 'codex' } });
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const view = await call(chat, { path: `/dashboard/api/chat/sessions/${created.body.session.id}` });
    if (view.body.session.activeTurn === null) break;
    await settle();
  }
  return { chat, stateRoot, sessionId: created.body.session.id };
}

test('GET /native-sessions is authenticated and names the chats it has already linked', async () => {
  const { chat, stateRoot, sessionId } = await linkedChat();
  const listed = [];
  const catalog = {
    async list(provider, query) {
      listed.push({ provider, query });
      return { provider, source: 'codex-app-server:thread/list', available: true, nextCursor: 'next-1',
        sessions: [{ id: NATIVE_CODEX, provider: 'codex', title: 'Real native title', titleSource: 'name',
          project: { id: null, name: 'atlas', path: 'C:\\dev\\atlas', source: 'working-directory' },
          updatedAt: 1757500000000, status: 'idle' }] };
    },
    async read() { throw new Error('not used'); },
  };
  // Closing the linked chat persists its native handle, so the catalog-bearing chat below loads
  // exactly the link index the dashboard would own after a restart.
  await chat.close();
  const routed = createCockpitChat({
    stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => `${kind}.exe` },
    nativeHistory: catalog,
  });

  const forbidden = await call(routed, { path: '/dashboard/api/chat/native-sessions?provider=codex', token: null });
  assert.equal(forbidden.status, 403);

  const page = await call(routed, { path: '/dashboard/api/chat/native-sessions?provider=codex&limit=5&cursor=abc' });
  assert.equal(page.status, 200);
  // Field-level on purpose: the route is free to forward the includeInternal flag too, but the
  // cursor and limit it passes must stay exactly the ones the URL asked for.
  assert.equal(listed.length, 1);
  assert.equal(listed[0].provider, 'codex');
  assert.equal(listed[0].query.cursor, 'abc');
  assert.equal(listed[0].query.limit, 5);
  assert.equal(page.body.available, true);
  assert.equal(page.body.source, 'codex-app-server:thread/list');
  assert.equal(page.body.nextCursor, 'next-1');
  assert.equal(page.body.sessions[0].linkedSessionId, sessionId);

  const invalid = await call(routed, { path: '/dashboard/api/chat/native-sessions' });
  assert.deepEqual([invalid.status, invalid.body.error.code], [400, 'provider_required']);

  await routed.close();
});

test('GET /native-sessions/:provider/:id returns the sanitized detail and 404s an unknown id', async () => {
  const stateRoot = tempDir();
  const catalog = {
    async list() { throw new Error('not used'); },
    async read(provider, id) {
      if (id !== NATIVE_CLAUDE) {
        return { provider, source: 'x', available: false, session: null,
          error: { code: 'native_not_found', message: 'Unknown native session.' } };
      }
      return { provider, source: 'claude-agent-sdk:getSessionMessages', available: true, truncated: true,
        session: { id, provider, title: 'a session', titleSource: 'summary',
          project: { id: null, name: 'atlas', path: 'C:\\dev\\atlas', source: 'working-directory' },
          updatedAt: 1757600000123, status: 'unknown',
          messages: [{ id: 'm1', role: 'user', content: 'hello' },
            { id: 'm2', role: 'assistant', content: 'the answer' }] } };
    },
  };
  const chat = createCockpitChat({
    stateRoot, worktree: stateRoot, authorize,
    runners: { findCli: kind => `${kind}.exe` },
    nativeHistory: catalog,
  });

  const detail = await call(chat, { path: `/dashboard/api/chat/native-sessions/claude/${NATIVE_CLAUDE}` });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.available, true);
  assert.equal(detail.body.truncated, true);
  assert.deepEqual(detail.body.session.messages, [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: 'the answer' },
  ]);

  const unknown = await call(chat, { path: `/dashboard/api/chat/native-sessions/codex/${NATIVE_CODEX}` });
  assert.deepEqual([unknown.status, unknown.body.error.code], [404, 'native_not_found']);
  await chat.close();
});

test('the catalog answers in one shape when the provider CLI is not installed', async () => {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize, runners: { findCli: () => null } });
  const page = await call(chat, { path: '/dashboard/api/chat/native-sessions?provider=codex' });
  assert.equal(page.body.available, false);
  assert.deepEqual(page.body.sessions, []);
  assert.equal(page.body.nextCursor, null);
  assert.equal(typeof page.body.error.code, 'string');
  await chat.close();
});

test('the catalog never sends a write method and never returns more than the message bound', () => {
  const args = buildCodexArgs();
  assert.equal(args.includes('app-server'), true);
  assert.equal(JSON.stringify(args).includes('thread/name/set'), false);
  assert.equal(MESSAGE_LIMIT > 0 && MESSAGE_LIMIT <= 200, true);
});


test('Codex list and detail children keep the selected workspace and native identity snapshot', async () => {
  const before = { ...process.env };
  const cwdBefore = process.cwd();
  const cwd = path.resolve('fixture-selected-workspace');
  const env = { HOME: '/fixture-selected-home', USERPROFILE: '/fixture-selected-home',
    CODEX_HOME: '/fixture-selected-home/.codex', CLAUDE_CONFIG_DIR: '/fixture-selected-home/.claude' };
  const expectedEnv = { ...env };
  const { spawnFn, spawns } = fakeAppServer(message => {
    if (message.method === 'initialize') return {};
    if (message.method === 'thread/list') return { data: [codexThread()] };
    if (message.method === 'thread/read') return { thread: codexThread() };
    return { data: [] };
  });
  const history = createNativeHistory({ cwd, env, spawnFn, executables: { codex: 'fixture-codex' } });
  env.HOME = '/changed-after-construction';
  assert.equal((await history.list('codex')).available, true);
  assert.equal((await history.read('codex', NATIVE_CODEX)).available, true);
  assert.equal(spawns.length, 2);
  for (const { options } of spawns) {
    assert.equal(options.cwd, cwd);
    assert.deepEqual(options.env, expectedEnv);
    assert.equal(options.windowsHide, true);
  }
  assert.equal(JSON.stringify({ ...process.env }) === JSON.stringify(before), true, 'parent environment changed');
  assert.equal(process.cwd(), cwdBefore);
});

test('injected Claude SDK remains in process and receives only declared scoped SDK options', async () => {
  const cwd = path.resolve('fixture-selected-workspace');
  const calls = [];
  const sdk = {
    listSessions: async options => { calls.push(['list', options]); return []; },
    getSessionInfo: async (id, options) => { calls.push(['info', id, options]); return { sessionId: id }; },
    getSessionMessages: async (id, options) => { calls.push(['messages', id, options]); return []; },
  };
  const history = createNativeHistory({ cwd, env: { HOME: '/fixture-home' }, sdk,
    spawnFn() { throw new Error('injected SDK must not spawn'); } });
  assert.equal((await history.list('claude')).available, true);
  assert.equal((await history.read('claude', NATIVE_CLAUDE)).available, true);
  assert.deepEqual(calls, [
    ['list', { dir: cwd, includeWorktrees: false, limit: 21, offset: 0 }],
    ['info', NATIVE_CLAUDE, { dir: cwd }],
    ['messages', NATIVE_CLAUDE, { dir: cwd, limit: ITEM_PAGE, includeSystemMessages: false }],
  ]);
});
