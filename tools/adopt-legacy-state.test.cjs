'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { prepareOptions } = require('../wayfarer.cjs');
const { createMemoryLedger } = require('../src/chat/cockpit-memory.cjs');
const { adoptLegacyState } = require('./adopt-legacy-state.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function inventory(root) {
  return fs.readdirSync(root).sort().map(name => {
    const file = path.join(root, name), stat = fs.statSync(file);
    return { name, size: stat.size, mtime: stat.mtimeMs, hash: stat.isFile() ? hash(fs.readFileSync(file)) : null };
  });
}
function fixture(t, count = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-adopt-'));
  const sourceRoot = path.join(root, 'source'), destinationRoot = path.join(root, 'destination');
  const sourceWorkspace = path.join(root, 'workspace'), sourceUserHome = path.join(root, 'home');
  for (const dir of [sourceRoot, destinationRoot, sourceWorkspace, sourceUserHome]) fs.mkdirSync(dir);
  const projectId = crypto.randomUUID();
  const sessions = Array.from({ length: count }, (_, index) => {
    const id = crypto.randomUUID(), messageId = crypto.randomUUID();
    return { id, title: 'Private fixture ' + index, projectId, activeTurn: null,
      nativeControl: index === 0 ? 'external' : 'dashboard',
      messages: [{ id: messageId, role: 'assistant', content: 'PRIVATE-TRANSCRIPT-DO-NOT-PRINT', trajectory: [] }],
      nativeSessions: index < 3 ? { codex: { id: crypto.randomUUID(), lastMessageId: messageId, updatedAt: 123,
        policy: index === 0 ? 'native-v4.plan-orchestrator.parent.top'
          : index === 1 ? 'native-v7.native-agent.parent.top' : null } } : {} };
  });
  for (let i = 1; i < sessions.length; i++) { sessions[i].parentSessionId = sessions[0].id; sessions[i].relation = 'subagent'; }
  const state = { version: 1, projects: [{ id: projectId, name: 'Private group' }], sessions, relay: [] };
  const chatFile = path.join(sourceRoot, 'cockpit-chat.json');
  fs.writeFileSync(chatFile, JSON.stringify(state, null, 2) + '\n');
  fs.writeFileSync(path.join(sourceRoot, 'bridge-usage.json'), '{"version":1,"records":[],"agyRecords":[]}\n');
  const generated = path.join(root, 'generated.sqlite');
  const ledger = createMemoryLedger({ dbPath: generated });
  ledger.remember({ scope: 'session_state', content: 'PRIVATE-MEMORY', sessionId: sessions[0].id, userConfirmed: true });
  ledger.propose({ scope: 'project_fact', content: 'PRIVATE-PROPOSAL', projectId });
  // Freeze a committed WAL fixture, then close the generator. The source is never opened by SQLite.
  for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(generated + suffix))
    fs.copyFileSync(generated + suffix, path.join(sourceRoot, 'memory.sqlite' + suffix));
  ledger.close();
  prepareOptions({ stateRoot: destinationRoot, projectRoot: sourceWorkspace, userHome: sourceUserHome, accountChecks: false });
  const options = { sourceRoot, destinationRoot, sourceWorkspace, sourceUserHome, offlineConfirmed: true };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, state, options, sourceRoot, destinationRoot, chatFile,
    save: () => fs.writeFileSync(chatFile, JSON.stringify(state, null, 2) + '\n') };
}

