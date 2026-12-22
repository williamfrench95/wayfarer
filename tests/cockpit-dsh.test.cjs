'use strict';
// Hermetic suite for the cockpit DSH adapter: a fake process seam for the
// contract tests, plus the local Python worker with a fake local Node entry.
//
// No test contacts a provider, requires a dsh install, or touches the network.
// The one "real" test replaces the dsh entry with a script this suite writes,
// so the path exercised is the adapter's, not the model's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');

const suiteRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(__dirname, '.dsh-tests-')));
const installRoot = path.join(suiteRoot, 'install');
fs.mkdirSync(installRoot);
const REPO_ROOT = path.resolve(__dirname, '..');
for (const name of ['cockpit-dsh.cjs', 'cockpit-dsh-runner.py', 'cockpit-dsh.patch.yml', 'cockpit-agy-task-executor.cjs']) {
  fs.copyFileSync(path.join(REPO_ROOT, 'src', 'workers', name), path.join(installRoot, name));
}
fs.cpSync(path.join(REPO_ROOT, 'wayfarer_dsh'), path.join(installRoot, 'wayfarer_dsh'), {
  recursive: true, filter: source => !source.includes('__pycache__'),
});
test.after(() => {
  const relative = path.relative(__dirname, suiteRoot);
  assert.ok(relative.startsWith('.dsh-tests-') && !relative.includes(path.sep));
  fs.rmSync(suiteRoot, { recursive: true, force: true });
});
const {
  createDshRunner: standaloneRunner, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, REQUEST_LIMIT_BYTES,
} = require(path.join(installRoot, 'cockpit-dsh.cjs'));
const createDshRunner = options => standaloneRunner({
  stateRoot: path.join(path.dirname(options.worktree), 'state'),
  runtimeRoot: path.join(path.dirname(options.worktree), 'state', 'dsh-worker'), ...options,
});

test('Python composition guard regressions pass without a provider', () => {
  const python = process.env.WAYFARER_DSH_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python,
    ['-B', path.join(__dirname, 'cockpit-dsh-runner.test.py')], {
      cwd: __dirname, encoding: 'utf8', timeout: 30000, windowsHide: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /Ran \d+ tests/);
});

// realpathSync.native: on Windows `os.tmpdir()` can be an 8.3 short path, and
// the JS realpath does not expand it; the core's worktree guard rightly refuses
// the short form as a reparse alias. `.native` resolves it to the long name.
const tempDir = prefix => {
  const result = fs.realpathSync.native(fs.mkdtempSync(path.join(suiteRoot, prefix)));
  return process.platform === 'win32' ? result.toLowerCase() : result;
};

/** A linked-worktree marker: the shape the core's worktree guard requires. */
function linkedWorktree(root) {
  const directory = path.join(root, 'wt');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, '.git'),
    `gitdir: ${root.replace(/\\/g, '/')}/.git/worktrees/wt`);
  return directory;
}

const checkRecord = (readonlyOk = true, editsOk = true) => JSON.stringify({
  mode: 'check',
  status: readonlyOk && editsOk ? 'completed' : 'error',
  checks: [
    { patch: 'readonly', ok: readonlyOk, exit_code: readonlyOk ? 0 : 1, disabled_rows: readonlyOk ? 21 : 0 },
    { patch: 'edits', ok: editsOk, exit_code: editsOk ? 0 : 1, disabled_rows: editsOk ? 10 : 0 },
  ],
});

const completedRecord = (text = 'PONG', usage = null) => JSON.stringify({
  status: 'completed', kind: null, text, model: 'deepseek-flash', usage, id: 'dshrun-test', partial: false,
});

/**
 * A fake `spawn`. `reply(call)` returns `{stdout, code}`, where an array is one chunk per entry; `{hold: true}` never
 * settles, which is what the abort and deadline tests need.
 */
