'use strict';

// No native SDK, account, provider or configuration reads: the child and SDK are injected.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { readCatalog, runOperation, OUTPUT_CAP, INPUT_CAP } = require('../src/workers/cockpit-native-catalog.cjs');
const { createNativeHistory } = require('../src/chat/cockpit-native-history.cjs');
const ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

function harness(respond) {
  const spawns = [];
  const spawnFn = (command, argv, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.destroy = () => { child.stdin.destroyed = true; };
    child.kill = () => { child.kills = (child.kills || 0) + 1; };
    const record = { command, argv, options, child };
    spawns.push(record);
    child.stdin.end = input => {
      record.request = JSON.parse(input);
      queueMicrotask(async () => {
        try { await respond(child, record.request, options); }
        catch (error) { child.emit('error', error); }
      });
    };
    return child;
  };
  return { spawnFn, spawns };
}
function answer(child, outcome) {
  const json = JSON.stringify(outcome);
  child.stdout.emit('data', json.slice(0, 7));
  child.emit('exit', 0); // Must drain remaining stdout before parsing.
  child.stdout.emit('data', json.slice(7));
  child.emit('close', 0);
}

function selection(name) {
  const home = path.resolve(`fixture-${name}-home`);
  return { cwd: path.resolve(`fixture-${name}-workspace`), env: {
    HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  } };
}

test('non-injected Claude catalog uses selected identity children, scoped reads, sanitized results and isolated caches', async () => {
  const beforeEnv = { ...process.env };
  const beforeCwd = process.cwd();
  const calls = [];
  const { spawnFn, spawns } = harness(async (child, request, options) => {
    const sdk = {
      listSessions: async args => { calls.push(['list', options.env.HOME, args]); return [
        { sessionId: ID, customTitle: options.env.HOME, cwd: options.cwd },
        { sessionId: 'next', summary: 'next page', cwd: options.cwd },
      ]; },
      getSessionInfo: async (id, args) => { calls.push(['info', options.env.HOME, id, args]);
        return { sessionId: id, customTitle: options.env.HOME, cwd: options.cwd }; },
      getSessionMessages: async (id, args) => { calls.push(['messages', options.env.HOME, id, args]); return [
        { uuid: 'text', type: 'assistant', message: { content: [{ type: 'text', text: 'answer' },
          { type: 'tool_use', input: 'fixture-secret' }] } },
        { type: 'system', message: 'fixture-secret' },
      ]; },
    };
    child.stderr.emit('data', 'fixture-secret');
    answer(child, { ok: true, result: await runOperation(request, sdk) });
  });
  const first = selection('first');
  const second = selection('second');
  const a = createNativeHistory({ ...first, spawnFn });
  const b = createNativeHistory({ ...second, spawnFn });
  const expectedFirstEnv = { ...first.env };
  first.env.HOME = 'changed-after-construction';
  const [page, same, other] = await Promise.all([
    a.list('claude', { limit: 1, cursor: '3' }), a.list('claude', { limit: 1, cursor: '3' }),
    b.list('claude', { limit: 1 }),
  ]);
  assert.deepEqual(page, same);
  assert.equal(page.sessions[0].title, expectedFirstEnv.HOME);
  assert.equal(other.sessions[0].title, second.env.HOME);
  assert.equal(page.nextCursor, '4');
  const view = await a.read('claude', ID);
  assert.equal(view.session.title, expectedFirstEnv.HOME);
  assert.deepEqual(view.session.messages, [{ id: 'text', role: 'assistant', content: 'answer' }]);
  assert.equal(JSON.stringify(view).includes('fixture-secret'), false);
  assert.equal(spawns.length, 3);
  for (const record of spawns) {
    assert.equal(record.command, process.execPath);
    assert.deepEqual(record.argv, [path.join(path.resolve(__dirname, '..'), 'src', 'workers', 'cockpit-native-catalog.cjs')]);
    assert.equal(record.options.windowsHide, true);
    assert.equal(record.options.shell, false);
    assert.equal(record.child.kills, 1);
    assert.equal(record.child.stdin.destroyed, true);
    assert.equal(record.request.args.dir, record.options.cwd);
  }
  assert.deepEqual(spawns[0].options.env, expectedFirstEnv);
  assert.deepEqual(calls[0], ['list', expectedFirstEnv.HOME,
    { dir: first.cwd, includeWorktrees: false, limit: 2, offset: 3 }]);
  assert.deepEqual(calls.slice(-2), [
    ['info', expectedFirstEnv.HOME, ID, { dir: first.cwd }],
    ['messages', expectedFirstEnv.HOME, ID, { dir: first.cwd, limit: 400, includeSystemMessages: false }],
  ]);
  assert.equal(JSON.stringify({ ...process.env }) === JSON.stringify(beforeEnv), true, 'parent environment changed');
  assert.equal(process.cwd(), beforeCwd);
});