test('offline adoption preserves 60 chats byte-for-byte, native locks/policies, usage and consistent WAL memory', async t => {
  const f = fixture(t, 60), before = inventory(f.sourceRoot);
  const token = fs.readFileSync(path.join(f.destinationRoot, 'admin-token.txt'));
  const proof = await adoptLegacyState(f.options);
  assert.equal(proof.counts.sessions, 60);
  assert.equal(proof.counts.messages, 60);
  assert.equal(proof.counts.nativeHandles, 3);
  assert.equal(proof.counts.externalControl, 1);
  assert.equal(proof.memory.tables.memory, 1);
  assert.equal(proof.memory.tables.proposal, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.destinationRoot, 'cockpit-chat.json')), fs.readFileSync(f.chatFile));
  assert.deepEqual(fs.readFileSync(path.join(f.destinationRoot, 'bridge-usage.json')),
    fs.readFileSync(path.join(f.sourceRoot, 'bridge-usage.json')));
  assert.deepEqual(fs.readFileSync(path.join(f.destinationRoot, 'admin-token.txt')), token);
  assert.deepEqual(inventory(f.sourceRoot), before);
  const saved = JSON.parse(fs.readFileSync(path.join(f.destinationRoot, 'legacy-adoption-proof.json')));
  assert.equal(saved.files['cockpit-chat.json'].sourceSha256, saved.files['cockpit-chat.json'].destinationSha256);
  assert.equal(saved.files['memory.sqlite'].destinationSha256, hash(fs.readFileSync(path.join(f.destinationRoot, 'memory.sqlite'))));
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE-TRANSCRIPT|PRIVATE-MEMORY|PRIVATE-PROPOSAL/);
  assert.equal(fs.existsSync(path.join(f.destinationRoot, '.legacy-adoption')), false);
  await assert.rejects(adoptLegacyState(f.options), { code: 'destination_not_fresh' });
  assert.deepEqual(inventory(f.sourceRoot), before);
});

test('missing offline attestation refuses before any destination writes', async t => {
  const f = fixture(t), before = inventory(f.destinationRoot);
  await assert.rejects(adoptLegacyState({ ...f.options, offlineConfirmed: false }), { code: 'offline_confirmation_required' });
  assert.deepEqual(inventory(f.destinationRoot), before);
});

test('unbound, populated and mismatched destinations are refused unchanged', async t => {
  const f = fixture(t), binding = path.join(f.destinationRoot, 'installation-context.json');
  const bytes = fs.readFileSync(binding);
  fs.unlinkSync(binding);
  await assert.rejects(adoptLegacyState(f.options), { code: 'destination_not_fresh' });
  fs.writeFileSync(binding, bytes);
  fs.writeFileSync(path.join(f.destinationRoot, 'cockpit-chat.json'), 'existing');
  await assert.rejects(adoptLegacyState(f.options), { code: 'destination_not_fresh' });
  assert.equal(fs.readFileSync(path.join(f.destinationRoot, 'cockpit-chat.json'), 'utf8'), 'existing');
  fs.unlinkSync(path.join(f.destinationRoot, 'cockpit-chat.json'));
  const other = path.join(f.root, 'other'); fs.mkdirSync(other);
  await assert.rejects(adoptLegacyState({ ...f.options, sourceWorkspace: other }), { code: 'binding_mismatch' });
  await assert.rejects(adoptLegacyState({ ...f.options, sourceUserHome: other }), { code: 'binding_mismatch' });
});

test('all running or uncertain execution records refuse without modifying source or destination', async t => {
  const mutations = [
    s => { s.sessions[0].activeTurn = { id: crypto.randomUUID(), status: 'running' }; },
    s => { s.sessions[0].job = { kind: 'implement', state: 'partial', partial: true }; },
    s => { s.sessions[0].job = { kind: 'inspect', state: 'running' }; },
    s => { s.sessions[0].interactions = [{ id: crypto.randomUUID(), status: 'pending' }]; },
    s => { s.sessions[0].steerings = [{ id: 'pending', status: 'unknown' }]; },
    s => { s.sessions[0].serviceWrites = [{ operationId: crypto.randomUUID(), status: 'unknown' }]; },
    s => { s.relay = [{ id: crypto.randomUUID(), status: 'queued' }]; },
    s => { s.relay = [{ id: crypto.randomUUID(), status: 'delivery_unknown' }]; },
    s => { s.relayFault = true; },
  ];
  for (const mutate of mutations) {
    const f = fixture(t); mutate(f.state); f.save();
    const before = inventory(f.sourceRoot), destination = inventory(f.destinationRoot);
    await assert.rejects(adoptLegacyState(f.options), error => ['unsafe_state', 'invalid_chat'].includes(error.code));
    assert.deepEqual(inventory(f.sourceRoot), before);
    assert.deepEqual(inventory(f.destinationRoot), destination);
  }
});