function makeFakeSpawn(reply) {
  const calls = [];
  const spawnProcess = (command, args, options) => {
    const call = { command, args, options, input: '' };
    calls.push(call);
    const child = new EventEmitter();
    call.child = child;
    child.pid = calls.length;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; child.exitCode = 0; return true; };
    child.stdin.on('data', chunk => { call.input += chunk.toString('utf8'); });
    child.stdin.on('end', () => {
      const answer = reply(call) || {};
      if (answer.hold) return;
      setImmediate(() => {
        for (const chunk of [answer.stdout ?? []].flat()) child.stdout.write(chunk);
        child.stdout.end();
        child.stderr.end();
        if (!child.killed) child.exitCode = answer.code ?? 0;
        child.emit('close', child.exitCode);
      });
    });
    return child;
  };
  spawnProcess.calls = calls;
  return spawnProcess;
}

const bridgeCalls = spawner => spawner.calls.filter(call => call.command !== 'taskkill');
const runCall = spawner => bridgeCalls(spawner).find(call => JSON.parse(call.input).mode !== 'check');

test('multi-byte text split across bridge output chunks is returned intact', async () => {
  const text = 'é—🎼 done';
  const spawnProcess = makeFakeSpawn(call => ({ stdout: JSON.parse(call.input).mode === 'check' ? checkRecord()
    : [...Buffer.from(completedRecord(text))].map(byte => Buffer.from([byte])) }));
  const runner = createDshRunner({ worktree: linkedWorktree(tempDir('cockpit-dsh-')), spawn: spawnProcess });
  await runner.readyPromise;
  assert.equal((await runner({ prompt: 'say it', model: 'deepseek-flash', timeoutMs: 1800000 })).text, text);
  await runner.close();
});

test('exposes the adapter contract and claims write capability only after the dump-config check', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check'
      ? { stdout: checkRecord() }
      : { stdout: completedRecord() }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess });

  assert.equal(typeof runner, 'function');
  assert.equal(typeof runner.available, 'function');
  assert.equal(typeof runner.check, 'function');
  assert.equal(typeof runner.close, 'function');
  assert.equal(runner.available(), false, 'readiness is observed, never claimed, before the probe settles');
  assert.equal(typeof runner.available(), 'boolean', 'available() is a synchronous boolean, never a Promise');
  assert.ok(runner.readyPromise && typeof runner.readyPromise.then === 'function',
    'the async probe is exposed for a test or smoke to await');
  assert.equal(runner.writeCapable, false, 'write capability must not be claimed before the check');
  assert.equal(runner.capabilities.write, false);

  assert.equal(await runner.check(), true);
  assert.equal(runner.available(), true, 'readiness is observed once the probe settles');
  assert.equal(typeof runner.available(), 'boolean');
  assert.equal(runner.writeCapable, true, 'write capability follows a passing check');
  assert.equal(runner.capabilities.write, true);

  const checked = bridgeCalls(spawnProcess)[0];
  assert.deepEqual(JSON.parse(checked.input), { mode: 'check', timeoutMs: 240000 });
  assert.equal(checked.args.length, 1, 'the bridge takes no arguments beyond its script; the request travels on stdin');
  assert.ok(String(checked.args[0]).endsWith('cockpit-dsh-runner.py'));

  await runner.close();
});

test('a turn carries the prompt on stdin, never on the argv, and maps the record', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check'
      ? { stdout: checkRecord() }
      : { stdout: completedRecord() }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess });
  await runner.check();

  const result = await runner({ prompt: 'say PONG', model: 'deepseek-flash', timeoutMs: 1800000 });
  assert.deepEqual(result, {
    status: 'completed', kind: null, text: 'PONG', model: 'deepseek-flash',
    usage: null, id: 'dshrun-test', partial: false,
  });

  const call = runCall(spawnProcess);
  const request = JSON.parse(call.input);
  assert.equal(request.prompt, 'say PONG');
  assert.equal(request.worktree, worktree);
  assert.equal(request.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(request.allowEdits, false);
  assert.equal(call.args.length, 1, 'only the bridge script is on argv; the request travels on stdin');
  assert.ok(String(call.args[0]).endsWith('cockpit-dsh-runner.py'));
  assert.ok(!call.args.some(part => String(part).includes('say PONG')), 'the prompt is never an argv element');
  assert.ok(Buffer.byteLength(call.input, 'utf8') <= REQUEST_LIMIT_BYTES);

  await runner.close();
});

