'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { workerSchema, validateWorkerTask, createWorkerRouting } = require('../src/chat/cockpit-worker-routing.cjs');
const { normalizeAgyQuota } = require('../src/telemetry/resource-agy.cjs');
const START = Date.parse('2026-09-12T00:00:00Z');
const MIN = 60000;
const ALL = { agy: true, agyWrite: true, flash: true, dsh: true };
const quota = (at, buckets, name = 'Gemini Models') => ({ status: 'observed', at,
  groups: [{ name, buckets: buckets.map(([remainingPercent, resetsAt]) => ({ remainingPercent, resetsAt })) }] });
function fixture(options = {}) {
  let time = START;
  const router = createWorkerRouting({ now: () => time, ...options });
  return { ...router, advance: ms => { time += ms; },
    pick: (extra = {}) => router.choose({ kind: 'inspect', mode: 'plan', capabilities: ALL, ...extra }) };
}
const rejects = fn => assert.throws(fn, error => error.code === 'invalid_arguments');

test('schema and validator constrain mode, fields and normalized text without mutating input', () => {
  assert.deepEqual(workerSchema('plan').properties.kind.enum, ['research', 'inspect']);
  assert.deepEqual(workerSchema('build').properties.kind.enum, ['research', 'inspect', 'implement', 'test']);
  assert.deepEqual(workerSchema().required, ['task', 'kind']);
  assert.equal(workerSchema().additionalProperties, false);
  const input = Object.freeze({ task: '  inspect\ncode  ', kind: 'inspect', expectedDeliverable: '  findings  ' });
  assert.deepEqual(validateWorkerTask(input, 'plan'), { task: 'inspect\ncode', kind: 'inspect', expectedDeliverable: 'findings' });
  assert.equal(validateWorkerTask({ task: 'x'.repeat(8000), kind: 'implement', expectedDeliverable: 'y'.repeat(2000) }, 'build').task.length, 8000);
  for (const args of [null, [], {}, { task: ' ', kind: 'inspect' }, { task: 3, kind: 'inspect' },
    { task: 'x'.repeat(8001), kind: 'inspect' }, { task: 'x', kind: 'bogus' },
    { task: 'x', kind: 'inspect', expectedDeliverable: null },
    { task: 'x', kind: 'inspect', expectedDeliverable: 'x'.repeat(2001) },
    { task: 'x', kind: 'inspect', extra: true }, { task: 'x', kind: 'inspect', [Symbol()]: 1 }])
    rejects(() => validateWorkerTask(args, 'build'));
  for (const kind of ['implement', 'test']) rejects(() => validateWorkerTask({ task: 'x', kind }, 'plan'));
  rejects(() => workerSchema('unknown')); rejects(() => validateWorkerTask({ task: 'x', kind: 'inspect' }, 'unknown'));
});

test('an explicit worktree is optional, must look absolute, and travels into the validated task', () => {
  assert.equal(workerSchema().properties.worktree.type, 'string');
  const noWorktree = validateWorkerTask({ task: 'x', kind: 'inspect' }, 'plan');
  assert.equal(Object.hasOwn(noWorktree, 'worktree'), false);
  for (const worktree of ['/abs/posix/path', 'C:\\Windows\\Style\\Path', 'D:/mixed/style', '\\\\server\\share\\wt']) {
    assert.deepEqual(validateWorkerTask({ task: 'x', kind: 'implement', worktree }, 'build'),
      { task: 'x', kind: 'implement', worktree });
  }
  for (const worktree of ['relative/path', '../escape', '', '   ', 42, null, true, 'x'.repeat(4097)])
    rejects(() => validateWorkerTask({ task: 'x', kind: 'implement', worktree }, 'build'));
});

test('AGY first for every matching capability; implementation and tests require agyWrite', () => {
  const f = fixture();
  for (const kind of ['research', 'inspect', 'implement', 'test']) {
    assert.equal(f.pick({ kind, mode: 'build' }).provider, 'agy');
    assert.equal(f.pick({ kind, mode: 'build', capabilities: { ...ALL, agyWrite: false } }).provider,
      ['implement', 'test'].includes(kind) ? 'dsh' : 'agy');
  }
  assert.equal(f.pick({ capabilities: { ...ALL, agy: false, agyWrite: true } }).provider, 'flash');
  assert.equal(f.pick({ capabilities: { ...ALL, agy: 'true' } }).provider, 'flash');
  rejects(() => f.pick({ kind: 'test' }));
});