test('dangling identities and native watermarks refuse rather than silently dropping history', async t => {
  const f = fixture(t);
  f.state.sessions[0].nativeSessions.codex.lastMessageId = crypto.randomUUID(); f.save();
  await assert.rejects(adoptLegacyState(f.options), { code: 'invalid_chat' });
  f.state.sessions[0].nativeSessions.codex.lastMessageId = f.state.sessions[0].messages[0].id;
  f.state.sessions[1].parentSessionId = crypto.randomUUID(); f.save();
  await assert.rejects(adoptLegacyState(f.options), { code: 'invalid_chat' });
});

test('relative paths, overlapping roots and protected legacy state are refused', async t => {
  const f = fixture(t);
  await assert.rejects(adoptLegacyState({ ...f.options, sourceRoot: '.' }), { code: 'explicit_path_required' });
  await assert.rejects(adoptLegacyState({ ...f.options, sourceRoot: f.destinationRoot }), { code: 'overlapping_roots' });
  await assert.rejects(adoptLegacyState({ ...f.options,
    sourceRoot: path.resolve(path.parse(f.root).root, 'dev', 'maestra', '.selective-bridge-state') }), { code: 'protected_state' });
});

test('source and destination file aliases refuse without following or overwriting them', async t => {
  const f = fixture(t);
  fs.linkSync(f.chatFile, path.join(f.root, 'chat-hardlink'));
  await assert.rejects(adoptLegacyState(f.options), { code: 'unsafe_file' });
  assert.equal(fs.readdirSync(f.destinationRoot).length, 2);
});

test('SQLite failure publishes no chat and leaves a private incomplete stage for explicit recovery', async t => {
  const f = fixture(t), before = inventory(f.sourceRoot);
  await assert.rejects(adoptLegacyState({ ...f.options, python: path.join(f.root, 'missing-python') }), { code: 'sqlite_backup_failed' });
  assert.equal(fs.existsSync(path.join(f.destinationRoot, 'cockpit-chat.json')), false);
  assert.equal(fs.existsSync(path.join(f.destinationRoot, '.legacy-adoption')), true);
  assert.deepEqual(inventory(f.sourceRoot), before);
});

test('CLI errors never print transcript, token, SQLite stderr or source content', t => {
  const f = fixture(t);
  fs.writeFileSync(f.chatFile, 'PRIVATE-TRANSCRIPT-BAD-JSON');
  const result = spawnSync(process.execPath, [path.join(__dirname, 'adopt-legacy-state.cjs'),
    '--source-root', f.sourceRoot, '--destination-root', f.destinationRoot,
    '--source-workspace', f.options.sourceWorkspace, '--source-user-home', f.options.sourceUserHome, '--confirm-offline'],
  { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-TRANSCRIPT|PRIVATE-MEMORY|PRIVATE-PROPOSAL/);
  assert.match(result.stderr, /invalid_chat/);
});


test('source drift during backup aborts before publishing any imported file', async t => {
  const f = fixture(t), chmod = fs.chmodSync;
  fs.chmodSync = function(file, mode) {
    if (path.basename(file) === 'memory-backup.sqlite') fs.appendFileSync(f.chatFile, ' ');
    return chmod.call(fs, file, mode);
  };
  try { await assert.rejects(adoptLegacyState(f.options), { code: 'source_changed' }); }
  finally { fs.chmodSync = chmod; }
  assert.equal(fs.existsSync(path.join(f.destinationRoot, 'cockpit-chat.json')), false);
  assert.equal(fs.existsSync(path.join(f.destinationRoot, 'memory.sqlite')), false);
  assert.equal(fs.existsSync(path.join(f.destinationRoot, '.legacy-adoption')), true);
});

test('a competing destination file is never overwritten at publication', async t => {
  const f = fixture(t), link = fs.linkSync;
  fs.linkSync = function(source, target) {
    if (path.basename(target) === 'memory.sqlite') fs.writeFileSync(target, 'other owner', { flag: 'wx' });
    return link.call(fs, source, target);
  };
  try { await assert.rejects(adoptLegacyState(f.options), { code: 'adoption_io_failed' }); }
  finally { fs.linkSync = link; }
  assert.equal(fs.readFileSync(path.join(f.destinationRoot, 'memory.sqlite'), 'utf8'), 'other owner');
  assert.equal(fs.existsSync(path.join(f.destinationRoot, 'cockpit-chat.json')), false);
});

test('source directory junction or symlink is refused before reading the chat file', async t => {
  const f = fixture(t), alias = path.join(f.root, 'source-alias');
  fs.symlinkSync(f.sourceRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(adoptLegacyState({ ...f.options, sourceRoot: alias }), { code: 'unsafe_directory' });
  assert.equal(fs.readdirSync(f.destinationRoot).length, 2);
});

test('usage is optional and its absence is recorded without fabricating records', async t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.sourceRoot, 'bridge-usage.json'));
  const proof = await adoptLegacyState(f.options);
  assert.equal(Object.hasOwn(proof.files, 'bridge-usage.json'), false);
  assert.equal(fs.existsSync(path.join(f.destinationRoot, 'bridge-usage.json')), false);
  assert.equal(fs.existsSync(path.join(f.destinationRoot, 'cockpit-chat.json')), true);
});


