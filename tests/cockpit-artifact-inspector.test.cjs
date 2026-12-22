'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { runArtifactInspection: inspect, validateArtifactArgs: validate, LIMITS } = require('../src/workspace/cockpit-artifact-inspector.cjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-test-')));
  t.after(() => { assert.ok(root.startsWith(fs.realpathSync.native(os.tmpdir()) + path.sep)); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (name, text) => { const full = path.join(root, name); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); return full; };
  return { root, write, run: (operation, name, args = {}, options = {}) => inspect({ worktree: root, arguments: { operation, path: name, ...args }, ...options }) };
}
function changingIo(change) {
  let changed = false;
  return { ...fs.promises, open: async (...args) => {
    const handle = await fs.promises.open(...args), read = handle.read.bind(handle);
    handle.read = async (...args) => { const r = await read(...args); if (!changed) { changed = true; await change(); } return r; }; return handle;
  } };
}
test('known candidate names list/read/hash exact bytes and paginate without recursion', async t => {
  const f = fixture(t), names = ['.dashboard-build/local-inventory-1.8.11.json', '.dashboard-build/review-manifest.json',
    '.dashboard-build/cockpit-1.8.14-coordinator-notes.md', '.dashboard-build/preservation-report.md',
    '.dashboard-build/packages/cockpit-1.8.14/cockpit-1.8.14-manifest.json',
    '.dashboard-build/packages/cockpit-1.8.14/cockpit-1.8.14-review-report.md',
    '.dashboard-build/packages/cockpit-1.8.14/review/review-report.md', '.dashboard-build/packages/cockpit-1.8.14/runtime/cockpit-chat.cjs'];
  for (const name of names) {
    const bytes = Buffer.from('\uFEFF' + 'line\r\n'.repeat(name.includes('1.8.14-manifest') ? 11000 : 100)); f.write(name, bytes);
    const read = await f.run('read', name, { startLine: 2, maxLines: 2 });
    assert.equal(read.status, 'completed', JSON.stringify(read)); assert.equal(read.lines.length, 2); assert.equal(read.lines[0].line, 2); assert.equal(read.truncated, true);
    assert.equal((await f.run('hash', name)).sha256, sha(bytes));
  }
  let cursor, entries = [];
  do { const r = await f.run('list', '.dashboard-build', { limit: 2, ...(cursor ? { cursor } : {}) });
    assert.equal(r.status, 'completed', JSON.stringify(r)); entries.push(...r.entries); cursor = r.nextCursor;
  } while (cursor);
  assert.equal(entries.length, 5); assert.ok(entries.some(e => e.name === 'packages'));
  assert.ok(entries.every(e => !e.path.includes('runtime/')));
});
test('closed path/operation validation and case-insensitive exclusion protect state without revealing existence', async t => {
  for (const name of ['../report.md', 'src/../report.md', '/report.md', 'C:\\report.md', '\\\\host\\share', 'src\\..\\report.md',
    'report.md:secret', 'src./file.md', 'src /file.md', 'NUL.md', 'COM1', 'a\0.md']) assert.equal(validate({ operation: 'hash', path: name }).ok, false, name);
  assert.equal(validate({ operation: 'list', path: '.', recursive: true }).ok, false);
  assert.equal(validate({ operation: 'hash', path: 'a.js', limit: 2 }).ok, false);
  const f = fixture(t); f.write('.DASHBOARD-BUILD/REVIEW-MANIFEST.JSON', '{}');
  assert.equal((await f.run('read', '.DASHBOARD-BUILD\\REVIEW-MANIFEST.JSON')).status, 'completed');
  for (const name of ['DaTa\\AgEnT_CoNfIg.JsOn', '.ENV', 'src/secrets.json', '.dashboard-build/notes.md',
    '.dashboard-build/review-prompt.md', '.dashboard-build/cockpit-foo-coordinator-notes.md',
    '.dashboard-build/dsh-123-recovery-result.json', '.dashboard-build/BACKUPS/REPORT.MD',
    '.dashboard-build/packages/cockpit-1.8.14/runtime/session-store.json']) {
    const r = await f.run('read', name); assert.equal(r.status, 'excluded', name); assert.equal(r.path, undefined); assert.equal(r.sizeBytes, undefined);
  }
  f.write('.dashboard-build/dsh-123-recovery-result.json', 'PRIVATE');
  const r = await f.run('list', '.dashboard-build'); assert.ok(Object.keys(r.excluded).length); assert.ok(!JSON.stringify(r).includes('dsh-123'));
  assert.equal((await f.run('read', 'missing.js')).status, 'missing');
});
test('junctions, in-tree links and hardlinks are refused', async t => {
  const f = fixture(t), file = f.write('safe/report.md', 'SAFE');
  fs.symlinkSync(path.join(f.root, 'safe'), path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.linkSync(file, path.join(f.root, 'alias.md'));
  for (const name of ['linked/report.md', 'alias.md']) { const r = await f.run('hash', name); assert.equal(r.reason, 'link_excluded'); assert.equal(r.sha256, undefined); }
  const r = await inspect({ worktree: path.join(f.root, 'linked'), arguments: { operation: 'list', path: '.' } }); assert.equal(r.reason, 'link_excluded');
});
test('parent directory entry churn keeps hash valid; target mutation suppresses both hash and text', async t => {
  const f = fixture(t), file = f.write('reports/report.md', 'BEFORE\r\n');
  const stable = await f.run('hash', 'reports/report.md', {}, { io: changingIo(() => f.write('unrelated.js', 'new')) });
  assert.equal(stable.sha256, sha('BEFORE\r\n'), JSON.stringify(stable));
  for (const op of ['hash', 'read']) {
    fs.writeFileSync(file, 'BEFORE');
    const r = await f.run(op, 'reports/report.md', {}, { io: changingIo(() => { fs.writeFileSync(file, 'AFTER!'); fs.utimesSync(file, new Date(), new Date(Date.now() + 2000)); }) });
    assert.equal(r.status, 'changed'); assert.equal(r.sha256, undefined); assert.equal(r.lines, undefined);
  }
});
test('directory pagination rejects stale snapshots and reports unreadable entries honestly', async t => {
  const f = fixture(t); f.write('a.js', 'a'); f.write('b.js', 'b');
  const page = await f.run('list', '.', { limit: 1 }); assert.ok(page.nextCursor);
  f.write('c.js', 'c'); const stale = await f.run('list', '.', { cursor: page.nextCursor }); assert.equal(stale.status, 'changed'); assert.equal(stale.nextCursor, null);
  const io = { ...fs.promises, lstat: async (full, opts) => { if (full === path.join(f.root, 'b.js')) throw Object.assign(Error('PRIVATE'), { code: 'EACCES' }); return fs.promises.lstat(full, opts); } };
  const unreadable = await f.run('list', '.', {}, { io }); assert.equal(unreadable.unreadable.unreadable, 1); assert.equal(unreadable.truncated, true); assert.ok(!JSON.stringify(unreadable).includes('PRIVATE'));
});
test('oversize, 5-second deadline, cancellation and output bounds never publish a partial valid hash', async t => {
  const f = fixture(t), file = f.write('large.js', ''); fs.truncateSync(file, LIMITS.hashBytes + 1);
  for (const op of ['read', 'hash']) { const r = await f.run(op, 'large.js'); assert.equal(r.status, 'too_large'); assert.equal(r.sha256, undefined); }
  f.write('report.md', 'x'.repeat(100000)); let time = 0;
  const timeout = await f.run('hash', 'report.md', {}, { now: () => time, io: changingIo(() => { time = LIMITS.deadlineMs + 1; }) }); assert.equal(timeout.status, 'timeout'); assert.equal(timeout.sha256, undefined);
  const controller = new AbortController(); controller.abort(); assert.equal((await f.run('hash', 'report.md', {}, { signal: controller.signal })).status, 'cancelled');
  f.write('report.md', '\u5b57'.repeat(30000)); const read = await f.run('read', 'report.md'); assert.equal(read.truncated, true); assert.equal(read.lines[0].truncated, true); assert.ok(read.lines[0].text.length); assert.ok(Buffer.byteLength(JSON.stringify(read)) <= LIMITS.resultBytes);
});
test('binary fonts hash only in bridge-ui/packaged runtime; binary reads stay excluded', async t => {
  const f = fixture(t), bytes = Buffer.from([0, 255, 13, 10, 128]);
  for (const name of ['bridge-ui/fonts/ui.woff2', '.dashboard-build/packages/cockpit-1.8.14/runtime/fonts/ui.ttf', '.dashboard-build/packages/cockpit-1.8.14/bridge-ui/fonts/ui.woff']) {
    f.write(name, bytes); assert.equal((await f.run('hash', name)).sha256, sha(bytes)); assert.equal((await f.run('read', name)).status, 'excluded');
    assert.deepEqual((await f.run('list', path.posix.dirname(name))).entries[0].operations, ['hash']);
  }
  assert.equal((await f.run('hash', 'elsewhere/ui.woff2')).status, 'excluded');
});
test('every sibling request uses existing fresh repository-membership proof', async t => {
  const f = fixture(t), sibling = fixture(t); sibling.write('report.md', 'sibling'); const calls = [];
  const worktreeModule = { resolveInspectedWorktree: async args => { calls.push(args); return { ok: true, worktree: sibling.root }; } };
  for (const op of ['read', 'hash']) assert.equal((await f.run(op, 'report.md', { worktree: sibling.root }, { worktreeModule })).status, 'completed');
  assert.equal(calls.length, 2); assert.equal(calls[0].worktree, f.root);
  assert.equal((await f.run('hash', 'report.md', { worktree: sibling.root }, { worktreeModule: null })).reason, 'worktree_inspector_unavailable');
});

test('canonical target policy defeats short aliases for protected files/directories and outside paths', async t => {
  const f = fixture(t), outside = fixture(t);
  f.write('alias.json', '{}'); f.write('credentials.json', 'PRIVATE');
  f.write('.dashboard-build/backups/report.md', 'PRIVATE_BACKUP'); outside.write('report.md', 'OUTSIDE');
  let opens = 0;
  for (const destination of [path.join(f.root, 'credentials.json'), path.join(f.root, '.dashboard-build/backups/report.md'), path.join(outside.root, 'report.md')]) {
    const io = { ...fs.promises,
      realpath: async full => full === path.join(f.root, 'alias.json') ? destination : fs.promises.realpath(full),
      open: async () => { opens++; throw Error('must not open protected alias'); } };
    for (const operation of ['read', 'hash']) {
      const r = await f.run(operation, 'alias.json', {}, { io });
      assert.equal(r.status, 'excluded'); assert.equal(r.sha256, undefined); assert.equal(r.lines, undefined); assert.equal(r.path, undefined);
    }
    const list = await f.run('list', '.', {}, { io });
    assert.ok(!list.entries.some(e => e.name === 'alias.json')); assert.ok(!JSON.stringify(list).includes('PRIVATE'));
  }
  assert.equal(opens, 0);
  fs.mkdirSync(path.join(f.root, 'hidden-dir'));
  const aliasDir = { ...fs.promises, realpath: async full => full === path.join(f.root, 'hidden-dir')
    ? path.join(f.root, '.dashboard-build/backups') : fs.promises.realpath(full) };
  assert.equal((await f.run('list', 'hidden-dir', {}, { io: aliasDir })).status, 'excluded');
});

test('harmless root alias canonicalizes while retaining permitted relative source access', async t => {
  const canonical = fixture(t), alias = fixture(t); canonical.write('report.md', 'SAFE');
  const io = { ...fs.promises, realpath: async full => full === alias.root ? canonical.root : fs.promises.realpath(full) };
  const r = await inspect({ worktree: alias.root, arguments: { operation: 'hash', path: 'report.md' }, io });
  assert.equal(r.status, 'completed'); assert.equal(r.worktree, canonical.root); assert.equal(r.sha256, sha('SAFE'));
});

test('packaged package-lock and DSH patch have exact-name read/hash exceptions only', async t => {
  const f = fixture(t);
  for (const prefix of ['.dashboard-build/packages/cockpit-1.8.14/', '.dashboard-build/packages/cockpit-1.8.14/runtime/']) {
    for (const name of ['package.json', 'package-lock.json', 'cockpit-dsh.patch.yml']) {
      f.write(prefix + name, 'known packaged input\r\n');
      assert.equal((await f.run('read', prefix + name)).status, 'completed');
      assert.equal((await f.run('hash', prefix + name)).sha256, sha('known packaged input\r\n'));
    }
    for (const name of ['config.json', 'other.patch.yml']) assert.equal((await f.run('read', prefix + name)).status, 'excluded');
  }
});

 test('shipped native-history source is inspectable while history data stays excluded', async t => {
  const f=fixture(t), base='.dashboard-build/packages/cockpit-1.8.14/runtime/';
  f.write(base+'cockpit-native-history.cjs', 'module.exports = {};');
  assert.equal((await f.run('hash',base+'cockpit-native-history.cjs')).sha256,sha('module.exports = {};'));
  for(const n of ['native-history.json','history/session.cjs','cockpit-native-history.json']) {
    f.write(base+n,'PRIVATE');assert.equal((await f.run('read',base+n)).status,'excluded');
  }
});
