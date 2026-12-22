'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const path = require('node:path');
const { createAgyWorker, loadAgyWorkerPolicy, DEFAULT_MODEL } = require('../src/workers/cockpit-agy-worker.cjs');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..'), RESEARCH = path.join(ROOT, '.dashboard-build');
const HELP = '--print --mode accept-edits --model --effort --input-format --output-format stream-json --print-timeout --disable-slash-commands --sandbox';
const success = extra => ({ status: 'SUCCESS', response: 'Finished', conversation_id: 'synthetic-id', ...extra });

function fakeSpawn(run, help = HELP) {
  const calls = [], killed = [];
  const spawn = (exe, args, options) => {
    const child = new EventEmitter();
    child.pid = 990001 + calls.length; child.exitCode = null; child.signalCode = null;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const call = { exe, args, options, input: '', child }; calls.push(call);
    child.kill = signal => { killed.push({ pid: child.pid, signal }); close(1); return true; };
    function close(code = 0) {
      if (child.exitCode !== null) return;
      child.exitCode = code; child.stdout.end(); child.stderr.end(); child.emit('close', code);
    }
    const api = {
      event: value => child.stdout.write(JSON.stringify(value) + '\n'),
      raw: value => child.stdout.write(value),
      stderr: value => child.stderr.write(value),
      close, child, call,
    };
    child.stdin = new Writable({
      write(chunk, encoding, callback) { call.input += chunk.toString(); callback(); },
      final(callback) {
        callback();
        setImmediate(() => {
          if (args.includes('--help')) { if (help !== null) { child.stdout.write(help); close(); } }
          else run(api);
        });
      },
    });
    if (/taskkill(?:\.exe)?$/i.test(exe)) setImmediate(() => {
      killed.push({ args });
      const target = calls.find(row => String(row.child.pid) === args[1]);
      if (target) target.child.exitCode = 1;
      close();
    });
    return child;
  };
  return { spawn, calls, killed };
}
function setup(run = api => { api.event(success()); api.close(); }, options = {}) {
  const fake = fakeSpawn(run, options.help);
  const worker = createAgyWorker({ executable: process.execPath, spawn: fake.spawn, worktree: ROOT,
    researchRoots: [RESEARCH], ...options.factory });
  return { fake, worker, run: extra => worker({ prompt: 'SYNTHETIC task', mode: 'plan', ...extra }) };
}