test('CLI adoption preserves provider UUIDv7 handles and prints counts only', t => {
  const f = fixture(t);
  f.state.sessions[0].nativeSessions.codex.id = '01900000-0000-7000-8000-000000000001';
  f.save();
  const result = spawnSync(process.execPath, [path.join(__dirname, 'adopt-legacy-state.cjs'),
    '--source-root', f.sourceRoot, '--destination-root', f.destinationRoot,
    '--source-workspace', f.options.sourceWorkspace, '--source-user-home', f.options.sourceUserHome, '--confirm-offline'],
  { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.status, 'adopted');
  assert.equal(status.counts.nativeHandles, 3);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-TRANSCRIPT|PRIVATE-MEMORY|PRIVATE-PROPOSAL|01900000/);
  assert.deepEqual(fs.readFileSync(path.join(f.destinationRoot, 'cockpit-chat.json')), fs.readFileSync(f.chatFile));
});


test('finished Plan fallback history preserves partial AGY attempts and original flags byte-for-byte', async t => {
  const f = fixture(t);
  f.state.sessions[1].job = {
    id: f.state.sessions[1].id, kind: 'inspect', mode: 'plan', state: 'finished',
    provider: 'deepseek', started: true, partial: true, replaySafe: false,
    attempts: [
      { provider: 'agy', status: 'partial', startedAt: 100, completedAt: 200 },
      { provider: 'agy', status: 'timeout', startedAt: 210, completedAt: 300 },
      { provider: 'deepseek', status: 'completed', startedAt: 310, completedAt: 400 },
    ],
  };
  f.save();
  const source = fs.readFileSync(f.chatFile), before = inventory(f.sourceRoot);
  const proof = await adoptLegacyState(f.options);
  assert.deepEqual(fs.readFileSync(path.join(f.destinationRoot, 'cockpit-chat.json')), source);
  assert.deepEqual(inventory(f.sourceRoot), before);
  assert.equal(proof.counts.jobStates.finished, 1);
  assert.equal(proof.counts.historicalPartialAttempts, 1);
  assert.deepEqual(proof.counts.jobAttemptStatuses, { partial: 1, timeout: 1, completed: 1 });
  const job = proof.sessions.find(s => s.sourceSessionId === f.state.sessions[1].id).jobHistory;
  assert.equal(job.state, 'finished');
  assert.equal(job.partial, true);
  assert.equal(job.replaySafe, false);
  assert.deepEqual(job.attemptStatuses, ['partial', 'timeout', 'completed']);
});