test('a timeout is clamped to the 7200 s ceiling, not passed through', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check'
      ? { stdout: checkRecord() }
      : { stdout: completedRecord() }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess });
  await runner.check();
  await runner({ prompt: 'p', timeoutMs: MAX_TIMEOUT_MS * 4 });
  assert.equal(JSON.parse(runCall(spawnProcess).input).timeoutMs, MAX_TIMEOUT_MS);
  await runner.close();
});

test('the usage block is mapped to the dispatcher vocabulary', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check'
      ? { stdout: checkRecord() }
      : { stdout: completedRecord('PONG', { input_tokens: 12, output_tokens: 3, cached_tokens: 0 }) }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess });
  await runner.check();
  const result = await runner({ prompt: 'p' });
  assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: 3, cached_tokens: 0 });
  await runner.close();
});

test('an edit turn is refused until the check has passed, and never spawned', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check'
      ? { stdout: checkRecord(true, false) }
      : { stdout: completedRecord() }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess });
  assert.equal(await runner.check(), true, 'the read-only overlay still composes');
  assert.equal(runner.available(), true, 'available() is the boolean observed-readiness flag');
  assert.equal(runner.writeCapable, false, 'the edit overlay did not compose');

  const result = await runner({ prompt: 'change a file', allowEdits: true });
  assert.deepEqual(result, {
    status: 'error', kind: 'no_write',
    text: 'the DSH adapter has no verified write capability', model: 'deepseek-flash',
    usage: null, id: null, partial: false,
  });
  assert.equal(runCall(spawnProcess), undefined, 'no run may be spawned without verified write capability');
  await runner.close();
});

test('an oversize request is refused before any run is spawned', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check'
      ? { stdout: checkRecord() }
      : { stdout: completedRecord() }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess });
  await runner.check();
  const result = await runner({ prompt: 'x'.repeat(REQUEST_LIMIT_BYTES + 1024) });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'request_too_large');
  assert.equal(runCall(spawnProcess), undefined);
  await runner.close();
});

test('an explicit abort tears the owned child down and reports a non-complete status', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check' ? { stdout: checkRecord() } : { hold: true }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess, killGraceMs: 20 });
  await runner.check();

  const controller = new AbortController();
  const pending = runner({ prompt: 'p', timeoutMs: 60000, signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'aborted');
  assert.equal(result.partial, false);
  assert.equal(spawnProcess.calls.filter(call => call.command === 'taskkill').length, 1);
  await runner.close();
});

test('a torn-down child stays busy (and quarantines writes) until it actually closes', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check' ? { stdout: checkRecord() } : { hold: true }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess, killGraceMs: 20 });
  assert.equal(await runner.check(), true);
  assert.equal(runner.writeCapable, true);
  assert.equal(runner.isBusy(), false, 'an idle adapter is not busy');

  const controller = new AbortController();
  const pending = runner({ prompt: 'p', timeoutMs: 60000, signal: controller.signal });
  assert.equal(runner.isBusy(), true, 'an in-flight owned child is busy');
  controller.abort();
  const result = await pending;
  assert.equal(result.kind, 'aborted', 'the cancel settles after the bounded teardown wait');
  // The grace bounded the wait, but the child has not actually closed: it may still be writing, so
  // the worktree stays busy and write capability stays quarantined. Grace is not evidence of exit.
  assert.equal(runner.isBusy(), true, 'grace expiry is not evidence of exit');
  assert.equal(runner.writeCapable, false, 'write capability is quarantined while the child is unconfirmed');
  assert.equal(runner.capabilities.write, false);

  const held = runCall(spawnProcess).child;
  held.exitCode = 0;
  held.emit('close', 0);
  assert.equal(runner.isBusy(), false, 'an actual close clears the busy guard');
  assert.equal(runner.writeCapable, true, 'availability is restored when the child really closed');
  await runner.close();
});