// Positive Build fixtures explicitly attest only their selected synthetic worktree.
function setupBuild(run, options = {}) {
  return setup(run, { ...options, factory: {
    writeVerified: true, verifiedWriteRoots: [ROOT], ...options.factory,
  } });
}
test('readiness verifies help without a model; never confuses accept-edits with permissions', async () => {
  const { worker, fake } = setup();
  assert.equal(worker.available(), false);
  const checked = await worker.check();
  assert.equal(checked.cliReady, true);
  assert.equal(worker.available(), true);
  assert.equal(checked.permissionStatus, 'unverified');
  assert.equal(worker.writeCapable, false);
  assert.deepEqual(fake.calls[0].args, ['--help']);
  assert.equal(fake.calls[0].input, '');
});
test('missing required CLI flags fail before a model process', async () => {
  const { run, fake } = setup(undefined, { help: '--print' });
  const result = await run();
  assert.equal(result.kind, 'unavailable');
  assert.equal(fake.calls.length, 1);
});
test('prompt travels only on stdin; model/mode/effort flags and credential-free environment', async () => {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'SYNTHETIC_SECRET';
  try {
    const { run, fake } = setupBuild();
    const result = await run({ mode: 'build', effort: 'low' });
    assert.equal(result.status, 'completed');
    const call = fake.calls[1];
    assert.ok(JSON.parse(call.input).message.content.includes('SYNTHETIC task'));
    assert.equal(JSON.parse(call.input).event, 'user');
    assert.equal(call.input.trim().split('\n').length, 1);
    assert.equal(call.args.includes('--print'), false);
    assert.ok(!call.args.join(' ').includes('SYNTHETIC task'));
    assert.equal(call.args[call.args.indexOf('--mode') + 1], 'accept-edits');
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'gemini-4-neon-low');
    assert.equal(call.args[call.args.indexOf('--effort') + 1], 'low');
    assert.equal(call.args[call.args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(call.options.env.GEMINI_API_KEY, undefined);
    assert.equal(call.options.env.NODE_OPTIONS, undefined);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.cwd, ROOT);
    assert.ok(!call.args.some(arg => /dangerously|skip-permission|add-dir|conversation/.test(arg)));
  } finally {
    if (previous === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous;
  }
});
test('streaming text and activity omit reasoning, arguments and stderr; final text is not duplicated', async () => {
  const { run } = setup(api => {
    api.event({ type: 'thinking', text: 'HIDDEN_REASONING' });
    api.event({ type: 'message', role: 'assistant', thought: true, content: 'HIDDEN_REASONING' });
    api.event({ type: 'tool_use', name: 'read_file', arguments: { secret: 'PRIVATE_ARG' } });
    api.event({ type: 'message', role: 'assistant', delta: true, content: 'Fin' });
    api.event({ type: 'message', role: 'assistant', delta: true, content: 'ished' });
    api.event({ type: 'tool_result', name: 'read_file', output: 'PRIVATE_TOOL_OUTPUT' });
    api.stderr('PRIVATE_STDERR');
    api.event(success()); api.close();
  });
  const chunks = [], activity = [];
  const result = await run({ onText: value => chunks.push(value), onActivity: value => activity.push(value) });
  assert.equal(result.text, 'Finished');
  assert.equal(chunks.join(''), 'Finished');
  assert.ok(activity.some(row => row.phase === 'tool' && row.tool === 'read_file'));
  assert.doesNotMatch(JSON.stringify({ result, chunks, activity }), /HIDDEN_REASONING|PRIVATE_/);
});
test('actual reported usage is preserved, missing counts stay null rather than calculated', async () => {
  const { run } = setup(api => {
    api.event(success({ usage: { input_tokens: 4, output_tokens: 7, cache_read_tokens: 0, thinking_tokens: 2 } }));
    api.close();
  });
  const result = await run();
  assert.deepEqual(result.usage, { input: 4, output: 7, cached: 0, thinking: 2, total: null });
  assert.equal(result.id, 'synthetic-id');
});
test('missing usage is null; invalid token counts never become numbers', async () => {
  assert.equal((await setup().run()).usage, null);
  const { run } = setup(api => { api.event(success({ usage: { total_tokens: '10', input_tokens: -1 } })); api.close(); });
  assert.deepEqual((await run()).usage, { input: null, output: null, cached: null, thinking: null, total: null });
});
test('denied actions override SUCCESS and remain unavailable after a fresh help check', async () => {
  const { run, worker } = setupBuild(api => {
    api.event(success({ denied_actions: [{ action: 'read_file', display_name: 'synthetic' }] })); api.close();
  });
  const result = await run({ mode: 'build' });
  assert.equal(result.status, 'permission_denied');
  assert.equal(result.partial, true);
  assert.equal(worker.available(), false);
  assert.equal(worker.writeCapable, false);
  assert.equal((await worker.check()).permissionStatus, 'denied');
  assert.equal(worker.available(), false);
});
test('denials remain sticky when an earlier stream event denied but final SUCCESS omits it', async () => {
  const { run } = setup(api => {
    api.event({ type: 'tool_result', status: 'permission_denied', name: 'write_file' });
    api.event(success()); api.close();
  });
  assert.equal((await run()).status, 'permission_denied');
});
test('quota failure preserves partial assistant text without returning diagnostic details', async () => {
  const { run } = setup(api => {
    api.event({ type: 'message', role: 'assistant', delta: true, content: 'Partial analysis' });
    api.stderr('RESOURCE_EXHAUSTED quota PRIVATE_DIAGNOSTIC'); api.close(1);
  });
  const result = await run();
  assert.equal(result.status, 'quota');
  assert.equal(result.partial, true);
  assert.equal(result.text, 'Partial analysis');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DIAGNOSTIC/);
});
test('GenerateContent failure is an error, not research success', async () => {
  const { run } = setup(api => { api.event({ status: 'ERROR', error: 'GenerateContent failed', response: '' }); api.close(); });
  assert.equal((await run()).status, 'error');
});
test('empty and unknown output cannot pass', async () => {
  for (const payload of ['', '{"type":"unknown","text":"not proof"}\n', JSON.stringify(success({ response: '' }))]) {
    const { run } = setup(api => { api.raw(payload); api.close(); });
    assert.equal((await run()).status, 'error');
  }
});
test('pretty final JSON and split UTF-8 are accepted', async () => {
  const { run } = setup(api => {
    const bytes = Buffer.from(JSON.stringify(success({ response: 'Färdig ✓' }), null, 2));
    for (const byte of bytes) api.raw(Buffer.from([byte]));
    api.close();
  });
  assert.equal((await run()).text, 'Färdig ✓');
});
test('nonzero exit preserves final text but never completes', async () => {
  const { run } = setup(api => { api.event(success()); api.close(7); });
  const result = await run();
  assert.equal(result.status, 'error'); assert.equal(result.partial, true); assert.equal(result.text, 'Finished');
});
test('explicit partial results fail honestly', async () => {
  const { run } = setup(api => { api.event(success({ partial: true })); api.close(); });
  assert.equal((await run()).kind, 'partial_result');
});
test('already-cancelled request creates no process', async () => {
  const { run, fake } = setup();
  const controller = new AbortController(); controller.abort();
  assert.equal((await run({ signal: controller.signal })).status, 'cancelled');
  assert.equal(fake.calls.length, 0);
});
test('abort preserves partial text and terminates exactly the owned process tree', async () => {
  const controller = new AbortController();
  const { run, worker, fake } = setup(api => {
    api.event({ type: 'message', role: 'assistant', delta: true, content: 'Partial' });
    controller.abort();
  });
  await worker.check();
  const result = await run({ signal: controller.signal });
  assert.equal(result.status, 'cancelled'); assert.equal(result.partial, true);
  assert.equal(result.text, 'Partial');
  assert.equal(fake.killed.length, 1);
  if (process.platform === 'win32') assert.deepEqual(fake.killed[0].args,
    ['/PID', String(fake.calls[1].child.pid), '/T', '/F']);
});
test('timeout terminates the owned child without replaying a model call', async () => {
  const { run, worker, fake } = setupBuild(() => {});
  await worker.check();
  assert.equal((await run({ mode: 'build', timeoutMs: 15 })).status, 'timeout');
  assert.equal(fake.calls.filter(call => call.args.includes('--input-format')).length, 1);
  assert.equal(fake.killed.length, 1);
});
test('output limit stops the owned process and returns partial status', async () => {
  const { run, worker } = setupBuild(api => api.raw('x'.repeat(4 * 1024 * 1024 + 1)));
  await worker.check();
  const result = await run({ mode: 'build' });
  assert.equal(result.kind, 'output_limit'); assert.equal(result.partial, true);
});
test('research roots are explicit and read-only, selected worktree cannot be replaced', async () => {
  const { run, fake } = setup();
  for (const args of [
    { task: 'research', worktree: ROOT },
    { task: 'research', mode: 'build', worktree: RESEARCH },
    { mode: 'build', worktree: RESEARCH },
    { mode: 'plan', worktree: RESEARCH },
    { worktree: 'relative' },
  ]) assert.equal((await run(args)).kind, 'invalid_request');
  assert.equal(fake.calls.length, 0);
  assert.equal((await run({ task: 'research' })).status, 'completed');
  assert.equal(fake.calls[1].options.cwd, RESEARCH);
  assert.equal(fake.calls[1].args[fake.calls[1].args.indexOf('--mode') + 1], 'plan');
});
test('invalid mode/model/effort/timeout/prompt rejected without process creation', async () => {
  const { run, fake } = setup();
  for (const args of [{ model: 'other/provider' }, { mode: 'unsafe' }, { effort: 'max' },
    { timeoutMs: 0 }, { timeoutMs: NaN }, { prompt: '' }, { prompt: 'a'.repeat(100001) }]) {
    assert.equal((await run(args)).kind, 'invalid_request');
  }
  assert.equal(fake.calls.length, 0);
});
test('consumer callback exceptions cannot disrupt completion', async () => {
  const { run } = setup();
  const result = await run({ onActivity: () => { throw Error('consumer'); }, onText: async () => { throw Error('consumer'); } });
  assert.equal(result.status, 'completed');
});