test('Claude child timeout kills exactly its child and caches a bounded unavailable result', async () => {
  const { spawnFn, spawns } = harness(() => {});
  const history = createNativeHistory({ ...selection('timeout'), spawnFn, timeoutMs: 500 });
  const [a, b] = await Promise.all([history.list('claude'), history.list('claude')]);
  assert.equal(a.available, false);
  assert.equal(a.error.code, 'claude_timeout');
  assert.deepEqual(a, b);
  assert.deepEqual(await history.list('claude'), a);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].child.kills, 1);
});

for (const [name, reply, code] of [
  ['malformed JSON', child => { child.stdout.emit('data', 'fixture-secret'); child.emit('close', 0); }, 'claude_read_failed'],
  ['unexpected result', child => answer(child, { ok: true, result: 'fixture-secret' }), 'claude_read_failed'],
  ['nonzero exit', child => { child.stderr.emit('data', 'fixture-secret'); child.emit('close', 1); }, 'claude_read_failed'],
  ['process error', child => child.emit('error', new Error('fixture-secret')), 'claude_unavailable'],
  ['stdin error', child => child.stdin.emit('error', new Error('fixture-secret')), 'claude_read_failed'],
  ['stdout error', child => child.stdout.emit('error', new Error('fixture-secret')), 'claude_read_failed'],
  ['oversized output', child => child.stdout.emit('data', 'x'.repeat(OUTPUT_CAP + 1)), 'claude_unbounded'],
  ['SDK unavailable', child => answer(child, { ok: false, code: 'claude_unavailable', message: 'fixture-secret' }), 'claude_unavailable'],
]) {
  test(`Claude ${name} fails without leaking raw child data`, async () => {
    const { spawnFn, spawns } = harness(reply);
    const result = await readCatalog({ ...selection('failure'), spawnFn, timeoutMs: 500,
      operation: 'list', args: { limit: 1, offset: 0 } });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(JSON.stringify(result).includes('fixture-secret'), false);
    assert.equal(spawns[0].child.kills, 1);
  });
}

test('oversized input fails before spawning and synchronous spawn errors are sanitized', async () => {
  const oversized = await readCatalog({ operation: 'read', args: { id: 'x'.repeat(INPUT_CAP) },
    spawnFn() { assert.fail('must not spawn'); } });
  assert.equal(oversized.code, 'claude_unbounded');
  const failed = await readCatalog({ operation: 'list', args: {}, spawnFn() { throw Error('fixture-secret'); } });
  assert.equal(failed.code, 'claude_unavailable');
  assert.equal(JSON.stringify(failed).includes('fixture-secret'), false);
});

test('helper allowlist refuses write operations and invalid pages before touching the injected SDK', async () => {
  const sdk = new Proxy({}, { get() { assert.fail('SDK must not be touched'); } });
  for (const request of [
    { operation: 'renameSession', args: {} }, { operation: 'list', args: { limit: 52, offset: 0 } },
    { operation: 'list', args: { limit: 1, offset: -1 } },
    { operation: 'list', args: { limit: 1, offset: 0, dir: '../other-project' } },
    { operation: 'read', args: { id: ID, limit: 401 } },
  ]) await assert.rejects(runOperation(request, sdk));
});

test('child entry point loads the install-local pinned SDK with a fully injected process harness', async () => {
  const filename = path.join(path.resolve(__dirname, '..'), 'src', 'workers', 'cockpit-native-catalog.cjs');
  const source = fs.readFileSync(filename, 'utf8');
  const requests = [];
  const imported = [];
  let output = '';
  let complete;
  const completed = new Promise(resolve => { complete = resolve; });
  const mod = { exports: {} };
  const sdkFile = path.join(path.resolve(__dirname, '..'), 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
  const requireFake = name => {
    imported.push(name);
    if (name === 'node:path') return path;
    if (name === 'node:child_process') return { spawn() { assert.fail('no nested child'); } };
    if (name === '../../package.json') return { dependencies: { '@anthropic-ai/claude-agent-sdk': 'fixture-pin' } };
    if (name === path.join(path.dirname(sdkFile), 'package.json')) return { version: 'fixture-pin' };
    if (name === sdkFile) return { async listSessions(args) { requests.push(args); return []; } };
    assert.fail(`unexpected require: ${name}`);
  };
  requireFake.resolve = name => { assert.equal(name, sdkFile); return name; };
  requireFake.main = mod;
  const selected = selection('entry');
  const proc = { env: selected.env, cwd: () => selected.cwd,
    stdin: Readable.from([Buffer.from(JSON.stringify({ operation: 'list', args: {
      dir: selected.cwd, limit: 2, offset: 0,
    } }))]), stdout: { write(value) { output += value; complete(); } } };
  vm.runInNewContext(source, { require: requireFake, module: mod, __dirname: path.dirname(filename), __filename: filename,
    process: proc, Buffer, setTimeout, clearTimeout }, { filename });
  await completed;
  assert.deepEqual(JSON.parse(output), { ok: true, result: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [
    { dir: selected.cwd, includeWorktrees: false, limit: 2, offset: 0 },
  ]);
  assert.ok(imported.includes(sdkFile));
});
