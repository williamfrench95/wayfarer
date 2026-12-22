#!/usr/bin/env node
'use strict';

// Explicit offline import only. Never starts Wayfarer, contacts a provider, reads
// native credentials, relabels a handle or edits the source. The operator must
// stop every source/destination writer; hashes detect drift, not process liveness.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { parseArgs } = require('node:util');
const { resolveInstallation } = require('../src/bridge/wayfarer-boundary.cjs');

// Match cockpit-chat's opaque UUID-shaped IDs, including provider UUIDv7 IDs.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLICY = /^native-v\d{1,3}\.(?:leaf|native-agent|plan-orchestrator|build-orchestrator|review-orchestrator)\.(?:parent|reviewer)\.(?:top|child)$/;
const HASH = /^[a-f0-9]{64}$/;
const STEER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_BYTES = 256 * 1024 * 1024;
const STAGE = '.legacy-adoption';
const BINDING = 'installation-context.json';
const TOKEN = 'admin-token.txt';
const CHAT = 'cockpit-chat.json';
const MEMORY = 'memory.sqlite';
const USAGE = 'bridge-usage.json';
const PROOF = 'legacy-adoption-proof.json';
const INPUTS = [CHAT, MEMORY, MEMORY + '-wal', MEMORY + '-shm', USAGE];
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const within = (root, child) => {
  const rel = path.relative(root, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};
class AdoptionError extends Error {
  constructor(code) { super(code); this.name = 'AdoptionError'; this.code = code; }
}
function fail(code) { throw new AdoptionError(code); }
function check(condition, code = 'invalid_chat') { if (!condition) fail(code); }
function protectedPath(value) {
  // Protect this product-state suffix on every drive, including the named
  // protected checkout. Check both the caller path and its canonical spelling.
  const normalized = value.replaceAll('\\', '/').toLowerCase();
  if (/(?:^|\/)maestra\/\.selective-bridge-state(?:\/|$)/.test(normalized)) fail('protected_state');
}
function directory(value) {
  check(typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0'), 'explicit_path_required');
  protectedPath(path.resolve(value));
  let current = path.parse(value).root;
  // Reject all symlink/junction ancestors before opening any state file.
  for (const part of path.resolve(value).slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    check(stat.isDirectory() && !stat.isSymbolicLink(), 'unsafe_directory');
  }
  const resolved = fs.realpathSync.native(value);
  protectedPath(resolved);
  return resolved;
}
function signature(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].map(String).join(':');
}
function fileSnapshot(root, name, optional = false, max = MAX_BYTES) {
  directory(root);
  const file = path.join(root, name);
  let before;
  try { before = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  check(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n
    && before.size <= BigInt(max), 'unsafe_file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    check(signature(fs.fstatSync(fd, { bigint: true })) === signature(before), 'source_changed');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      check(n > 0, 'source_changed'); offset += n;
    }
    check(signature(fs.fstatSync(fd, { bigint: true })) === signature(before)
      && signature(fs.lstatSync(file, { bigint: true })) === signature(before), 'source_changed');
    return { bytes, sha256: hash(bytes), signature: signature(before), size: bytes.length };
  } finally { fs.closeSync(fd); }
}
function parse(bytes, code) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { fail(code); }
}
function array(owner, name) {
  if (owner[name] === undefined) return [];
  check(Array.isArray(owner[name])); return owner[name];
}
function validateChat(state) {
  check(object(state) && state.version === 1 && Array.isArray(state.sessions));
  check(state.relayFault !== true, 'unsafe_state');
  const projects = array(state, 'projects'), projectIds = new Set(), ids = new Set();
  for (const p of projects) {
    check(object(p) && UUID.test(p.id) && typeof p.name === 'string' && !projectIds.has(p.id));
    projectIds.add(p.id);
  }
  check(projects.length <= 50);
  const counts = { sessions: state.sessions.length, messages: 0, projects: projects.length,
    nativeHandles: 0, externalControl: 0, archived: 0, subagents: 0, policies: {},
    jobStates: {}, jobAttemptStatuses: {}, historicalPartialAttempts: 0, interactionStatuses: {} };
  for (const s of state.sessions) {
    check(object(s) && UUID.test(s.id) && !ids.has(s.id) && Array.isArray(s.messages)); ids.add(s.id);
  }
  const mapping = [];
  for (const s of state.sessions) {
    check(!s.activeTurn, 'unsafe_state');
    check(s.nativeControl === undefined || ['dashboard', 'external'].includes(s.nativeControl));
    check(s.parentSessionId == null || (ids.has(s.parentSessionId) && s.parentSessionId !== s.id));
    check(s.projectId == null || projectIds.has(s.projectId));
    check(s.relation == null || s.relation === 'subagent');
    if (s.relation === 'subagent') check(!!s.parentSessionId);
    const messageIds = new Set();
    for (const m of s.messages) {
      check(object(m) && UUID.test(m.id) && !messageIds.has(m.id) && typeof m.content === 'string');
      messageIds.add(m.id);
      for (const attempt of array(m, 'trajectory'))
        check(object(attempt) && !['running', 'waiting', 'pending', 'queued'].includes(attempt.status), 'unsafe_state');
      if (m.steering) {
        check(object(m.steering) && ['accepted', 'failed'].includes(m.steering.status), 'unsafe_state');
        check(UUID.test(m.steering.turnId) && STEER_ID.test(m.steering.id));
        if (m.steering.assistantOffset != null) check(Number.isSafeInteger(m.steering.assistantOffset)
          && m.steering.assistantOffset >= 0 && m.steering.assistantOffset <= 16384 && HASH.test(m.steering.assistantPrefixHash));
      }
    }
    for (const i of array(s, 'interactions')) {
      // cockpit-chat load preserves interrupted questions; only pending records
      // can receive an answer (answerInteraction rejects every terminal status).
      check(object(i) && ['resolved', 'cancelled', 'interrupted'].includes(i.status), 'unsafe_state');
      check(UUID.test(i.id) && Array.isArray(i.questions));
      counts.interactionStatuses[i.status] = (counts.interactionStatuses[i.status] || 0) + 1;
    }
    for (const r of array(s, 'steerings')) {
      check(object(r) && ['accepted', 'failed'].includes(r.status), 'unsafe_state');
      check(STEER_ID.test(r.id) && UUID.test(r.turnId) && typeof r.text === 'string' && r.text.length <= 8000);
    }
    for (const r of array(s, 'serviceWrites')) {
      check(object(r) && ['completed', 'refused'].includes(r.status) && r.outcomeUnknown !== true, 'unsafe_state');
      check(UUID.test(r.operationId) && typeof r.canonical === 'string' && r.canonical.length > 0 && r.canonical.length <= 256 * 1024);
    }
    for (const r of array(s, 'requestReceipts'))
      check(object(r) && UUID.test(r.clientRequestId) && UUID.test(r.turnId) && messageIds.has(r.messageId) && HASH.test(r.identity));
    let jobHistory;
    if (s.job) {
      const j = s.job;
      // Runtime evidence: cockpit-chat load()/markInterrupted never dispatch a
      // persisted terminal job. writeReplay only refuses duplicate uncertain
      // writes. Dispatch requires a new request or relay; queued relay is refused
      // below. Terminal failure history is therefore data, not pending execution.
      check(object(j) && (['finished', 'interrupted'].includes(j.state)
        || (j.state === 'partial' && ['research', 'inspect'].includes(j.kind)
          && j.mode === 'plan' && j.started === true && j.partial === true && j.replaySafe === true)
        || (j.state === 'blocked' && j.started === false && !j.partial && j.replaySafe !== false)), 'unsafe_state');
      check(['research', 'inspect', 'implement', 'test'].includes(j.kind));
      const attempts = array(j, 'attempts');
      const terminal = ['completed', 'error', 'cancelled', 'timeout', 'quota',
        'partial', 'interrupted', 'permission_denied', 'unavailable'];
      for (const a of attempts) {
        check(object(a) && terminal.includes(a.status), 'unsafe_state');
        counts.jobAttemptStatuses[a.status] = (counts.jobAttemptStatuses[a.status] || 0) + 1;
        if (a.status === 'partial') counts.historicalPartialAttempts++;
      }
      counts.jobStates[j.state] = (counts.jobStates[j.state] || 0) + 1;
      jobHistory = { state: j.state, kind: j.kind, mode: j.mode ?? null, started: j.started ?? null, partial: j.partial ?? null,
        replaySafe: j.replaySafe ?? null, attemptStatuses: attempts.map(a => a.status) };
    }
    const handles = {};
    check(s.nativeSessions === undefined || object(s.nativeSessions));
    for (const [provider, h] of Object.entries(s.nativeSessions || {})) {
      check(['codex', 'claude'].includes(provider) && object(h) && UUID.test(h.id)
        && Number.isFinite(h.updatedAt) && h.updatedAt > 0);
      check(h.lastMessageId == null || messageIds.has(h.lastMessageId));
      check(h.policy == null || (typeof h.policy === 'string' && POLICY.test(h.policy)));
      handles[provider] = { id: h.id, lastMessageId: h.lastMessageId ?? null, policy: h.policy ?? null };
      counts.nativeHandles++;
      const policy = h.policy || 'unversioned'; counts.policies[policy] = (counts.policies[policy] || 0) + 1;
    }
    counts.messages += s.messages.length;
    counts.externalControl += s.nativeControl === 'external' ? 1 : 0;
    counts.archived += s.archived === true ? 1 : 0;
    counts.subagents += s.relation === 'subagent' ? 1 : 0;
    mapping.push({ sourceSessionId: s.id, destinationSessionId: s.id, parentSessionId: s.parentSessionId ?? null,
      projectId: s.projectId ?? null, nativeControl: s.nativeControl ?? 'dashboard', nativeSessions: handles,
      ...(jobHistory ? { jobHistory } : {}) });
  }
  const relayIds = new Set(), relayRequests = new Set();
  check(array(state, 'relay').length <= 1024);
  for (const r of array(state, 'relay')) {
    check(object(r) && ['delivered', 'refused'].includes(r.status), 'unsafe_state');
    check(UUID.test(r.id) && UUID.test(r.requestId) && ids.has(r.sourceSessionId) && ids.has(r.targetSessionId)
      && r.sourceSessionId !== r.targetSessionId && HASH.test(r.digest) && [1, 2].includes(r.hop)
      && Number.isSafeInteger(r.createdAt) && r.createdAt > 0 && typeof r.text === 'string'
      && r.text.trim().length > 0 && r.text.length <= 4512
      && (r.status !== 'delivered' || UUID.test(r.turnId))
      && (r.expectedIdentity === undefined || HASH.test(r.expectedIdentity)));
    const key = r.sourceSessionId + ':' + r.requestId;
    check(!relayIds.has(r.id) && !relayRequests.has(key)); relayIds.add(r.id); relayRequests.add(key);
  }
  return { counts, mapping, identities: { sessions: [...ids], projects: [...projectIds] } };
}
function freshDestination(root, staged = false) {
  const expected = [BINDING, TOKEN, ...(staged ? [STAGE] : [])].sort();
  check(JSON.stringify(fs.readdirSync(root).sort()) === JSON.stringify(expected), 'destination_not_fresh');
}
function privateWrite(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Python only opens private staged copies. The source's WAL/SHM are never opened
// by SQLite. A committed, stable source snapshot and the backup API preserve WAL
// transactions; copying memory.sqlite alone would lose them.
const SQLITE_BACKUP = [
  'import sqlite3, pathlib, sys, json, hashlib',
  'source, target, idsfile = map(pathlib.Path, sys.argv[1:4])',
  'ids = json.loads(idsfile.read_text(encoding="utf-8"))',
  'src = sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)',
  'src.execute("PRAGMA query_only=ON")',
  'assert src.execute("PRAGMA quick_check").fetchone()[0] == "ok"',
  'assert src.execute("SELECT value FROM meta WHERE key = ?", ("schema_version",)).fetchone()[0] == "1"',
  'tables = {name: src.execute("SELECT count(*) FROM " + name).fetchone()[0] for name in ("memory","proposal","counter","memory_fts")}',
  'for table in ("memory", "proposal"):',
  ' for session, project in src.execute("SELECT session_id, project_id FROM " + table):',
  '  assert session is None or session in ids["sessions"]',
  '  assert project is None or project in ids["projects"]',
  'def digest(db):',
  ' h=hashlib.sha256()',
  ' for line in db.iterdump(): h.update(line.encode("utf-8")); h.update(b"\\n")',
  ' return h.hexdigest()',
  'memory_counts = dict(src.execute("SELECT status, count(*) FROM memory GROUP BY status"))',
  'proposal_counts = dict(src.execute("SELECT status, count(*) FROM proposal GROUP BY status"))',
  'before = digest(src)',
  'with target.open("xb"): pass',
  'dst = sqlite3.connect(str(target), timeout=5)',
  'src.backup(dst, pages=256, sleep=0.01)',
  'assert dst.execute("PRAGMA quick_check").fetchone()[0] == "ok"',
  'assert digest(dst) == before',
  'dst.execute("PRAGMA journal_mode=DELETE")',
  'dst.close(); src.close()',
  'print(json.dumps({"schemaVersion":1, "tables":tables, "memory":memory_counts, "proposals":proposal_counts, "logicalSha256":before}))',
].join('\n');
function backupSqlite(python, source, target, ids) {
  return new Promise((resolve, reject) => {
    execFile(python, ['-I', '-B', '-c', SQLITE_BACKUP, source, target, ids],
      { windowsHide: true, shell: false, timeout: 30000, maxBuffer: 65536 },
      (error, stdout) => {
        if (error) return reject(new AdoptionError('sqlite_backup_failed'));
        try {
          const value = JSON.parse(stdout);
          if (value.schemaVersion !== 1 || !HASH.test(value.logicalSha256) || !object(value.tables)) throw Error();
          resolve(value);
        } catch { reject(new AdoptionError('sqlite_backup_failed')); }
      });
  });
}
async function adoptLegacyState(options = {}) {
  try {
    check(options.offlineConfirmed === true, 'offline_confirmation_required');
    const source = directory(options.sourceRoot), destination = directory(options.destinationRoot);
    check(!within(source, destination) && !within(destination, source), 'overlapping_roots');
    const workspace = directory(options.sourceWorkspace), home = directory(options.sourceUserHome);
    freshDestination(destination);
    const bindingInput = fileSnapshot(destination, BINDING, false, 65536);
    const tokenInput = fileSnapshot(destination, TOKEN, false, 4096);
    check(/^\S+$/.test(tokenInput.bytes.toString('utf8').trim()), 'invalid_binding');
    const binding = parse(bindingInput.bytes, 'invalid_binding');
    check(object(binding) && binding.schema === 1
      && ['backend', 'project'].includes(binding.kind)
      && ['schema', 'userHome', 'installRoot', 'workspace', 'kind', 'githubRepositories', 'netlifySiteIds']
        .sort().join() === Object.keys(binding).sort().join(), 'invalid_binding');
    check(same(directory(binding.installRoot), directory(path.resolve(__dirname, '..')))
      && same(directory(binding.workspace), workspace) && same(directory(binding.userHome), home), 'binding_mismatch');
    const context = resolveInstallation({ installRoot: binding.installRoot, stateRoot: destination,
      userHome: binding.userHome, ...(binding.kind === 'project' ? { projectRoot: binding.workspace } : {}),
      githubRepositories: binding.githubRepositories, netlifySiteIds: binding.netlifySiteIds });
    const expected = { schema: 1, userHome: context.userHome, installRoot: context.installRoot,
      workspace: context.workspace, kind: context.kind,
      githubRepositories: [...context.githubRepositories].sort(), netlifySiteIds: [...context.netlifySiteIds].sort() };
    check(Object.keys(expected).every(key => JSON.stringify(binding[key]) === JSON.stringify(expected[key])), 'binding_mismatch');
    const names = fs.readdirSync(source).sort();
    check(!names.includes(MEMORY + '-journal'), 'unsafe_state');
    const inputs = Object.fromEntries(INPUTS.map(name => [name, fileSnapshot(source, name, ![CHAT, MEMORY].includes(name))]));
    const validated = validateChat(parse(inputs[CHAT].bytes, 'invalid_chat'));
    if (inputs[USAGE]) {
      const usage = parse(inputs[USAGE].bytes, 'invalid_usage');
      check(object(usage) && Array.isArray(usage.records)
        && (usage.agyRecords === undefined || Array.isArray(usage.agyRecords)), 'invalid_usage');
    }
    const unchanged = () => {
      check(JSON.stringify(fs.readdirSync(source).sort()) === JSON.stringify(names), 'source_changed');
      for (const name of INPUTS) {
        const now = fileSnapshot(source, name, true), before = inputs[name];
        check(now === null ? before === null : !!before && now.signature === before.signature && now.sha256 === before.sha256, 'source_changed');
      }
      check(fileSnapshot(destination, BINDING).sha256 === bindingInput.sha256
        && fileSnapshot(destination, TOKEN).sha256 === tokenInput.sha256, 'binding_changed');
    };
    unchanged();
    const stage = path.join(destination, STAGE);
    // Fixed exclusive directory is the adopter lock. On failure it remains a
    // refusal latch with recoverable private files; never retry over it.
    fs.mkdirSync(stage, { mode: 0o700 });
    freshDestination(destination, true);
    for (const [name, input] of Object.entries(inputs)) if (input)
      privateWrite(path.join(stage, name), input.bytes);
    const identities = path.join(stage, 'identities.json');
    privateWrite(identities, JSON.stringify(validated.identities));
    const backup = path.join(stage, 'memory-backup.sqlite');
    const memory = await backupSqlite(options.python || 'python', path.join(stage, MEMORY), backup, identities);
    fs.chmodSync(backup, 0o600);
    unchanged();
    freshDestination(destination, true);
    const proof = {
      schema: 1, preparedAt: new Date().toISOString(), offlineConfirmed: true,
      completionRule: 'Complete only when all output hashes match and .legacy-adoption is absent.',
      sourceRoot: source, destinationRoot: destination, sourceWorkspace: workspace, sourceUserHome: home,
      bindingSha256: bindingInput.sha256, binding: expected,
      counts: validated.counts, sessions: validated.mapping, memory,
      terminalHistoryPolicy: 'Offline terminal job history preserved unchanged; no automatic replay, status conversion or success inference.',
      nativeHandles: 'preserved byte-for-byte; workspace/home are operator-attested, provider continuity is not verified',
      files: {}, inputSnapshots: {}, notImportedEntryCount: names.filter(name => !INPUTS.includes(name)).length,
    };
    for (const [name, input] of Object.entries(inputs)) if (input)
      proof.inputSnapshots[name] = { bytes: input.size, sha256: input.sha256 };
    const outputs = [[MEMORY, backup], ...(inputs[USAGE] ? [[USAGE, path.join(stage, USAGE)]] : []),
      [CHAT, path.join(stage, CHAT)]];
    for (const [name, filename] of outputs) {
      const bytes = fs.readFileSync(filename);
      proof.files[name] = { sourceSha256: inputs[name].sha256, destinationSha256: hash(bytes),
        bytes: bytes.length, method: name === MEMORY ? 'sqlite-backup-from-stable-snapshot' : 'byte-identical' };
    }
    privateWrite(path.join(stage, PROOF), JSON.stringify(proof, null, 2) + '\n');
    // Atomic no-replace publication on the same filesystem. Chat goes LAST:
    // an interrupted copy cannot expose a partially written conversation file.
    for (const [name, filename] of [outputs[0], ...outputs.slice(1, -1), [PROOF, path.join(stage, PROOF)], outputs.at(-1)]) {
      directory(destination);
      fs.linkSync(filename, path.join(destination, name));
      fs.unlinkSync(filename); // Leaves the published file with one link.
    }
    // Delete only named regular staging files; unexpected entries keep the latch.
    for (const name of [...INPUTS, 'identities.json', 'memory-backup.sqlite-journal',
      'memory-backup.sqlite-wal', 'memory-backup.sqlite-shm']) {
      const file = path.join(stage, name);
      try {
        const stat = fs.lstatSync(file);
        check(stat.isFile() && !stat.isSymbolicLink(), 'unsafe_file');
        fs.unlinkSync(file);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    fs.rmdirSync(stage);
    return proof;
  } catch (error) {
    if (error instanceof AdoptionError) throw error;
    // Never expose native exceptions, input text, SQLite stderr or credentials.
    throw new AdoptionError('adoption_io_failed');
  }
}
async function main(argv = process.argv.slice(2)) {
  try {
    const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      'source-root': { type: 'string' }, 'destination-root': { type: 'string' },
      'source-workspace': { type: 'string' }, 'source-user-home': { type: 'string' },
      'confirm-offline': { type: 'boolean' }, python: { type: 'string' },
    } });
    const proof = await adoptLegacyState({ sourceRoot: values['source-root'], destinationRoot: values['destination-root'],
      sourceWorkspace: values['source-workspace'], sourceUserHome: values['source-user-home'],
      offlineConfirmed: values['confirm-offline'], python: values.python });
    process.stdout.write(JSON.stringify({ status: 'adopted', counts: proof.counts,
      proof: path.join(proof.destinationRoot, PROOF) }) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: error instanceof AdoptionError ? error.code : 'invalid_arguments' }) + '\n');
    process.exitCode = 1;
  }
}
// Pure schema validation for offline snapshot checks; does not read or write files.
module.exports = { adoptLegacyState, validateChat, AdoptionError };
if (require.main === module) main();