test('whole-run timeout includes readiness; no model starts while help hangs', async () => {
  const { run, fake } = setup(undefined, { help: null });
  assert.equal((await run({ timeoutMs: 15 })).status, 'timeout');
  assert.equal(fake.calls.filter(call => call.args.includes('--input-format')).length, 0);
  assert.equal(fake.killed.length, 1);
});
test('cancellation interrupts readiness without starting a model', async () => {
  const { run, fake } = setup(undefined, { help: null });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10);
  try {
    assert.equal((await run({ signal: controller.signal })).status, 'cancelled');
    assert.equal(fake.calls.filter(call => call.args.includes('--input-format')).length, 0);
    assert.equal(fake.killed.length, 1);
  } finally { clearTimeout(timer); }
});
test('spawn and stdin errors settle once and never become successful output', async () => {
  for (const fail of [
    api => api.child.emit('error', new Error('PRIVATE_SPAWN_ERROR')),
    api => api.child.stdin.emit('error', new Error('PRIVATE_STDIN_ERROR')),
  ]) {
    const { run, worker } = setup(fail);
    await worker.check();
    const result = await run();
    assert.equal(result.status, 'error');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  }
});

test('documented native events stream response text and unwrap the terminal result', async () => {
  const { run } = setup(api => {
    api.event({ event: 'init', conversation_id: 'native-synthetic', init: { model: DEFAULT_MODEL } });
    api.event({ event: 'step_update', step_update: { step_type: 'user_input', text_delta: 'PRIVATE_PROMPT' } });
    api.event({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'PRIVATE_REASONING' } });
    api.event({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Fin' } });
    api.event({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file',
      state: 'DONE', tool_info: { parameters: { path: 'PRIVATE_PATH' }, output: 'PRIVATE_OUTPUT' } } });
    api.event({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', step_index: 3,
      text_delta: 'ished', usage: { input_tokens: 7, output_tokens: 3 } } });
    api.event({ event: 'result', result: success({ usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } }) });
    api.close();
  });
  const activity = [], chunks = [];
  const result = await run({ onActivity: x => activity.push(x), onText: x => chunks.push(x) });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Finished');
  assert.equal(chunks.join(''), 'Finished');
  assert.equal(result.usage.total, 13);
  assert.equal(activity.find(x => x.phase === 'usage').scope, 'step');
  assert.equal(activity.find(x => x.phase === 'usage').usage.total, null);
  assert.doesNotMatch(JSON.stringify({ result, activity, chunks }), /PRIVATE_/);
});
test('native tool_info permission errors override SUCCESS without exposing arguments', async () => {
  const { run } = setup(api => {
    api.event({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE',
      tool_name: 'read_file', tool_info: { error: { type: 'permission_denied', message: 'PRIVATE_ERROR' } } } });
    api.event({ event: 'result', result: success() }); api.close();
  });
  const result = await run();
  assert.equal(result.status, 'permission_denied');
  assert.equal(result.partial, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ERROR/);
});
test('native stderr soft-denial notice cannot pass on exit zero', async () => {
  const { run } = setup(api => {
    api.stderr('required the command that headless mode cannot prompt for, so it was auto-denied. Add permissions.allow');
    api.event({ event: 'result', result: success() }); api.close();
  });
  assert.equal((await run()).status, 'permission_denied');
});
test('native cancellation statuses remain cancellations with preserved partial response', async () => {
  for (const status of ['CANCELED', 'INTERRUPTED']) {
    const { run } = setup(api => { api.event({ event: 'result', result: success({ status }) }); api.close(); });
    const result = await run();
    assert.equal(result.status, 'cancelled');
    assert.equal(result.partial, true);
  }
});