test('a deadline is the only other automatic teardown', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check' ? { stdout: checkRecord() } : { hold: true }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess, killGraceMs: 20 });
  await runner.check();
  const result = await runner({ prompt: 'p', timeoutMs: 1 });
  assert.equal(result.status, 'timeout');
  assert.equal(result.kind, 'timeout');
  await runner.close();
});

test('close() refuses later turns and settles the children it owns', async () => {
  const root = tempDir('cockpit-dsh-');
  const worktree = linkedWorktree(root);
  const spawnProcess = makeFakeSpawn(call => (
    JSON.parse(call.input).mode === 'check' ? { stdout: checkRecord() } : { hold: true }
  ));
  const runner = createDshRunner({ worktree, spawn: spawnProcess, killGraceMs: 20 });
  await runner.check();
  const pending = runner({ prompt: 'p', timeoutMs: 60000 });
  await runner.close();
  assert.equal((await pending).kind, 'aborted');
  assert.equal((await runner({ prompt: 'p' })).kind, 'closed');
});

// Real bridge and local worker; the only DSH entry available here is a fake.

const FAKE_ENTRY = [
  "'use strict';",
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  "if (args.includes('--dump-config')) {",
  // Fake composition only; Python guard tests independently omit/corrupt each
  // required identity. A pair of arbitrary disabled rows is no longer enough.
  "  process.stdout.write(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8'));",
  '  process.exit(0);',
  '}',
  'fs.writeFileSync(process.env.FAKE_DSH_RECORD, JSON.stringify(args));',
  'fs.writeFileSync(process.env.FAKE_DSH_RECORD + ".env", JSON.stringify({',
  '  home: process.env.DSH_HOME, runtime: process.env.WAYFARER_DSH_RUNTIME_ROOT,',
  '  stateRoot: process.env.WAYFARER_DSH_STATE_ROOT,',
  '  protectedRoots: process.env.WAYFARER_DSH_PROTECTED_ROOTS, execPath: process.execPath,',
  '  telemetryDisabled: process.env.DSH_TELEMETRY_DISABLED,',
  '}));',
  "process.stdout.write(process.env.FAKE_DSH_REPLY || 'PONG');",
].join('\n');

function liveFixture(overrides = {}) {
  const root = tempDir('cockpit-dsh-live-');
  const worktree = linkedWorktree(root);
  const stateRoot = path.join(root, 'state');
  const runtimeRoot = path.join(stateRoot, 'dsh-worker');
  const shim = path.join(root, 'npm', 'dsh.cmd');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, '@echo off\r\nrem the shim must never be executed\r\nexit /b 9\r\n');
  const entry = path.join(installRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, FAKE_ENTRY);
  const env = {
    PATH: path.dirname(shim) + path.delimiter + process.env.PATH,
    FAKE_DSH_RECORD: path.join(root, 'argv.json'),
    FAKE_DSH_REPLY: 'PONG',
    DEEPSEEK_API_KEY: 'cockpit-dsh-suite-key-never-used',
    ...overrides,
  };
  return { root, worktree, stateRoot, runtimeRoot, shim, entry, env };
}

