'use strict';

// Focused regressions for the cockpit memory ledger. Every case runs against
// its own throwaway directory under os.tmpdir(): no fixture touches the
// repository, the network or a child process, and the reopen case uses the same
// file path twice to prove durability.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMemoryLedger, MemoryLedgerError, LIMITS, SCOPES } = require('../src/chat/cockpit-memory.cjs');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-memory-'));
const CLOCK = 1_700_000_000_000;
let seq = 0;

after(() => {
  for (const ledger of OPENED) { try { ledger.close(); } catch { /* already closed */ } }
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

function dbPath(name) { return path.join(ROOT, `${name}-${++seq}.db`); }
const OPENED = [];
function fixedLedger(name, options = {}) {
  const ledger = createMemoryLedger({ dbPath: dbPath(name), now: () => CLOCK, ...options });
  OPENED.push(ledger);
  return ledger;
}
function rejects(fn, code) {
  assert.throws(fn, error => error instanceof MemoryLedgerError && error.code === code, `expected MemoryLedgerError(${code})`);
}
function ids(rows) { return rows.map(row => row.id); }

test('remember/get/update keep scope, identifiers, provenance and confirmation', () => {
  const ledger = fixedLedger('crud');
  const rows = SCOPES.map(scope => ledger.remember({
    scope,
    content: `${scope} content`,
    projectId: 'proj-a',
    sessionId: 'sess-1',
    provider: 'codex',
    provenance: 'operator',
    confidence: 0.8,
    userConfirmed: true,
  }));
  assert.deepEqual(rows.map(row => row.scope), SCOPES);

  const first = ledger.get(rows[0].id);
  assert.deepEqual(first, {
    id: rows[0].id,
    scope: 'global_preference',
    content: 'global_preference content',
    projectId: 'proj-a',
    sessionId: 'sess-1',
    provider: 'codex',
    source: 'operator',
    confidence: 0.8,
    userConfirmed: true,
    status: 'active',
    createdAt: CLOCK,
    updatedAt: CLOCK,
    forgottenAt: null,
    forgottenReason: null,
  });

  const bare = ledger.remember({ scope: 'session_state', content: '  scratch note  ' });
  assert.equal(bare.content, 'scratch note');
  assert.equal(bare.source, 'unspecified');
  assert.equal(bare.confidence, 0.5);
  assert.equal(bare.userConfirmed, false);
  assert.equal(bare.projectId, null);
  assert.equal(bare.sessionId, null);
  assert.equal(bare.provider, null);

  const revised = ledger.update(first.id, { content: 'revised preference', confidence: 0.2, userConfirmed: false, projectId: null });
  assert.equal(revised.content, 'revised preference');
  assert.equal(revised.confidence, 0.2);
  assert.equal(revised.userConfirmed, false);
  assert.equal(revised.projectId, null);
  assert.equal(revised.sessionId, 'sess-1');
  assert.equal(revised.updatedAt, CLOCK);
  assert.equal(revised.createdAt, CLOCK);
  assert.equal(ledger.update(first.id, {}).content, 'revised preference');

  assert.equal(ledger.get('mem_404'), null);
  rejects(() => ledger.get(null), 'validation');
  rejects(() => ledger.update('mem_404', { content: 'x' }), 'not_found');
  rejects(() => ledger.forget('mem_404', 'gone'), 'not_found');
  rejects(() => ledger.update(rows[0].id, { nope: 1 }), 'validation');

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.memory.total, 5);
  assert.equal(snapshot.memory.active, 5);
  assert.equal(snapshot.memory.forgotten, 0);
  assert.deepEqual(snapshot.memory.byScope.global_preference, { active: 1, forgotten: 0 });
  assert.deepEqual(snapshot.memory.byScope.provider_resume, { active: 1, forgotten: 0 });
  ledger.close();
});

test('search matches content, ranks by bm25, and filters by scope/project/session', () => {
  const ledger = fixedLedger('search');
  const keypad = ledger.remember({ scope: 'project_fact', content: 'keypad push mapping bridge', projectId: 'atlas' });
  const keypadOther = ledger.remember({ scope: 'project_fact', content: 'keypad push mapping', projectId: 'other' });
  const teardown = ledger.remember({ scope: 'session_state', content: 'bridge teardown notes', sessionId: 's-9' });
  const resume = ledger.remember({ scope: 'provider_resume', content: 'resume the bridge teardown', provider: 'codex' });
  const mangoShort = ledger.remember({ scope: 'project_fact', content: 'mango' });
  const mangoLong = ledger.remember({ scope: 'project_fact', content: 'mango salsa lime salt pepper cumin coriander' });

  assert.deepEqual(ids(ledger.search({ query: 'keypad' })), [keypadOther.id, keypad.id]);
  assert.deepEqual(ids(ledger.search({ query: 'keypad', scopes: ['project_fact'] })), [keypadOther.id, keypad.id]);
  assert.deepEqual(ledger.search({ query: 'keypad', scopes: ['session_state'] }), []);
  assert.deepEqual(ids(ledger.search({ query: 'mapping', projectId: 'atlas' })), [keypad.id]);
  assert.deepEqual(ids(ledger.search({ query: 'teardown', sessionId: 's-9' })), [teardown.id]);
  assert.deepEqual(ids(ledger.search({ query: 'teardown' })).sort(), [resume.id, teardown.id].sort());
  assert.deepEqual(ids(ledger.search({ query: 'mango' })), [mangoShort.id, mangoLong.id]);
  assert.equal(ledger.search({ query: 'keypad', limit: 1 }).length, 1);
  assert.equal(ledger.search({ query: 'keypad', limit: LIMITS.limit + 1000 }).length, 2);
  assert.deepEqual(ledger.search({ query: 'unfindabletoken' }), []);
  assert.deepEqual(ledger.search({ query: '' }), []);
  assert.deepEqual(ledger.search({ query: '   ' }), []);
  for (const row of ledger.search({ query: 'mapping' })) assert.equal(Number.isFinite(row.score), true);
  assert.equal(ledger.search({ query: 'mapping' }).length, ledger.search({ query: 'mapping' }).length);
  ledger.close();
});

test('hostile strings are data: no FTS5 syntax, no SQL injection', () => {
  const ledger = fixedLedger('hostile');
  const evil = "'); DROP TABLE memory; --";
  const row = ledger.remember({
    scope: 'project_fact',
    content: `operator said ${evil} then NEAR( and "quoted" and 100% drop`,
    source: 'operator',
  });
  assert.equal(ledger.get(row.id).content.includes('DROP TABLE memory'), true);

  for (const query of ['"', '*', 'NEAR(', 'a OR b', '""', "' or 1=1", '`%_', 'quote*", content', 'mango NEAR/2 salsa', 'drop --']) {
    assert.equal(Array.isArray(ledger.search({ query })), true);
  }
  assert.deepEqual(ids(ledger.search({ query: 'drop' })), [row.id]);
  assert.deepEqual(ids(ledger.search({ query: 'DROP TABLE' })), [row.id]);
  assert.deepEqual(ids(ledger.search({ query: 'near' })), [row.id]);
  assert.equal(ledger.search({ query: 'zzzz*' }).length, 0);
  assert.equal(ledger.snapshot().memory.total, 1, 'the memory table survived injection attempts');
  assert.equal(ledger.remember({ scope: 'project_fact', content: "O'Brien's 100% *fact*" }).content, "O'Brien's 100% *fact*");
  assert.equal(ledger.snapshot().memory.total, 2);
  ledger.close();
});

test('forget removes a row from search but keeps it auditable and read-only', () => {
  const ledger = fixedLedger('forget');
  const row = ledger.remember({ scope: 'session_state', content: 'ephemeral scratch token zanzibar', source: 'operator' });
  assert.equal(ledger.search({ query: 'zanzibar' }).length, 1);

  const forgotten = ledger.forget(row.id, 'session ended');
  assert.equal(forgotten.status, 'forgotten');
  assert.equal(forgotten.forgottenAt, CLOCK);
  assert.equal(forgotten.forgottenReason, 'session ended');
  assert.equal(forgotten.content, 'ephemeral scratch token zanzibar');
  assert.deepEqual(ledger.search({ query: 'zanzibar' }), []);
  assert.deepEqual(ledger.search({ query: 'zanzibar', scopes: ['session_state'] }), []);
  assert.equal(ledger.get(row.id).status, 'forgotten');
  assert.equal(ledger.forget(row.id, 'again').forgottenReason, 'session ended');

  rejects(() => ledger.update(row.id, { content: 'rewrite' }), 'conflict');
  rejects(() => ledger.propose({ scope: 'session_state', content: 'x', memoryId: row.id }), 'conflict');
  rejects(() => ledger.forget(row.id, ''), 'validation');
  rejects(() => ledger.forget(row.id, 'x'.repeat(LIMITS.reason + 1)), 'bounds');
  assert.deepEqual(ledger.snapshot().memory.byScope.session_state, { active: 0, forgotten: 1 });
  ledger.close();
});

test('accepting a proposal creates the memory in one transaction', () => {
  const ledger = fixedLedger('accept');
  const proposal = ledger.propose({
    scope: 'global_preference',
    content: 'prefers dark cockpit theme',
    source: 'operator',
    confidence: 0.9,
    note: 'seen in chat',
  });
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.memoryId, null);
  assert.equal(proposal.note, 'seen in chat');
  assert.equal(proposal.createdAt, CLOCK);
  assert.deepEqual(ledger.search({ query: 'cockpit' }), []);
  assert.equal(ledger.snapshot().memory.total, 0);

  const accepted = ledger.acceptProposal(proposal.id, { reviewer: 'operator', note: 'confirmed' });
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(accepted.proposal.reviewedAt, CLOCK);
  assert.equal(accepted.proposal.reviewer, 'operator');
  assert.equal(accepted.proposal.reviewNote, 'confirmed');
  assert.equal(accepted.proposal.memoryId, accepted.memory.id);
  assert.equal(accepted.memory.status, 'active');
  assert.equal(accepted.memory.content, 'prefers dark cockpit theme');
  assert.equal(accepted.memory.source, 'operator');
  assert.equal(accepted.memory.confidence, 0.9);
  assert.deepEqual(ids(ledger.search({ query: 'cockpit' })), [accepted.memory.id]);

  rejects(() => ledger.acceptProposal(proposal.id, {}), 'conflict');
  rejects(() => ledger.rejectProposal(proposal.id, {}), 'conflict');
  rejects(() => ledger.acceptProposal('prop_404', {}), 'not_found');
  ledger.close();
});