test('known startup errors return fixed diagnostics, never raw stderr, and no claimed partial edits', async () => {
  const cases = [
    ['Error: --print took "--input-format" as its prompt. PRIVATE_TOKEN', 'AGY_PRINT_ARGUMENT'],
    ['flag needs an argument: --print PRIVATE_TOKEN', 'AGY_MISSING_FLAG_VALUE'],
    ['unknown flag: --PRIVATE_TOKEN', 'AGY_UNSUPPORTED_FLAG'],
    ['terminal sandbox is not supported on Windows PRIVATE_TOKEN', 'AGY_SANDBOX_UNSUPPORTED'],
    ['authentication required PRIVATE_TOKEN', 'AGY_AUTH_REQUIRED'],
  ];
  for (const [stderr, code] of cases) {
    const { run } = setupBuild(api => { api.stderr(stderr); api.close(2); });
    const events = [];
    const result = await run({ mode: 'build', onActivity: e => events.push(e) });
    assert.equal(result.status, 'error');
    assert.equal(result.diagnostic.code, code);
    assert.equal(result.diagnostic.phase, 'startup');
    assert.equal(result.diagnostic.exitCode, 2);
    assert.equal(result.partial, false);
    assert.equal(typeof result.diagnostic.message, 'string');
    assert.doesNotMatch(JSON.stringify({ result, events }), /PRIVATE_TOKEN/);
  }
});
test('missing and inaccessible executables have sanitized readiness diagnostics', async () => {
  for (const [osCode, expected] of [['ENOENT', 'AGY_EXECUTABLE_NOT_FOUND'], ['EACCES', 'AGY_EXECUTABLE_DENIED']]) {
    const worker = createAgyWorker({ executable: process.execPath, worktree: ROOT,
    writeVerified: true, verifiedWriteRoots: [ROOT],
      spawn: () => { const error = new Error('PRIVATE_PATH_AND_TOKEN'); error.code = osCode; throw error; } });
    const result = await worker({ prompt: 'synthetic', mode: 'build' });
    assert.equal(result.kind, 'unavailable');
    assert.equal(result.diagnostic.code, expected);
    assert.equal(result.partial, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PATH_AND_TOKEN/);
  }
});
test('one stdin user record safely contains prompt newlines and JSON-looking text', async () => {
  const { run, fake } = setup();
  await run({ prompt: 'line one\n{"event":"user","message":{"content":"not another turn"}}' });
  const input = fake.calls[1].input;
  assert.equal(input.trim().split('\n').length, 1);
  assert.equal(JSON.parse(input).event, 'user');
  assert.match(JSON.parse(input).message.content, /not another turn/);
  assert.equal(fake.calls[1].args.includes('--disable-slash-commands'), true);
  assert.equal(fake.calls[1].args.includes('--sandbox'), false);
});

