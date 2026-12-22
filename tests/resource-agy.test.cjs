'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { readAgyQuota, normalizeAgyQuota, normalizeAgyUsage } = require('../src/telemetry/resource-agy.cjs');

function response(remaining = 0.9536) {
  return { status: 'SUCCESS', conversation_id: '', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: remaining, reset_time: '2026-09-18T01:28:12Z' },
    ] }] } } };
}
function fakeSpawn(run) {
  const calls = [];
  const spawn = (...args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    calls.push({ args, child });
    setImmediate(() => run?.(child));
    return child;
  };
  return { spawn, calls };
}
const options = { home: 'C:\\Users\\quota-test', platform: 'win32', now: () => 12345 };

test('quota: zero and full remaining are observations; missing data is unknown', () => {
  for (const remaining of [0, 1, 0.9536]) {
    const value = normalizeAgyQuota(response(remaining), 12345);
    assert.equal(value.status, 'observed');
    assert.equal(value.at, 12345);
    const bucket = value.groups[0].buckets[0];
    assert.equal(bucket.remainingPercent, remaining * 100);
    assert.equal(bucket.usedPercent, 100 - remaining * 100);
    assert.equal(bucket.resetsAt, Date.parse('2026-09-18T01:28:12Z'));
  }
  for (const raw of [null, {}, { usage: { input_tokens: 0 } }, response(undefined)]) {
    if (raw?.command) delete raw.command.data.groups[0].buckets[0].remaining_fraction;
    assert.deepEqual(normalizeAgyQuota(raw, 12345), { status: 'unknown', at: 12345, groups: [] });
  }
  assert.equal(normalizeAgyUsage(response()), null, 'control-command zeros never become usage');
});

test('quota: malformed numbers, dates, groups and command failures are rejected', () => {
  for (const bad of [null, '0', '', false, -0.1, 1.1, NaN, Infinity]) {
    assert.equal(normalizeAgyQuota(response(bad)).status, 'unknown');
  }
  for (const mutate of [
    v => { v.status = 'ERROR'; },
    v => { v.command.name = 'infer'; },
    v => { v.command.data.groups = []; },
    v => { v.command.data.groups[0].buckets = []; },
    v => { v.command.data.groups[0].buckets[0].reset_time = 'invalid'; },
    v => { v.command.data.groups[0].buckets[0].id = {}; },
    v => { v.command.data.groups = Array(31).fill(v.command.data.groups[0]); },
  ]) {
    const raw = response(); mutate(raw);
    assert.equal(normalizeAgyQuota(raw).status, 'unknown');
  }
});

test('reader: absolute Windows executable and fixed non-inference command, closed stdin', async () => {
  const stub = fakeSpawn(child => {
    child.stdout.write(JSON.stringify(response()));
    child.emit('close', 0);
  });
  const observed = await readAgyQuota({ ...options, spawn: stub.spawn });
  assert.equal(observed.status, 'observed');
  assert.equal(stub.calls.length, 1);
  const { args, child } = stub.calls[0];
  assert.equal(args[0], 'C:\\Users\\quota-test\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.deepEqual(args[1], ['--print', '/usage', '--output-format', 'json', '--print-timeout', '30s']);
  assert.deepEqual(args[2], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(child.stdin.readableLength, 0, 'no prompt or input is sent');
});

test('reader: timeout kills only its child and resolves without waiting for close', async () => {
  const stub = fakeSpawn();
  assert.equal((await readAgyQuota({ ...options, spawn: stub.spawn, timeoutMs: 10 })).status, 'unavailable');
  assert.equal(stub.calls[0].child.killed, true);
});

test('reader: timeout override cannot exceed thirty seconds', async () => {
  const original = global.setTimeout;
  const delays = [];
  global.setTimeout = (callback, delay) => { delays.push(delay); return original(callback, 1); };
  try {
    await readAgyQuota({ ...options, spawn: fakeSpawn().spawn, timeoutMs: 999999 });
    assert.deepEqual(delays, [30000]);
  } finally { global.setTimeout = original; }
});

test('reader: stdout and stderr share a byte limit; oversized output kills child', async () => {
  for (const stream of ['stdout', 'stderr']) {
    const stub = fakeSpawn(child => { child.stdout.write('12345'); child[stream].write('678901'); });
    const value = await readAgyQuota({ ...options, spawn: stub.spawn, maxOutputBytes: 10 });
    assert.deepEqual(value, { status: 'unavailable', at: 12345, groups: [] });
    assert.equal(stub.calls[0].child.killed, true);
  }
});

test('reader: errors, nonzero exit, malformed JSON, unsupported hosts never leak output', async () => {
  for (const run of [
    child => child.emit('error', new Error('SECRET login path')),
    child => { child.stdout.write('SECRET'); child.emit('close', 0); },
    child => { child.stdout.write(JSON.stringify(response())); child.emit('close', 1); },
  ]) {
    const value = await readAgyQuota({ ...options, spawn: fakeSpawn(run).spawn });
    assert.deepEqual(value, { status: 'unavailable', at: 12345, groups: [] });
  }
  assert.equal((await readAgyQuota({ ...options, spawn: () => { throw Error('SECRET'); } })).status, 'unavailable');
  const stub = fakeSpawn();
  for (const override of [{ platform: 'linux' }, { home: 'relative' }]) {
    assert.equal((await readAgyQuota({ ...options, ...override, spawn: stub.spawn })).status, 'unavailable');
  }
  assert.equal(stub.calls.length, 0);
});

test('usage: actual counters only; absent total is null and cache may exceed input', () => {
  const value = { model: 'gemini-3.8-flash', usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 20, thinking_tokens: 3 } };
  assert.deepEqual(normalizeAgyUsage(value, 'run-1'), { id: 'run-1', model: value.model, input: 10, output: 2, cached: 20, total: null, thinking: 3 });
  assert.equal(normalizeAgyUsage({ ...value, usage: {} }, 'run-1'), null);
  for (const bad of ['1', -1, 1.5, Infinity, NaN, false]) {
    assert.equal(normalizeAgyUsage({ ...value, usage: { ...value.usage, total_tokens: bad } }, 'run-1'), null);
  }
  assert.equal(normalizeAgyUsage(value, ''), null);
});