test('accepting a proposal that targets a memory updates that row in place', () => {
  const ledger = fixedLedger('retarget');
  const row = ledger.remember({ scope: 'project_fact', content: 'bridge port 7510', projectId: 'atlas', source: 'operator' });
  const proposal = ledger.propose({
    scope: 'project_fact',
    content: 'bridge port 17510 for the mock',
    projectId: 'atlas',
    memoryId: row.id,
    source: 'operator',
    confidence: 0.7,
  });
  assert.equal(proposal.memoryId, row.id);
  assert.equal(ledger.snapshot().memory.total, 1, 'a pending proposal writes no memory');

  const accepted = ledger.acceptProposal(proposal.id, { reviewer: 'operator' });
  assert.equal(accepted.memory.id, row.id);
  assert.equal(accepted.memory.content, 'bridge port 17510 for the mock');
  assert.equal(accepted.memory.createdAt, CLOCK);
  assert.equal(accepted.memory.confidence, 0.7);
  assert.equal(ledger.snapshot().memory.total, 1);
  assert.deepEqual(ids(ledger.search({ query: '17510' })), [row.id]);
  assert.deepEqual(ledger.search({ query: '7510' }), [], 'the FTS index was rewritten with the new content');
  ledger.close();
});

test('a failed acceptance leaves the proposal pending and the memory untouched', () => {
  const ledger = fixedLedger('rollback');
  const row = ledger.remember({ scope: 'session_state', content: 'scratch first' });
  const proposal = ledger.propose({ scope: 'session_state', content: 'scratch second', memoryId: row.id });
  ledger.forget(row.id, 'operator dropped it');
  rejects(() => ledger.acceptProposal(proposal.id, { reviewer: 'operator' }), 'conflict');
  assert.deepEqual(ids(ledger.listProposals({ status: 'pending' })), [proposal.id]);
  assert.equal(ledger.get(row.id).content, 'scratch first');
  assert.equal(ledger.snapshot().memory.total, 1);
  ledger.close();
});