test('fallbacks use Flash for inspect, DSH for implement/test, native lead for research', () => {
  const f = fixture();
  for (const [kind, expected] of [['inspect', 'flash'], ['research', 'lead'], ['implement', 'dsh'], ['test', 'dsh']]) {
    assert.equal(f.pick({ kind, mode: 'build', capabilities: { ...ALL, agy: false } }).provider, expected);
    assert.equal(f.pick({ kind, mode: 'build', capabilities: {} }).provider, 'lead');
  }
});

test('actual normalized resources.agy.quota: positive availability, exhaustion and unrelated groups', () => {
  const actual = remaining_fraction => normalizeAgyQuota({ status: 'SUCCESS', command: { name: 'usage', data: {
    groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining',
      window: 'weekly', remaining_fraction, reset_time: new Date(START + 60 * MIN).toISOString() }] }] } } }, START);
  assert.equal(fixture().pick({ quota: actual(0.08) }).provider, 'agy', '92% used is not exhaustion');
  assert.equal(fixture().pick({ quota: actual(0.92) }).provider, 'agy');
  assert.equal(fixture().pick({ quota: actual(0) }).provider, 'flash');
  for (const name of ['Claude Models', 'GPT Models'])
    assert.equal(fixture().pick({ quota: quota(START, [[0, START + MIN]], name) }).provider, 'agy');
});

test('unknown/stale/future/expired/malformed quota never invents exhaustion; readiness still required', () => {
  for (const q of [undefined, {}, { status: 'unknown', at: START, groups: [] },
    quota(START - 5 * MIN - 1, [[0, START + MIN]]), quota(START + 1, [[0, START + MIN]]),
    quota(START, [[0, START]]), quota(START, [[null, START + MIN]]),
    quota(START, [['0', START + MIN]]), quota(START, [[NaN, START + MIN]]),
    quota(START, [[Infinity, START + MIN]])]) {
    assert.equal(fixture().pick({ quota: q }).provider, 'agy');
    assert.equal(fixture().pick({ quota: q, capabilities: {} }).provider, 'lead');
  }
  assert.equal(fixture().pick({ quota: quota(START - 5 * MIN, [[0, START + MIN]]) }).provider, 'flash');
  assert.equal(fixture().pick({ quota: quota(START, [[-1, START + MIN]]) }).provider, 'flash');
  for (const key of ['observedAt', 'observedat']) {
    const q = quota(START, [[0, START + MIN]]); delete q.at; q[key] = START;
    q.groups[0].buckets[0].resetAt = q.groups[0].buckets[0].resetsAt;
    delete q.groups[0].buckets[0].resetsAt;
    assert.equal(fixture().pick({ quota: q }).provider, 'flash');
  }
});

test('exhausted Gemini windows hold until the latest reset, ignoring positive and other-provider windows', () => {
  const f = fixture();
  const q = quota(START, [[0, START + MIN], [0, START + 10 * MIN], [80, START + 100 * MIN]]);
  q.groups.push(...quota(START, [[0, START + 200 * MIN]], 'Claude Models').groups);
  assert.equal(f.pick({ quota: q, phaseId: 'first' }).provider, 'flash');
  f.advance(6 * MIN);
  assert.equal(f.pick({ phaseId: 'second' }).provider, 'flash', 'reset survives stale telemetry');
  f.advance(4 * MIN);
  assert.equal(f.pick({ quota: q, phaseId: 'third' }).provider, 'agy');
  assert.equal(f.pick({ phaseId: 'first' }).provider, 'flash', 'old phase never flaps back');
});

for (const status of ['quota', 'permission_denied', 'unavailable', 'timeout']) {
  test(`${status}: runtime cooldown expires for new phases but not the failed phase`, () => {
    const f = fixture();
    assert.equal(f.pick({ phaseId: 'failed' }).provider, 'agy');
    f.observe({ provider: 'agy', status, phaseId: 'failed' });
    assert.equal(f.pick({ phaseId: 'failed' }).provider, 'flash');
    f.advance(5 * MIN - 1); assert.equal(f.pick({ phaseId: 'waiting' }).provider, 'flash');
    f.advance(1); assert.equal(f.pick({ phaseId: 'new' }).provider, 'agy');
    assert.equal(f.pick({ phaseId: 'failed' }).provider, 'flash');
    assert.equal(f.pick({ phaseId: 'waiting' }).provider, 'flash');
  });
}

