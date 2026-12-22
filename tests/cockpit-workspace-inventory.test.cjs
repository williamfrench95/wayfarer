'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceInventory } = require('../src/workspace/cockpit-workspace-inventory.cjs');

async function fixture(t) {
  const base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'workspace-inventory-'));
  t.after(() => fs.promises.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'approved');
  await fs.promises.mkdir(root);
  const mkdir = async name => {
    const p = path.join(root, name);
    await fs.promises.mkdir(p, { recursive: true });
    return p;
  };
  return { base, root, mkdir };
}

test('ordinary folders, independent repositories and git-file indicators; metadata only', async t => {
  const { root, mkdir } = await fixture(t);
  await mkdir('alpha/.git/objects');
  await mkdir('beta/.git');
  const linked = await mkdir('linked');
  await mkdir('ordinary');
  await fs.promises.writeFile(path.join(linked, '.git'), 'gitdir: SECRET_OUTSIDE_LOCATION');
  await fs.promises.writeFile(path.join(root, 'private.env'), 'SECRET_CONTENT');
  for (const key of ['readFile', 'open', 'writeFile', 'mkdir', 'unlink']) {
    t.mock.method(fs.promises, key, () => { throw new Error(`Forbidden: ${key}`); });
  }
  const cp = require('node:child_process');
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    t.mock.method(cp, key, () => { throw new Error('No subprocess'); });
  }
  const inv = createWorkspaceInventory({ readRoots: [root] });
  const result = await inv.inspect({ path: root });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.entries.map(e => [e.name, e.kind, e.git]), [
    ['approved', 'folder', null], ['alpha', 'repository', 'directory'],
    ['beta', 'repository', 'directory'], ['linked', 'repository', 'file'],
    ['ordinary', 'folder', null],
  ]);
  assert.equal(result.entries.find(e => e.name === 'linked').repositoryType, 'git-file');
  assert.doesNotMatch(JSON.stringify(result), /SECRET|private\.env|objects/);
  assert.equal((await inv.inspect({ path: linked })).entries[0].git, 'file');
});