test('reject records the reviewer and never writes memory', () => {
  const ledger = fixedLedger('reject');
  const proposal = ledger.propose({ scope: 'project_fact', content: 'unverified claim about ports' });
  const rejected = ledger.rejectProposal(proposal.id, { reviewer: 'operator', reason: 'not verifiable' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reviewer, 'operator');
  assert.equal(rejected.reviewNote, 'not verifiable');
  assert.equal(rejected.reviewedAt, CLOCK);
  assert.equal(ledger.snapshot().memory.total, 0);
  assert.deepEqual(ledger.search({ query: 'unverified' }), []);
  rejects(() => ledger.acceptProposal(proposal.id, {}), 'conflict');

  ledger.propose({ scope: 'project_fact', content: 'second claim', projectId: 'atlas' });
  ledger.propose({ scope: 'session_state', content: 'third claim', sessionId: 's-1' });
  assert.equal(ledger.listProposals().length, 3);
  assert.equal(ledger.listProposals()[0].content, 'third claim');
  assert.equal(ledger.listProposals({ status: 'rejected' }).length, 1);
  assert.equal(ledger.listProposals({ status: 'pending' }).length, 2);
  assert.equal(ledger.listProposals({ status: 'pending', scope: 'project_fact' }).length, 1);
  assert.equal(ledger.listProposals({ projectId: 'atlas' }).length, 1);
  assert.equal(ledger.listProposals({ sessionId: 's-1' }).length, 1);
  assert.equal(ledger.listProposals({ limit: 1 }).length, 1);
  rejects(() => ledger.listProposals({ status: 'nope' }), 'validation');
  rejects(() => ledger.listProposals({ bogus: 1 }), 'validation');
  ledger.close();
});

test('bounds and validation refuse nonsense without writing anything', () => {
  const ledger = fixedLedger('bounds');
  rejects(() => ledger.remember({ scope: 'project_fact', content: 'x'.repeat(LIMITS.content + 1) }), 'bounds');
  rejects(() => ledger.remember({ scope: 'project_fact', content: '' }), 'validation');
  rejects(() => ledger.remember({ scope: 'project_fact', content: 42 }), 'validation');
  rejects(() => ledger.remember({ content: 'no scope' }), 'validation');
  rejects(() => ledger.remember({ scope: 'nope', content: 'x' }), 'validation');
  rejects(() => ledger.remember({ scope: 'project_fact', content: 'x', confidence: 1.5 }), 'validation');
  rejects(() => ledger.remember({ scope: 'project_fact', content: 'x', userConfirmed: 'yes' }), 'validation');
  rejects(() => ledger.remember({ scope: 'project_fact', content: 'x', projectId: 'p'.repeat(LIMITS.identifier + 1) }), 'bounds');
  rejects(() => ledger.remember({ scope: 'project_fact', content: 'x', unexpected: 1 }), 'validation');
  rejects(() => ledger.remember(null), 'validation');
  rejects(() => ledger.search({ query: 5 }), 'validation');
  rejects(() => ledger.search({ query: 'x', limit: 0 }), 'validation');
  rejects(() => ledger.search({ query: 'x', limit: 1.5 }), 'validation');
  rejects(() => ledger.search({ query: 'x', scopes: 'project_fact' }), 'validation');
  rejects(() => ledger.search({ query: 'x', scopes: [] }), 'validation');
  rejects(() => ledger.search(), 'validation');
  rejects(() => ledger.propose({ scope: 'project_fact', content: 'x', note: 'n'.repeat(LIMITS.note + 1) }), 'bounds');
  rejects(() => ledger.propose({ scope: 'project_fact', content: 'x', memoryId: 'mem_404' }), 'not_found');
  rejects(() => ledger.acceptProposal('prop_1', { reviewer: 'r', bogus: true }), 'validation');
  rejects(() => ledger.rejectProposal('prop_1', 'just a string'), 'validation');
  rejects(() => ledger.rejectProposal('prop_1', { note: 'n'.repeat(LIMITS.note + 1) }), 'bounds');

  const row = ledger.remember({ scope: 'project_fact', content: 'canary' });
  assert.deepEqual(ledger.search({ query: 'a'.repeat(LIMITS.query) + ' canary' }), []);
  assert.deepEqual(ids(ledger.search({ query: 'canary' })), [row.id]);
  assert.deepEqual(ids(ledger.search({ query: 'canary'.repeat(40) + ' z' })), []);
  assert.equal(ledger.search({ query: 'canary', limit: LIMITS.limit + 1000 }).length, 1);
  assert.equal(ledger.snapshot().memory.total, 1, 'no refused call wrote a row');
  assert.equal(ledger.snapshot().proposals.total, 0);
  ledger.close();
});

test('reopening the same file keeps rows, proposals, ids and the FTS index', () => {
  const file = dbPath('reopen');
  let ledger = createMemoryLedger({ dbPath: file, now: () => CLOCK });
  OPENED.push(ledger);
  const row = ledger.remember({ scope: 'global_preference', content: 'durable canary token', source: 'operator' });
  const proposal = ledger.propose({ scope: 'project_fact', content: 'second round proposal' });
  assert.equal(ledger.snapshot().journalMode, 'wal');
  ledger.close();

  ledger = createMemoryLedger({ dbPath: file, now: () => CLOCK });
  OPENED.push(ledger);
  assert.equal(ledger.get(row.id).content, 'durable canary token');
  assert.deepEqual(ids(ledger.search({ query: 'canary' })), [row.id]);
  assert.deepEqual(ids(ledger.listProposals({ status: 'pending' })), [proposal.id]);
  const next = ledger.remember({ scope: 'project_fact', content: 'second row' });
  assert.notEqual(next.id, row.id);
  assert.match(next.id, /^mem_\d+$/);
  assert.equal(ledger.snapshot().memory.total, 2);
  assert.equal(ledger.snapshot().ftsRows, 2);
  assert.equal(ledger.close(), true);
  assert.equal(ledger.close(), false);

  rejects(() => ledger.remember({ scope: 'project_fact', content: 'x' }), 'closed');
  rejects(() => ledger.get(row.id), 'closed');
  rejects(() => ledger.search({ query: 'x' }), 'closed');
  rejects(() => ledger.snapshot(), 'closed');
  rejects(() => ledger.listProposals(), 'closed');
  rejects(() => ledger.propose({ scope: 'project_fact', content: 'x' }), 'closed');
});

test('a fresh ledger is passive and in-memory by default', () => {
  const memoryOnly = createMemoryLedger({ now: () => CLOCK });
  OPENED.push(memoryOnly);
  const snapshot = memoryOnly.snapshot();
  assert.equal(snapshot.dbPath, ':memory:');
  assert.equal(snapshot.journalMode, 'memory');
  assert.equal(snapshot.schemaVersion, 1);
  assert.deepEqual(snapshot.scopes, SCOPES);
  assert.equal(snapshot.busyTimeoutMs, 5000);
  assert.equal(snapshot.closed, false);
  assert.equal(snapshot.limits.content, LIMITS.content);
  assert.equal(snapshot.limits.limit, LIMITS.limit);
  assert.equal(snapshot.ftsRows, 0);
  assert.deepEqual(snapshot.memory, {
    total: 0,
    active: 0,
    forgotten: 0,
    byScope: {
      global_preference: { active: 0, forgotten: 0 },
      project_fact: { active: 0, forgotten: 0 },
      session_state: { active: 0, forgotten: 0 },
      provider_resume: { active: 0, forgotten: 0 },
    },
  });
  assert.deepEqual(snapshot.proposals, { total: 0, pending: 0, accepted: 0, rejected: 0 });
  rejects(() => createMemoryLedger({ now: 'later' }), 'validation');
  rejects(() => createMemoryLedger({ dbPath: '' }), 'validation');
  memoryOnly.close();
});

test('two ledgers on one file serialize instead of corrupting each other', () => {
  const file = dbPath('concurrent');
  const first = createMemoryLedger({ dbPath: file, now: () => CLOCK });
  const second = createMemoryLedger({ dbPath: file, now: () => CLOCK });
  OPENED.push(first, second);
  const a = first.remember({ scope: 'project_fact', content: 'written by the first handle' });
  const b = second.remember({ scope: 'project_fact', content: 'written by the second handle' });
  assert.notEqual(a.id, b.id);
  assert.deepEqual(ids(first.search({ query: 'written' })).sort(), [a.id, b.id].sort());
  assert.deepEqual(ids(second.search({ query: 'written' })).sort(), [a.id, b.id].sort());
  assert.equal(second.acceptProposal(second.propose({ scope: 'project_fact', content: 'reviewed elsewhere' }).id, { reviewer: 'operator' }).proposal.status, 'accepted');
  assert.equal(first.snapshot().proposals.accepted, 1);
  first.close();
  second.close();
});