test('explicit runtime retry/reset uses earliest valid time; invalid hints use the default', () => {
  const f = fixture();
  f.observe({ provider: 'agy', status: 'timeout', resetsAt: START + 10 * MIN, retryAfterMs: MIN });
  f.advance(MIN - 1); assert.equal(f.pick().provider, 'flash');
  f.advance(1); assert.equal(f.pick().provider, 'agy');
  const g = fixture();
  g.observe({ provider: 'agy', status: 'quota', resetsAt: new Date(START + MIN).toISOString(), retryAfterMs: 10 * MIN });
  g.advance(MIN); assert.equal(g.pick().provider, 'agy');
  for (const hints of [{ resetsAt: 'bad', retryAfterMs: -1 }, { resetsAt: START, retryAfterMs: '0' }]) {
    const h = fixture(); h.observe({ provider: 'agy', status: 'unavailable', ...hints });
    h.advance(5 * MIN - 1); assert.equal(h.pick().provider, 'flash');
    h.advance(1); assert.equal(h.pick().provider, 'agy');
  }
});

test('fallback is sticky without observe; losing fallback moves to lead and never oscillates', () => {
  const f = fixture();
  assert.equal(f.pick({ phaseId: 'one', capabilities: { ...ALL, agy: false } }).provider, 'flash');
  assert.equal(f.pick({ phaseId: 'one' }).provider, 'flash');
  f.observe({ provider: 'flash', status: 'unavailable', phaseId: 'one' });
  assert.equal(f.pick({ phaseId: 'one' }).provider, 'lead');
  f.advance(10 * MIN);
  assert.equal(f.pick({ phaseId: 'one' }).provider, 'lead');
  assert.equal(f.pick({ phaseId: 'two' }).provider, 'agy');
});

test('phase failure applies across kinds while fallback roles remain capability-correct', () => {
  const f = fixture(); f.observe({ provider: 'agy', status: 'timeout', phaseId: 'phase' }); f.advance(5 * MIN);
  for (const [kind, expected] of [['research', 'lead'], ['inspect', 'flash'], ['implement', 'dsh'], ['test', 'dsh']])
    assert.equal(f.pick({ mode: 'build', kind, phaseId: 'phase' }).provider, expected);
  f.observe({ provider: 'dsh', status: 'permission_denied', phaseId: 'phase' });
  assert.equal(f.pick({ mode: 'build', kind: 'test', phaseId: 'phase' }).provider, 'lead');
});

test('success and unknown statuses/providers do not clear failure cooldown; custom cooldown and zero retry work', () => {
  const f = fixture({ cooldownMs: 1000 });
  f.observe({ provider: 'agy', status: 'timeout' });
  f.observe({ provider: 'agy', status: 'success' });
  f.observe({ provider: 'deepseek', status: 'quota' });
  f.observe({ provider: 'agy', status: 'generic_error' });
  f.advance(999); assert.equal(f.pick().provider, 'flash');
  f.advance(1); assert.equal(f.pick().provider, 'agy');
  f.observe({ provider: 'agy', status: 'quota', retryAfterMs: 0, phaseId: 'failed' });
  assert.equal(f.pick({ phaseId: 'new' }).provider, 'agy');
  assert.equal(f.pick({ phaseId: 'failed' }).provider, 'flash');
});

test('invalid router options and phase ids fail explicitly; callers retain their objects', () => {
  rejects(() => createWorkerRouting({ cooldownMs: 0 }));
  rejects(() => createWorkerRouting({ now: 1 }));
  const f = fixture(); rejects(() => f.pick({ phaseId: '' }));
  const input = Object.freeze({ kind: 'inspect', mode: 'plan', phaseId: 'same', capabilities: Object.freeze({ ...ALL }) });
  const one = f.choose(input); one.provider = 'deepseek';
  assert.equal(f.choose(input).provider, 'agy');
});


test('a fallback latches AGY out across task kinds and modes for the whole phase', () => {
  const f = fixture();
  assert.equal(f.pick({ phaseId: 'mixed', capabilities: { ...ALL, agy: false } }).provider, 'flash');
  assert.equal(f.pick({ phaseId: 'mixed', kind: 'research' }).provider, 'lead');
  assert.equal(f.pick({ phaseId: 'mixed', kind: 'implement', mode: 'build' }).provider, 'dsh');
  assert.equal(f.pick({ phaseId: 'fresh', kind: 'implement', mode: 'build' }).provider, 'agy');
});

test('missing reset recovers after freshness expires, and later shorter failures cannot shorten quota hold', () => {
  const f = fixture();
  const q = quota(START, [[0, undefined]]);
  assert.equal(f.pick({ quota: q }).provider, 'flash');
  f.advance(5 * MIN + 1);
  assert.equal(f.pick({ quota: q }).provider, 'agy');
  const g = fixture();
  g.pick({ quota: quota(START, [[0, START + 10 * MIN]]) });
  g.observe({ provider: 'agy', status: 'timeout', retryAfterMs: MIN });
  g.advance(5 * MIN);
  assert.equal(g.pick().provider, 'flash');
  g.advance(5 * MIN);
  assert.equal(g.pick().provider, 'agy');
});