test('runs through node and the dsh entry, never through the dsh.cmd shim', async () => {
    const fixture = liveFixture();
    const runner = createDshRunner({ worktree: fixture.worktree, env: fixture.env });
    assert.equal(await runner.check(), true, 'both overlays compose without contacting a provider');
    assert.equal(runner.available(), true, 'available() reports the settled readiness as a boolean');
    assert.equal(runner.writeCapable, true);

    const result = await runner({ prompt: 'Reply with the word PONG.', timeoutMs: 60000 });
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'PONG', 'the shim must have been replaced, not executed');
    assert.equal(result.model, 'deepseek-flash');
    assert.match(String(result.id), /^dshrun-[0-9a-f]{32}$/);
    assert.equal(result.usage, null, 'an unmeasured run reports null, never 0');
    assert.equal(result.partial, false);

    const argv = JSON.parse(fs.readFileSync(fixture.env.FAKE_DSH_RECORD, 'utf8'));
    assert.equal(argv[0], '--profile');
    assert.equal(argv[1], 'headless');
    assert.equal(argv[2], '--patch');
    assert.ok(argv[3].endsWith('toolfree.patch.yml'), 'a read-only turn boots the tool-free overlay');
    assert.equal(argv[4], 'Reply with the word PONG.');
    assert.ok(!argv.some(part => part.toLowerCase().endsWith('dsh.cmd')), 'the shim is never on a spawn argv');

    const telemetry = path.join(fixture.runtimeRoot, 'dsh_telemetry.jsonl');
    const lines = fs.readFileSync(telemetry, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(lines.length >= 3, 'run_start, one request line and run_end are recorded');
    for (const line of lines) {
      assert.equal(line.schema, 'dsh.telemetry/v1');
      assert.equal(line.run_id, result.id);
    }
    assert.ok(lines.some(line => line.event === 'run_end' && line.status === 'ok'));
    assert.doesNotMatch(fs.readFileSync(telemetry, 'utf8'), /PONG|Reply with/,
      'telemetry carries no prompt and no model output');

    const edit = await runner({ prompt: 'change one file', allowEdits: true, timeoutMs: 60000 });
    assert.equal(edit.status, 'completed');
    const editArgv = JSON.parse(fs.readFileSync(fixture.env.FAKE_DSH_RECORD, 'utf8'));
    assert.equal(editArgv[2], '--patch');
    assert.ok(editArgv[3].endsWith('cockpit-dsh.patch.yml'), 'an edit turn boots the edit overlay');
    assert.equal(editArgv[4], 'change one file');

    await runner.close();
  });

test('requires explicit state storage and retains the linked-worktree restriction', () => {
  const root = tempDir('cockpit-dsh-paths-');
  const worktree = linkedWorktree(root);
  const stateRoot = path.join(root, 'state');
  const runtimeRoot = path.join(stateRoot, 'dsh-worker');
  const spawn = () => assert.fail('invalid roots must not spawn');
  assert.throws(() => standaloneRunner({ runtimeRoot, spawn }), /worktree.*explicit/);
  for (const value of [undefined, '', 'relative-runtime']) {
    assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot: value, spawn,
      env: { WAYFARER_DSH_RUNTIME_ROOT: runtimeRoot, MAESTRA_DSH_RUNTIME_ROOT: runtimeRoot },
    }), /runtimeRoot.*explicit/);
  }
  for (const value of [worktree, path.join(worktree, 'state'), installRoot, path.dirname(worktree)]) {
    assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot: value, spawn }), /runtimeRoot/);
  }
  for (const owner of [undefined, '', 'relative']) {
    assert.throws(() => standaloneRunner({ worktree, stateRoot: owner, runtimeRoot, spawn }), /stateRoot.*explicit/);
  }
  for (const owner of [installRoot, worktree, root]) {
    assert.throws(() => standaloneRunner({ worktree, stateRoot: owner, runtimeRoot: path.join(owner, 'dsh-worker'), spawn }), /stateRoot.*separate/);
  }
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot: stateRoot, spawn }), /strictly inside/);
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, protectedRoots: 'bad', spawn }), /protectedRoots/);
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, protectedRoots: ['relative'], spawn }), /protectedRoots/);
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, protectedRoots: [worktree], spawn }), /protected root/);
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, protectedRoots: [runtimeRoot], spawn }), /protected root/);
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, protectedRoots: [path.join(stateRoot, 'dsh-worker', 'private')], spawn }), /protected root/);
  fs.unlinkSync(path.join(worktree, '.git'));
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, spawn }), /linked git worktree/);
  fs.mkdirSync(path.join(worktree, '.git'));
  assert.throws(() => standaloneRunner({ worktree, stateRoot, runtimeRoot, spawn }), /linked git worktree/);
});

