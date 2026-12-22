'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { CapabilityLedger } = require('../src/chat/planning/capability-ledger.cjs');
const { DelegationRunner, outcomeBy } = require('../src/chat/planning/delegation.cjs');
const { WorkerAttempt } = require('../src/chat/planning/worker-attempt.cjs');

const liveCall = () => ({ signal: new AbortController().signal, timedOut: () => false });

function setup({ finish = async () => {} } = {}) {
  const log = [];
  const children = {
    persist: async () => ({ id: 'child', messages: [], activeTurn: null }),
    finish: async (child, record) => { log.push(['finish', record.status]); await finish(); },
  };
  const sessions = { save: async () => {}, checkpointProgress() {} };
  return { log, delegations: new DelegationRunner({ sessions, children }) };
}

const spec = extra => ({ cap: { session: {} }, call: liveCall(), tool: 'flash_inspect', prompt: 'look', provider: 'p',
  model: 'm', failureText: (value, kind) => `failed (${kind})`, ...extra });

test('success is the tool rule alone, and never survives an abort or an empty answer', () => {
  const explicit = outcomeBy(status => status === 'completed');
  const lenient = outcomeBy(status => ['completed', 'ok'].includes(status));
  const run = extra => ({ value: { status: 'ok', text: 'answer' }, aborted: false, timedOut: false, ...extra });
  assert.equal(explicit(run()).ok, false);
  assert.equal(lenient(run()).ok, true);
  assert.deepEqual(lenient(run({ aborted: true, timedOut: true })), { ok: false, kind: 'timeout', status: 'timeout' });
  assert.equal(lenient(run({ value: { status: 'ok', text: '  ' } })).ok, false);
});

test('usage is billed before the result is stored, so a store fault never loses it', async () => {
  const { log, delegations } = setup({ finish: async () => { throw new Error('disk full'); } });
  const result = await delegations.run(spec({ judge: outcomeBy(status => status === 'completed'),
    start: () => ({ status: 'completed', text: 'done' }), bill: () => log.push(['bill']) }));
  assert.deepEqual(log, [['bill'], ['finish', 'completed']]);
  assert.deepEqual(result, { text: 'The delegation result could not be recorded.', isError: true });
});

test('a worker that throws is a failed delegation, not a rejected request', async () => {
  const { delegations } = setup();
  const result = await delegations.run(spec({ judge: outcomeBy(() => true), start: () => { throw new Error('private path'); } }));
  assert.deepEqual(result, { text: 'failed (error)', isError: true });
});

test('admission checks and takes a slot in one step', () => {
  const ledger = new CapabilityLedger({ nativeProfile: false, nativeBudget: { maxRequests: 1, maxCostUsd: 1, reserveUsd: 1 },
    sessions: { save: async () => {}, checkpointProgress() {} } });
  const cap = { budget: ledger.budgetFor('turn'), native: false, reviewBudget: null };
  assert.equal(ledger.pauseReasonFor(cap), null);
  assert.equal(ledger.admit(cap, { isServiceCall: false }), null);
  assert.equal(ledger.pauseReasonFor(cap), 'requests');
});

test('a successful worker answer is scrubbed of secrets', async () => {
  const token = 'ghp_' + 'a'.repeat(36);
  const attempts = new WorkerAttempt({ timeoutMs: 1000, onUsage: null, children: { reportUsage() {} },
    ledger: { chargeWorkerCost() {} },
    workers: { flashRunner: async () => ({ status: 'completed', text: `found ${token}` }) } });
  const run = attempts.start({ route: 'flash', task: { task: 'look', kind: 'inspect' }, target: { worktree: 'w', writes: false },
    child: { mode: 'plan', job: {}, activeTurn: null }, cap: {}, call: liveCall(), onEvent() {}, reservation: null, usageId: 'id' });
  const result = await run.settle({});
  assert.equal(result.ok, true);
  assert.ok(!result.text.includes(token));
});