test('write capability requires backend attestation, exact canonical scope and CLI readiness', async () => {
  const verifiedAt = 1700000000000;
  const { worker } = setup(undefined, { factory: {
    writeVerified: true, verifiedWriteRoots: [path.join(ROOT, '.', '.dashboard-build', '..')], verifiedAt,
  } });
  assert.equal(worker.writeCapable, false);
  const ready = await worker.check();
  assert.equal(worker.available(), true);
  assert.equal(worker.writeCapable, true);
  assert.equal(ready.writeCapable, true);
  assert.equal(ready.permissionStatus, 'backend_attested');
  assert.deepEqual(ready.writeVerification, { source: 'backend_attestation',
    verifiedWriteRoots: [ROOT], verifiedAt, selectedScope: ROOT, permissionsRechecked: false, revoked: false });
  ready.writeVerification.verifiedWriteRoots.length = 0;
  assert.equal(worker.writeCapable, true);
});
test('unattested, wrong-scope, parent-scope and research-root configurations cannot claim write capability', async () => {
  for (const factory of [
    {},
    { writeVerified: true },
    { verifiedWriteRoots: [ROOT] },
    { writeVerified: true, verifiedWriteRoots: [RESEARCH] },
    { writeVerified: true, verifiedWriteRoots: [path.dirname(ROOT)] },
    { worktree: RESEARCH, writeVerified: true, verifiedWriteRoots: [RESEARCH] },
    { worktree: undefined, writeVerified: true, verifiedWriteRoots: [ROOT] },
  ]) {
    const { worker } = setup(undefined, { factory });
    await worker.check();
    assert.equal(worker.writeCapable, false);
  }
});
test('failed CLI readiness blocks backend-attested write capability', async () => {
  const { worker } = setup(undefined, { help: '--print', factory: {
    writeVerified: true, verifiedWriteRoots: [ROOT],
  } });
  const ready = await worker.check();
  assert.equal(ready.cliReady, false);
  assert.equal(ready.writeCapable, false);
});
test('permission denial revokes attested write readiness and a help check cannot restore it', async () => {
  const { worker, run } = setup(api => {
    api.event(success({ denied_actions: [{ action: 'write_file' }] })); api.close();
  }, { factory: { writeVerified: true, verifiedWriteRoots: [ROOT] } });
  await worker.check();
  assert.equal(worker.writeCapable, true);
  const result = await run({ mode: 'build' });
  assert.equal(result.started, true);
  assert.equal(result.status, 'permission_denied');
  assert.equal(worker.writeCapable, false);
  assert.equal(worker.available(), false);
  const rechecked = await worker.check();
  assert.equal(rechecked.writeCapable, false);
  assert.equal(rechecked.writeVerification.revoked, true);
});
test('per-task fields cannot promote backend write readiness', async () => {
  const { worker, run } = setup();
  await run({ writeVerified: true, verifiedWriteRoots: [ROOT] });
  assert.equal(worker.writeCapable, false);
});
test('started is explicit for task execution and remains false on preflight-only failures', async () => {
  const { run } = setup();
  assert.equal((await run()).started, true);
  assert.equal((await run({ prompt: '' })).started, false);
  const controller = new AbortController(); controller.abort();
  assert.equal((await run({ signal: controller.signal })).started, false);
  const unavailable = setup(undefined, { help: '--print' });
  assert.equal((await unavailable.run()).started, false);
});
test('failed task spawn reports started false; startup rejection after launch reports true', async () => {
  const { fake, worker } = setupBuild();
  await worker.check();
  // A native asynchronous ENOENT has a child object but no process id.
  const baseSpawn = fake.spawn;
  const unavailable = createAgyWorker({ executable: process.execPath, worktree: ROOT,
    writeVerified: true, verifiedWriteRoots: [ROOT],
    spawn(exe, args, options) {
      const child = baseSpawn(exe, args, options);
      if (!args.includes('--help') && !/taskkill/i.test(exe)) {
        child.pid = undefined;
        queueMicrotask(() => { const e = new Error('private'); e.code = 'ENOENT'; child.emit('error', e); });
      }
      return child;
    },
  });
  const result = await unavailable({ prompt: 'synthetic', mode: 'build' });
  assert.equal(result.started, false);
  assert.equal(result.diagnostic.code, 'AGY_EXECUTABLE_NOT_FOUND');
  const launched = setupBuild(api => { api.stderr('unknown flag: --example'); api.close(2); });
  const rejected = await launched.run({ mode: 'build' });
  assert.equal(rejected.started, true);
  assert.equal(rejected.partial, false);
});