test('stable sorted depth-first pages include every folder exactly once', async t => {
  const { root, mkdir } = await fixture(t);
  for (const name of ['z', 'a-z', 'a/child', 'a/second', 'b']) await mkdir(name);
  const full = await createWorkspaceInventory({ readRoots: [root] }).inspect({ path: root });
  const inv = createWorkspaceInventory({ readRoots: [root], maxEntries: 2 });
  let cursor; const entries = [];
  do {
    const page = await inv.inspect({ path: root, cursor });
    assert.ok(page.entries.length <= 2);
    if (page.nextCursor) {
      assert.equal(page.status, 'truncated');
      assert.equal(page.reason, 'page_limit');
      assert.deepEqual(await inv.inspect({ path: root, cursor }), page);
    }
    entries.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(entries, full.entries);
  assert.equal(new Set(entries.map(e => e.path)).size, entries.length);
});

test('depth is clamped; depth omissions remain explicit even on final page', async t => {
  const { root, mkdir } = await fixture(t);
  await mkdir('one/two/three');
  const inv = createWorkspaceInventory({ readRoots: [root], maxDepth: 1 });
  const result = await inv.inspect({ path: root, depth: 99 });
  assert.equal(result.depth, 1);
  assert.equal(result.status, 'truncated');
  assert.equal(result.nextCursor, null);
  assert.equal(result.entries.at(-1).reason, 'depth_limit');
  assert.deepEqual(result.entries.map(e => e.depth), [0, 1]);
  const zero = await inv.inspect({ path: root, depth: 0 });
  assert.equal(zero.entries.length, 1);
  assert.equal(zero.status, 'truncated');
});

test('traversal, sibling prefix, missing, non-directory, and unconfigured roots', async t => {
  const { base, root } = await fixture(t);
  const sibling = path.join(base, 'approved-other');
  await fs.promises.mkdir(sibling);
  const inv = createWorkspaceInventory({ readRoots: [root] });
  for (const p of [sibling, path.join(root, '..'), path.join(root, '..', 'approved-other')]) {
    assert.equal((await inv.inspect({ path: p })).status, 'excluded');
  }
  assert.equal((await inv.inspect({ path: path.join(root, 'missing') })).status, 'not_found');
  await fs.promises.writeFile(path.join(root, 'file'), 'private');
  assert.equal((await inv.inspect({ path: path.join(root, 'file') })).reason, 'not_directory');
  assert.equal((await createWorkspaceInventory({ readRoots: [] }).inspect({ path: root })).status, 'excluded');
});

test('cursor validation binds path and effective depth, without changing authorization', async t => {
  const { root, mkdir } = await fixture(t);
  const child = await mkdir('child/grandchild');
  const inv = createWorkspaceInventory({ readRoots: [root], maxEntries: 1 });
  const first = await inv.inspect({ path: root });
  for (const args of [
    { path: root, cursor: 'invalid' }, { path: child, cursor: first.nextCursor },
    { path: root, depth: 0, cursor: first.nextCursor },
    { path: root, cursor: Buffer.from(JSON.stringify({ version: 1, path: root, depth: 2, after: '../escape' })).toString('base64url') },
    { path: 'relative' }, { path: root, depth: -1 }, { path: root, depth: 0.5 },
  ]) assert.equal((await inv.inspect(args)).status, 'invalid_request');
  assert.throws(() => createWorkspaceInventory({ readRoots: [root], maxEntries: 0 }), TypeError);
  assert.throws(() => createWorkspaceInventory({ readRoots: ['relative'] }), TypeError);
});

test('secret directory and .git exclusion applies to listing and direct requests', async t => {
  const { root, mkdir } = await fixture(t);
  await mkdir('.ssh/private');
  await mkdir('.selective-bridge-state/sessions');
  await mkdir('.git/objects');
  const inv = createWorkspaceInventory({ readRoots: [root] });
  const result = await inv.inspect({ path: root });
  assert.equal(result.entries.find(e => e.name === '.ssh').status, 'excluded');
  assert.doesNotMatch(JSON.stringify(result), /private|sessions|objects/);
  for (const tail of ['.ssh', '.ssh/private', '.git', '.selective-bridge-state/sessions']) {
    assert.equal((await inv.inspect({ path: path.join(root, tail) })).status, 'excluded');
  }
});

test('escaping and internal junctions, link ancestors, and linked configured roots are excluded', async t => {
  const { base, root, mkdir } = await fixture(t);
  const outside = path.join(base, 'outside');
  await fs.promises.mkdir(path.join(outside, 'hidden'), { recursive: true });
  const inside = await mkdir('inside');
  for (const [name, target] of [['escape', outside], ['alias', inside]]) {
    await fs.promises.symlink(target, path.join(root, name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const inv = createWorkspaceInventory({ readRoots: [root] });
  const result = await inv.inspect({ path: root });
  for (const name of ['escape', 'alias']) assert.equal(result.entries.find(e => e.name === name).status, 'excluded');
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
  assert.equal((await inv.inspect({ path: path.join(root, 'escape', 'hidden') })).status, 'excluded');
  const aliasRoot = createWorkspaceInventory({ readRoots: [path.join(root, 'escape')] });
  assert.equal((await aliasRoot.inspect({ path: path.join(root, 'escape') })).status, 'excluded');
});

test('permission errors are explicit and sanitized at root and child; siblings survive', async t => {
  const { root, mkdir } = await fixture(t);
  const blocked = await mkdir('blocked');
  await mkdir('readable');
  const original = fs.promises.readdir;
  let denied = blocked;
  t.mock.method(fs.promises, 'readdir', async (p, ...args) => {
    if (p === denied) throw Object.assign(new Error('SECRET error detail'), { code: 'EACCES' });
    return original.call(fs.promises, p, ...args);
  });
  const inv = createWorkspaceInventory({ readRoots: [root] });
  const paged = createWorkspaceInventory({ readRoots: [root], maxEntries: 1 });
  const firstPage = await paged.inspect({ path: root });
  const result = await inv.inspect({ path: root });
  assert.equal(result.entries.find(e => e.name === 'blocked').status, 'permission_denied');
  assert.ok(result.entries.some(e => e.name === 'readable'));
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  denied = root;
  assert.equal((await inv.inspect({ path: root })).status, 'permission_denied');
  assert.equal((await paged.inspect({ path: root, cursor: firstPage.nextCursor })).status, 'permission_denied');
});

test('independent approved roots and canonical escape checks', async t => {
  const { base, root, mkdir } = await fixture(t);
  const second = path.join(base, 'second');
  await fs.promises.mkdir(second);
  const child = await mkdir('child');
  const inv = createWorkspaceInventory({ readRoots: [root, second] });
  assert.equal((await inv.inspect({ path: second })).status, 'ok');
  const original = fs.promises.realpath;
  t.mock.method(fs.promises, 'realpath', async (p, ...args) => p === child ? second : original.call(fs.promises, p, ...args));
  // Even another approved root cannot be substituted through a selected root.
  const result = await inv.inspect({ path: child });
  assert.equal(result.status, 'excluded');
  assert.equal(result.reason, 'outside_read_roots');
  assert.deepEqual(result.entries, []);
});

test('.git junction is only an excluded marker, never a followed repository', async t => {
  const { base, root } = await fixture(t);
  const outside = path.join(base, 'git-target');
  await fs.promises.mkdir(path.join(outside, 'secret'), { recursive: true });
  await fs.promises.symlink(outside, path.join(root, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await createWorkspaceInventory({ readRoots: [root] }).inspect({ path: root });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].kind, 'folder');
  assert.equal(result.entries[0].git, null);
  assert.equal(result.entries[0].gitStatus, 'excluded');
  assert.doesNotMatch(JSON.stringify(result), /git-target|secret/);
});