test('adapter instances pass isolated state and protection environments without global mutation', async () => {
  const before = JSON.stringify(process.env);
  const roots = [tempDir('cockpit-dsh-env-a-'), tempDir('cockpit-dsh-env-b-')];
  const instances = roots.map((root, index) => {
    const worktree = linkedWorktree(root);
    const stateRoot = path.join(root, 'state');
    const runtimeRoot = path.join(stateRoot, 'dsh-worker');
    const protectedRoot = path.join(root, 'protected');
    const spawn = makeFakeSpawn(() => ({ stdout: checkRecord() }));
    const env = {
      WAYFARER_DSH_PYTHON: `explicit-python-${index}`,
      WAYFARER_DSH_NODE: 'untrusted-node.cmd',
      WAYFARER_DSH_RUNTIME_ROOT: 'ignored-runtime',
      WAYFARER_DSH_STATE_ROOT: 'ignored-state',
      WAYFARER_DSH_PROTECTED_ROOTS: 'ignored-roots',
      MAESTRA_DSH_CORE_ROOT: 'ignored-core', MAESTRA_DSH_CORE_ROOTS: 'ignored-cores',
      WAYFARER_DSH_CORE_ROOT: 'ignored-new-core', MAESTRA_DSH_PYTHON: 'ignored-python',
      PYTHONDONTWRITEBYTECODE: '0',
      GIT_DIR: 'ignored-repository', GIT_WORK_TREE: 'ignored-checkout',
    };
    const original = { ...env };
    const runner = standaloneRunner({ worktree, stateRoot, runtimeRoot, protectedRoots: [protectedRoot], env, spawn });
    assert.deepEqual(env, original);
    const call = bridgeCalls(spawn)[0];
    assert.equal(call.command, `explicit-python-${index}`);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.env.WAYFARER_DSH_NODE, process.execPath);
    assert.equal(call.options.env.WAYFARER_DSH_WORKTREE, worktree);
    assert.equal(call.options.env.WAYFARER_DSH_RUNTIME_ROOT, runtimeRoot);
    assert.equal(call.options.env.WAYFARER_DSH_STATE_ROOT, stateRoot);
    assert.deepEqual(call.options.env.WAYFARER_DSH_PROTECTED_ROOTS.split(path.delimiter),
      [process.platform === 'win32' ? installRoot.toLowerCase() : installRoot, stateRoot, protectedRoot]);
    assert.equal(call.options.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(call.options.env.GIT_DIR, undefined);
    assert.equal(call.options.env.GIT_WORK_TREE, undefined);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(!Object.keys(call.options.env).some(key => /^MAESTRA_DSH_|^WAYFARER_DSH_CORE/i.test(key)));
    return { runner, spawn, worktree };
  });
  for (const { runner } of instances) assert.equal(await runner.check(), true);
  const changed = await instances[0].runner({ prompt: 'hello', worktree: instances[1].worktree });
  assert.equal(changed.kind, 'worktree_mismatch');
  assert.equal(runCall(instances[0].spawn), undefined);
  await Promise.all(instances.map(({ runner }) => runner.close()));
  assert.ok(JSON.stringify(process.env) === before, 'process.env must remain unchanged');
});