test('explicit model/effort mismatch rejects before help or model launch with zero provider input', async () => {
  const { run, fake } = setup();
  const result = await run({ model: 'gemini-4-neon-medium', effort: 'low', mode: 'build' });
  assert.equal(result.kind, 'invalid_request');
  assert.equal(result.diagnostic.code, 'AGY_MODEL_EFFORT_CONFLICT');
  assert.equal(result.diagnostic.phase, 'preflight');
  assert.equal(result.started, false);
  assert.equal(result.partial, false);
  assert.equal(result.usage.input, 0);
  assert.equal(result.usage.total, 0);
  assert.equal(result.usageSource, 'not_invoked');
  assert.equal(fake.calls.length, 0);
});
test('omitted model follows explicit effort; matching explicit model is preserved', async () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh']) {
    for (const explicit of [false, true]) {
      const { run, fake } = setup();
      const expected = 'gemini-4-neon-' + effort;
      const result = await run({ effort, ...(explicit ? { model: expected } : {}) });
      assert.equal(result.status, 'completed');
      assert.equal(result.model, expected);
      assert.equal(fake.calls[1].args[fake.calls[1].args.indexOf('--model') + 1], expected);
      assert.equal(fake.calls[1].args[fake.calls[1].args.indexOf('--effort') + 1], effort);
    }
  }
});
test('native sandbox defaults to inherit without emitting any disable override', async () => {
  const { worker, run, fake } = setup(undefined, { help: HELP.replace(' --sandbox', '') });
  assert.equal((await worker.check()).nativeSandbox, 'inherit');
  assert.equal((await run()).status, 'completed');
  assert.equal(fake.calls[1].args.includes('--sandbox'), false);
  assert.equal(fake.calls[1].args.some(x => /no-sandbox|sandbox=false|skip-permissions/.test(x)), false);
  assert.equal(fake.calls[1].options.env.AGENT_MODE, undefined);
});
test('enable-only native sandbox option requires the flag; disabled settings cannot be requested', async () => {
  const forced = setup(undefined, { factory: { nativeSandbox: 'enabled' } });
  assert.equal((await forced.run()).status, 'completed');
  assert.equal(forced.fake.calls[1].args.includes('--sandbox'), true);
  const unsupported = setup(undefined, {
    help: HELP.replace(' --sandbox', ''), factory: { nativeSandbox: 'enabled' },
  });
  assert.equal((await unsupported.run()).kind, 'unavailable');
  for (const nativeSandbox of ['disabled', false, true]) {
    assert.throws(() => setup(undefined, { factory: { nativeSandbox } }), /nativeSandbox/);
  }
});
test('reported request-review is kept separate from requested accept-edits mode', async () => {
  const { run } = setupBuild(api => {
    api.event({ event: 'init', conversation_id: 'synthetic', init: { permission_mode: 'request-review' } });
    api.event({ event: 'result', result: success() }); api.close();
  });
  const events = [];
  await run({ mode: 'build', onActivity: x => events.push(x) });
  const running = events.find(x => x.phase === 'running');
  assert.equal(running.requestedMode, 'accept-edits');
  assert.equal(running.permissionMode, 'request-review');
});
test('administrator request stays denied with a sanitized diagnostic and revokes write readiness', async () => {
  const { worker, run } = setup(api => {
    api.event({ event: 'result', result: success({ denied_actions: [{ action: 'escalate_admin', display_name: 'Bash' }] }) });
    api.close();
  }, { factory: { writeVerified: true, verifiedWriteRoots: [ROOT] } });
  await worker.check();
  const result = await run({ mode: 'build' });
  assert.equal(result.status, 'permission_denied');
  assert.equal(result.diagnostic.code, 'AGY_ADMIN_APPROVAL_REQUIRED');
  assert.equal(result.started, true);
  assert.equal(worker.writeCapable, false);
});