test('interrupted terminal history is explicitly preserved offline and runtime load/GET never dispatch it', async t => {
  const f = fixture(t);
  f.state.sessions[1].job = {
    id: f.state.sessions[1].id, kind: 'implement', mode: 'build', state: 'interrupted',
    provider: 'dsh', started: true, partial: true, replaySafe: false,
    attempts: [{ provider: 'dsh', status: 'interrupted', startedAt: 100, completedAt: 200 }],
  };
  f.state.sessions[2].job = {
    id: f.state.sessions[2].id, kind: 'research', mode: 'plan', state: 'finished',
    provider: 'deepseek', partial: false, replaySafe: true,
    attempts: [{ provider: 'agy', status: 'partial' }, { provider: 'deepseek', status: 'completed' }],
  };
  f.save();
  const source = fs.readFileSync(f.chatFile);
  const proof = await adoptLegacyState(f.options);
  assert.equal(proof.offlineConfirmed, true);
  assert.equal(proof.counts.jobStates.interrupted, 1);
  assert.match(proof.terminalHistoryPolicy, /no automatic replay/i);
  assert.deepEqual(fs.readFileSync(path.join(f.destinationRoot, 'cockpit-chat.json')), source);
  const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
  const { Readable } = require('node:stream');
  let calls = 0;
  const neverRun = async () => { calls++; throw Error('Unexpected provider call'); };
  const chat = createCockpitChat({ stateRoot: f.destinationRoot, worktree: f.options.sourceWorkspace,
    authorize: () => true, memory: false,
    runners: { findCli: () => null, dsh: neverRun, agyWorker: neverRun, flashInspect: neverRun, agy: neverRun },
    interactiveRunners: { codex: neverRun, claude: neverRun } });
  try {
    const req = Object.assign(Readable.from([]), { method: 'GET', headers: {},
      socket: { localPort: 43210, remoteAddress: '127.0.0.1' } });
    let status;
    await chat.handle(req, { writeHead(code) { status = code; }, end() {} },
      new URL('http://127.0.0.1:43210/dashboard/api/chat/sessions'), {});
    await chat.store.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(status, 200);
    assert.equal(calls, 0);
    let detail;
    const detailRequest = Object.assign(Readable.from([]), { method: 'GET', headers: {},
      socket: { localPort: 43210, remoteAddress: '127.0.0.1' } });
    await chat.handle(detailRequest, { writeHead() {}, end(bytes) { detail = JSON.parse(bytes); } },
      new URL('http://127.0.0.1:43210/dashboard/api/chat/sessions/' + f.state.sessions[1].id), {});
    assert.equal(detail.session.activeTurn, null);
    assert.equal(detail.session.job.state, 'interrupted');
    assert.equal(detail.session.job.replaySafe, false);
    assert.equal(calls, 0);
  } finally { await chat.close(); }
  assert.deepEqual(fs.readFileSync(f.chatFile), source);
});

test('terminal job labels do not excuse running attempts, active turns or unknown service writes', async t => {
  for (const problem of ['running', 'queued', 'unknown-attempt', 'active-turn', 'unknown-write']) {
    const f = fixture(t);
    f.state.sessions[1].job = { kind: 'inspect', state: problem === 'queued' ? 'interrupted' : 'finished',
      attempts: [{ provider: 'agy', status: problem === 'unknown-attempt' ? 'unknown'
        : ['running', 'queued'].includes(problem) ? problem : 'completed' }] };
    if (problem === 'active-turn') f.state.sessions[1].activeTurn = { status: 'running' };
    if (problem === 'unknown-write') f.state.sessions[1].serviceWrites = [{ status: 'unknown' }];
    f.save();
    const before = inventory(f.destinationRoot);
    await assert.rejects(adoptLegacyState(f.options), { code: 'unsafe_state' });
    assert.deepEqual(inventory(f.destinationRoot), before);
  }
});