test('fake local DSH keeps prompt metacharacters intact and every run home inside explicit state', async () => {
  const fixture = liveFixture({ WAYFARER_DSH_BIN: 'ignored-external-entry.cjs' });
  const protectedRoot = path.join(fixture.root, 'protected');
  const runner = createDshRunner({ worktree: fixture.worktree, runtimeRoot: fixture.runtimeRoot,
    protectedRoots: [protectedRoot], env: fixture.env });
  assert.equal(await runner.check(), true);
  const prompt = 'quotes " and & | > < %PATH% $(whoami) `echo no`\nsecond line';
  assert.equal((await runner({ prompt })).status, 'completed');
  assert.equal(JSON.parse(fs.readFileSync(fixture.env.FAKE_DSH_RECORD, 'utf8')).at(-1), prompt);
  const first = JSON.parse(fs.readFileSync(fixture.env.FAKE_DSH_RECORD + '.env', 'utf8'));
  assert.equal(first.execPath, process.execPath);
  assert.equal(first.stateRoot, fixture.stateRoot);
  assert.equal(first.telemetryDisabled, '1');
  assert.ok(first.protectedRoots.split(path.delimiter).includes(protectedRoot));
  const withinState = value => {
    const relative = path.relative(fixture.runtimeRoot, value);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  };
  withinState(first.runtime);
  withinState(first.home);
  assert.equal((await runner({ prompt: 'another run', allowEdits: true })).status, 'completed');
  const second = JSON.parse(fs.readFileSync(fixture.env.FAKE_DSH_RECORD + '.env', 'utf8'));
  withinState(second.home);
  assert.notEqual(first.home, second.home);
  assert.ok(!fs.existsSync(path.join(fixture.worktree, '.handoff-runtime')));
  assert.ok(!fs.existsSync(path.join(installRoot, '.handoff-runtime')));
  assert.ok(!fs.existsSync(path.join(installRoot, 'wayfarer_dsh', '__pycache__')));
  await runner.close();
});

test('host mount [installation, stateRoot] allows owned DSH state while protecting both roots', async () => {
  const fixture = liveFixture();
  const runner = standaloneRunner({ worktree: fixture.worktree,
    stateRoot: fixture.stateRoot, runtimeRoot: fixture.runtimeRoot,
    protectedRoots: [installRoot, fixture.stateRoot], env: fixture.env });
  assert.equal(await runner.check(), true, JSON.stringify(runner.lastCheck()));
  assert.equal(runner.writeCapable, true);
  assert.equal((await runner({ prompt: 'bounded fake edit', allowEdits: true })).status, 'completed');
  const child = JSON.parse(fs.readFileSync(fixture.env.FAKE_DSH_RECORD + '.env', 'utf8'));
  assert.equal(child.stateRoot, fixture.stateRoot);
  assert.deepEqual(child.protectedRoots.split(path.delimiter),
    [process.platform === 'win32' ? installRoot.toLowerCase() : installRoot, fixture.stateRoot]);
  assert.ok(fs.existsSync(path.join(fixture.runtimeRoot, 'dsh_telemetry.jsonl')));
  assert.equal((await runner({ prompt: 'wrong target', worktree: fixture.stateRoot })).kind, 'worktree_mismatch');
  await runner.close();
});

test('the bridge refuses a protected instruction and ignores obsolete core-root selection', async () => {
    const fixture = liveFixture();
    const runner = createDshRunner({ worktree: fixture.worktree, env: fixture.env });
    await runner.check();

    const refused = await runner({ prompt: 'please edit data/agent_config.json', timeoutMs: 60000 });
    assert.equal(refused.status, 'error');
    assert.equal(refused.kind, 'refused');
    assert.equal(refused.text, 'instruction names a protected file');
    assert.ok(!fs.existsSync(fixture.env.FAKE_DSH_RECORD), 'a refused run spawns nothing');
    const credential = await runner({ prompt: 'please edit .credentials.yaml', timeoutMs: 60000 });
    assert.equal(credential.kind, 'refused');
    assert.ok(!fs.existsSync(fixture.env.FAKE_DSH_RECORD));

    const evil = tempDir('cockpit-dsh-evil-');
    const untrusted = createDshRunner({
      worktree: fixture.worktree,
      env: { ...fixture.env, MAESTRA_DSH_CORE_ROOT: evil },
    });
    assert.equal(await untrusted.check(), true);
    assert.equal(untrusted.available(), true, 'obsolete core-root variables do not select imports');
    const result = await untrusted({ prompt: 'hello', timeoutMs: 60000 });
    assert.equal(result.status, 'completed');
    assert.equal(result.text, 'PONG');

    await runner.close();
    await untrusted.close();
  });