function policyFixture(t) {
  const tempBase = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tempBase, 'agy-policy-synthetic-'));
  const owned = fs.realpathSync(home);
  assert.equal(path.dirname(owned), tempBase);
  assert.ok(path.basename(owned).startsWith('agy-policy-synthetic-'));
  t.after(() => {
    // Only our uniquely-created temporary fixture; never delete a changed target.
    assert.equal(fs.realpathSync(home), owned);
    assert.equal(path.dirname(owned), tempBase);
    fs.rmSync(owned, { recursive: true, force: true });
  });
  t.mock.method(os, 'homedir', () => owned);
  const workspace = path.join(owned, 'worktree'), sibling = path.join(owned, 'sibling');
  fs.mkdirSync(workspace); fs.mkdirSync(sibling);
  const file = path.join(owned, '.codex', 'wayfarer', 'agy-worker-policy.json');
  const settings = path.join(owned, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{"permissions":{"allow":[]},"synthetic_private":"NOT_FOR_OUTPUT"}');
  const executable = path.join(owned, 'agy.exe');
  fs.writeFileSync(executable, 'synthetic CLI bytes; never executable');
  const hash = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const record = { writeVerified: true, verifiedWriteRoots: [workspace], verifiedAt: 1700000000000 };
  const write = patch => fs.writeFileSync(file, JSON.stringify({ ...record, ...patch }));
  return { home: owned, workspace, sibling, file, settings, executable, hash, record, write };
}
test('durable policy missing/default-unattested records fail closed', t => {
  const f = policyFixture(t);
  let result = loadAgyWorkerPolicy(undefined, f.workspace, f.executable);
  assert.equal(result.writeVerified, false);
  assert.equal(result.policyStatus.accepted, false);
  f.write({ writeVerified: false, verifiedWriteRoots: [], verifiedAt: null });
  result = loadAgyWorkerPolicy(undefined, f.workspace, f.executable);
  assert.equal(result.writeVerified, false);
  assert.equal(result.policyStatus.recordValid, true);
  assert.deepEqual(result.verifiedWriteRoots, []);
});
test('valid default durable policy scopes options to the exact canonical selected worktree', async t => {
  const f = policyFixture(t);
  f.write({ verifiedWriteRoots: [f.workspace, f.sibling] });
  const policy = loadAgyWorkerPolicy(undefined, path.join(f.workspace, '.'), f.executable);
  assert.equal(policy.writeVerified, true);
  assert.deepEqual(policy.verifiedWriteRoots, [fs.realpathSync(f.workspace)]);
  assert.equal(policy.verifiedAt, f.record.verifiedAt);
  assert.equal(policy.policyStatus.accepted, true);
  assert.equal(policy.policyStatus.hashesChecked, false);
  const fake = fakeSpawn(api => { api.event(success()); api.close(); });
  const worker = createAgyWorker({ ...policy, worktree: f.workspace, executable: f.executable, spawn: fake.spawn });
  assert.equal(worker.writeCapable, false);
  await worker.check();
  assert.equal(worker.writeCapable, true);
});
test('policy rejects wrong/sibling/ancestor/descendant scope and absent selection', t => {
  const f = policyFixture(t);
  f.write();
  const child = path.join(f.workspace, 'child'); fs.mkdirSync(child);
  for (const selected of [undefined, f.sibling, f.home, child]) {
    const policy = loadAgyWorkerPolicy(f.file, selected, f.executable);
    assert.equal(policy.writeVerified, false);
    assert.equal(policy.policyStatus.scopeMatched, false);
  }
  f.write({ verifiedWriteRoots: [f.home] });
  assert.equal(loadAgyWorkerPolicy(f.file, f.workspace, f.executable).writeVerified, false);
});
test('both optional hashes must match; CLI and settings drift revoke loaded attestation', t => {
  const f = policyFixture(t);
  const executableSha256 = f.hash(f.executable), settingsSha256 = f.hash(f.settings);
  f.write({ executableSha256, settingsSha256 });
  let policy = loadAgyWorkerPolicy(f.file, f.workspace, f.executable);
  assert.equal(policy.writeVerified, true);
  assert.equal(policy.policyStatus.hashesChecked, true);
  assert.equal(policy.policyStatus.hashesMatch, true);
  assert.doesNotMatch(JSON.stringify(policy), new RegExp(executableSha256 + '|' + settingsSha256 + '|NOT_FOR_OUTPUT'));
  fs.appendFileSync(f.executable, 'changed');
  policy = loadAgyWorkerPolicy(f.file, f.workspace, f.executable);
  assert.equal(policy.writeVerified, false);
  assert.equal(policy.policyStatus.hashesMatch, false);
  f.write({ executableSha256: f.hash(f.executable), settingsSha256 });
  fs.appendFileSync(f.settings, ' ');
  policy = loadAgyWorkerPolicy(f.file, f.workspace, f.executable);
  assert.equal(policy.writeVerified, false);
  assert.equal(policy.policyStatus.hashesMatch, false);
});
test('optional single hash is checked; unreadable/missing hash target fails closed', t => {
  const f = policyFixture(t);
  f.write({ settingsSha256: f.hash(f.settings) });
  assert.equal(loadAgyWorkerPolicy(f.file, f.workspace, f.executable).writeVerified, true);
  fs.unlinkSync(f.settings);
  assert.equal(loadAgyWorkerPolicy(f.file, f.workspace, f.executable).writeVerified, false);
  f.write({ executableSha256: f.hash(f.executable) });
  assert.equal(loadAgyWorkerPolicy(f.file, f.workspace, path.join(f.home, 'missing.exe')).writeVerified, false);
});
test('strict policy schema and byte limit reject malformed or expansive records', t => {
  const f = policyFixture(t);
  const invalid = [
    { ...f.record, extra: true }, { ...f.record, writeVerified: 'true' },
    { ...f.record, verifiedAt: 'yesterday' }, { ...f.record, verifiedAt: null },
    { ...f.record, verifiedWriteRoots: ['relative'] }, { ...f.record, verifiedWriteRoots: [f.workspace, f.workspace] },
    { ...f.record, verifiedWriteRoots: Array(33).fill(f.workspace) },
    { ...f.record, executableSha256: 'not-a-hash' }, { ...f.record, settingsSha256: null },
    { writeVerified: true, verifiedWriteRoots: [f.workspace] }, [], null,
  ];
  for (const record of invalid) {
    fs.writeFileSync(f.file, JSON.stringify(record));
    assert.equal(loadAgyWorkerPolicy(f.file, f.workspace, f.executable).writeVerified, false);
  }
  for (const text of ['{broken', ' '.repeat(16 * 1024) + JSON.stringify(f.record)]) {
    fs.writeFileSync(f.file, text);
    assert.equal(loadAgyWorkerPolicy(f.file, f.workspace, f.executable).writeVerified, false);
  }
});