test('partial read-only Plan history and interrupted questions survive adoption and never dispatch on load/GET', async t => {
  const f = fixture(t);
  for (const [index, kind] of [[1, 'research'], [2, 'inspect']]) {
    const session = f.state.sessions[index];
    session.job = { id: session.id, kind, mode: 'plan', state: 'partial', provider: 'agy',
      started: true, partial: true, replaySafe: true, attempts: [{ provider: 'agy', status: 'partial' }] };
    session.interactions = [{ id: crypto.randomUUID(), turnId: crypto.randomUUID(), kind: 'question',
      status: 'interrupted', questions: [{ id: 'q1', question: 'PRIVATE-QUESTION', options: [] }],
      createdAt: 100, resolvedAt: 200 }];
  }
  f.save();
  const source = fs.readFileSync(f.chatFile), before = inventory(f.sourceRoot);
  const proof = await adoptLegacyState(f.options);
  const adopted = path.join(f.destinationRoot, 'cockpit-chat.json');
  assert.deepEqual(fs.readFileSync(adopted), source);
  assert.equal(proof.counts.jobStates.partial, 2);
  assert.equal(proof.counts.historicalPartialAttempts, 2);
  assert.deepEqual(proof.counts.interactionStatuses, { interrupted: 2 });
  for (const session of proof.sessions.slice(1)) {
    assert.equal(session.jobHistory.state, 'partial');
    assert.equal(session.jobHistory.mode, 'plan');
    assert.equal(session.jobHistory.started, true);
    assert.equal(session.jobHistory.partial, true);
    assert.equal(session.jobHistory.replaySafe, true);
    assert.deepEqual(session.jobHistory.attemptStatuses, ['partial']);
  }
  assert.doesNotMatch(JSON.stringify(proof), /PRIVATE-QUESTION|PRIVATE-TRANSCRIPT/);
  const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
  const { Readable } = require('node:stream');
  let calls = 0;
  const neverRun = async () => { calls++; throw Error('Unexpected provider call'); };
  const chat = createCockpitChat({ stateRoot: f.destinationRoot, worktree: f.options.sourceWorkspace,
    authorize: () => true, memory: false,
    runners: { findCli: () => null, dsh: neverRun, agyWorker: neverRun, flashInspect: neverRun, agy: neverRun },
    interactiveRunners: { codex: neverRun, claude: neverRun } });
  try {
    for (const session of f.state.sessions.slice(1)) {
      let status, detail;
      const req = Object.assign(Readable.from([]), { method: 'GET', headers: {},
        socket: { localPort: 43210, remoteAddress: '127.0.0.1' } });
      await chat.handle(req, { writeHead(code) { status = code; }, end(bytes) { detail = JSON.parse(bytes); } },
        new URL('http://127.0.0.1:43210/dashboard/api/chat/sessions/' + session.id), {});
      assert.equal(status, 200);
      assert.equal(detail.session.activeTurn, null);
      assert.equal(detail.session.job.state, 'partial');
      assert.equal(detail.session.job.replaySafe, true);
      assert.equal(detail.session.job.partial, true);
      assert.deepEqual(detail.pendingInteractions, []);
      assert.equal(detail.interactions[0].status, 'interrupted');
      assert.equal(detail.interactions[0].questions[0].question, 'PRIVATE-QUESTION');
    }
    await chat.store.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 0);
  } finally { await chat.close(); }
  assert.deepEqual(inventory(f.sourceRoot), before);
});

test('partial history admission refuses write kinds, conflicting flags, pending questions and active attempts', async t => {
  for (const change of [
    j => { j.kind = 'implement'; },
    j => { j.kind = 'test'; },
    j => { j.mode = 'build'; },
    j => { delete j.mode; },
    j => { j.started = false; },
    j => { j.partial = false; },
    j => { j.replaySafe = false; },
    j => { j.attempts[0].status = 'running'; },
    j => { j.attempts[0].status = 'queued'; },
    (j, s) => { s.interactions = [{ id: crypto.randomUUID(), status: 'pending', questions: [] }]; },
    (j, s) => { s.interactions = [{ id: crypto.randomUUID(), status: 'unknown', questions: [] }]; },
    (j, s) => { s.activeTurn = { status: 'running' }; },
    (j, s) => { s.serviceWrites = [{ status: 'unknown' }]; },
  ]) {
    const f = fixture(t);
    const session = f.state.sessions[1];
    session.job = { kind: 'inspect', mode: 'plan', state: 'partial',
      started: true, partial: true, replaySafe: true, attempts: [{ provider: 'agy', status: 'partial' }] };
    change(session.job, session);
    f.save();
    const before = inventory(f.destinationRoot);
    await assert.rejects(adoptLegacyState(f.options), { code: 'unsafe_state' });
    assert.deepEqual(inventory(f.destinationRoot), before);
  }
});