test('Build execution rejects unattested and wrong-scope callers before help or task spawn', async () => {
  for (const factory of [{}, { writeVerified: true }, { verifiedWriteRoots: [ROOT] },
    { writeVerified: true, verifiedWriteRoots: [RESEARCH] },
    { writeVerified: true, verifiedWriteRoots: [path.dirname(ROOT)] },
    { worktree: undefined, writeVerified: true, verifiedWriteRoots: [ROOT] }]) {
    const { run, fake } = setup(undefined, { factory });
    const result = await run({ mode: 'build', worktree: ROOT,
      writeVerified: true, verifiedWriteRoots: [ROOT] });
    assert.equal(result.status, 'permission_denied');
    assert.equal(result.diagnostic.code, 'AGY_WRITE_NOT_VERIFIED');
    assert.equal(result.started, false);
    assert.equal(result.partial, false);
    assert.equal(fake.calls.length, 0);
  }
});
test('Build execution cannot use CLI readiness or per-task attestation to bypass the guard', async () => {
  const { run, worker, fake } = setup();
  await worker.check();
  const before = fake.calls.length;
  const result = await run({ mode: 'build', writeVerified: true, verifiedWriteRoots: [ROOT] });
  assert.equal(result.status, 'permission_denied');
  assert.equal(result.started, false);
  assert.equal(fake.calls.length, before);
  // A failed attestation check does not prevent a permitted Plan task.
  assert.equal((await run({ mode: 'plan' })).status, 'completed');
});
test('Build revocation prevents a later direct call from spawning while Plan remains usable', async () => {
  let calls = 0;
  const { run, fake, worker } = setup(api => {
    api.event(success(++calls === 1 ? { denied_actions: [{ action: 'write_file' }] } : {}));
    api.close();
  }, { factory: { writeVerified: true, verifiedWriteRoots: [ROOT] } });
  const first = await run({ mode: 'build' });
  assert.equal(first.status, 'permission_denied');
  assert.equal(first.started, true);
  const before = fake.calls.length;
  const refused = await run({ mode: 'build' });
  assert.equal(refused.diagnostic.code, 'AGY_WRITE_REVOKED');
  assert.equal(refused.started, false);
  assert.equal(refused.partial, false);
  assert.equal(fake.calls.length, before);
  await worker.check();
  const afterHelp = fake.calls.length;
  assert.equal((await run({ mode: 'build' })).started, false);
  assert.equal(fake.calls.length, afterHelp);
  assert.equal((await run({ mode: 'plan' })).status, 'completed');
});

