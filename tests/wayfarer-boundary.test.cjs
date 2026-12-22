'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveInstallation, assertServiceScope } = require('../src/bridge/wayfarer-boundary.cjs');

const canonical = p => {
  const real = fs.realpathSync.native(fs.realpathSync(p));
  return process.platform === 'win32' ? real.toLowerCase() : real;
};
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-boundary-'));
  t.after(() => {
    const absolute = path.resolve(root);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith('wayfarer-boundary-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const dir = name => { const p = path.join(root, name); fs.mkdirSync(p, { recursive: true }); return p; };
  return { root, dir, options: { installRoot: dir('install'), stateRoot: dir('state'), userHome: root } };
}
function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}
function git(t, cwd, args) {
  const result = spawnSync('git', ['-c', 'safe.directory=', '-c', `safe.directory=${cwd.replaceAll('\\', '/')}`, '-C', cwd, ...args],
    { encoding: 'utf8', timeout: 5000, maxBuffer: 65536, windowsHide: true, env: gitEnv() });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function hasGit(t) {
  const r = spawnSync('git', ['--version'], { env: gitEnv(), timeout: 2000, windowsHide: true });
  if (r.error?.code === 'ENOENT') { t.skip('Git is not installed; shared metadata test skipped'); return false; }
  assert.ifError(r.error);
  assert.equal(r.status, 0);
  return true;
}
function alias(t, target, link) {
  try { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip(`Directory alias unavailable: ${error.code}`); return false; }
    throw error;
  }
  return true;
}

test('default is frozen backend-only installation workspace with no target', t => {
  const { options } = fixture(t);
  const c = resolveInstallation(options);
  assert.equal(c.kind, 'backend');
  assert.equal(c.workspace, canonical(options.installRoot));
  assert.equal(c.worktree, null);
  assert.equal(c.projectRoot, null);
  assert.equal(c.userHome, canonical(options.userHome));
  assert.deepEqual(c.githubRepositories, []);
  assert.deepEqual(c.netlifySiteIds, []);
  for (const value of [c, c.protectedRoots, c.githubRepositories, c.netlifySiteIds]) assert.ok(Object.isFrozen(value));
  assert.throws(() => assertServiceScope(c, { service: 'github', repository: 'owner/repo' }), /backend/);
  assert.throws(() => assertServiceScope(c, { service: 'netlify', siteId: 'site' }), /backend/);
});

test('all required roots must be explicit existing directories', t => {
  const { dir, root, options } = fixture(t);
  const file = path.join(root, 'plain-file'); fs.writeFileSync(file, 'fixture');
  for (const key of ['installRoot', 'stateRoot', 'userHome']) {
    for (const bad of [undefined, null, '', 42, path.join(root, 'missing'), file]) {
      assert.throws(() => resolveInstallation({ ...options, [key]: bad }), undefined, `${key}: ${bad}`);
    }
  }
  for (const bad of ['', 42, path.join(root, 'missing-project'), file]) {
    assert.throws(() => resolveInstallation({ ...options, projectRoot: bad }));
  }
  assert.equal(resolveInstallation({ ...options, projectRoot: dir('project') }).kind, 'project');
});

test('portable native userHome may contain installation, state, and project', t => {
  const { dir, options } = fixture(t);
  const projectRoot = dir('Atlas');
  const c = resolveInstallation({ ...options, projectRoot });
  assert.equal(c.kind, 'project');
  assert.equal(c.workspace, canonical(projectRoot));
  assert.equal(c.worktree, canonical(projectRoot));
  assert.deepEqual(c.protectedRoots, [canonical(options.installRoot), canonical(options.stateRoot)]);
  assert.equal(resolveInstallation({ ...options, userHome: options.installRoot, projectRoot }).kind, 'project');
});

test('state and install reject equality and ancestors in both directions', t => {
  const { root, dir, options } = fixture(t);
  for (const stateRoot of [options.installRoot, dir('install/state-child'), root]) {
    assert.throws(() => resolveInstallation({ ...options, stateRoot }), /stateRoot.*installRoot/);
  }
  assert.throws(() => resolveInstallation({ ...options, installRoot: dir('state/install-child') }), /stateRoot.*installRoot/);
});

test('project rejects installation/state equality and ancestry, accepts prefix siblings', t => {
  const { root, dir, options } = fixture(t);
  for (const projectRoot of [options.installRoot, dir('install/child'), root, options.stateRoot, dir('state/child')]) {
    assert.throws(() => resolveInstallation({ ...options, projectRoot }), /overlap/);
  }
  assert.throws(() => resolveInstallation({ ...options, projectRoot: dir('parent'), stateRoot: dir('parent/state') }), /overlap/);
  assert.equal(resolveInstallation({ ...options, projectRoot: dir('installation-sibling') }).kind, 'project');
});

test('canonical root junction aliases cannot bypass installation/state overlap', t => {
  const { root, options } = fixture(t);
  const link = path.join(root, 'alias-install');
  if (!alias(t, options.installRoot, link)) return;
  assert.throws(() => resolveInstallation({ ...options, projectRoot: link }), /overlap/);
  assert.throws(() => resolveInstallation({ ...options, stateRoot: link }), /overlap/);
});

test('valid project aliases resolve to canonical worktree; descendant links are not scanned', t => {
  const { root, dir, options } = fixture(t);
  const projectRoot = dir('project');
  const link = path.join(root, 'project-alias');
  if (!alias(t, projectRoot, link)) return;
  if (!alias(t, options.installRoot, path.join(projectRoot, 'external-link'))) return;
  assert.equal(resolveInstallation({ ...options, projectRoot: link }).worktree, canonical(projectRoot));
});

test('Windows path case aliases are normalized', { skip: process.platform !== 'win32' }, t => {
  const { options } = fixture(t);
  assert.throws(() => resolveInstallation({ ...options, projectRoot: options.installRoot.toUpperCase() }), /overlap/);
  assert.equal(resolveInstallation({ ...options, installRoot: options.installRoot.toUpperCase() }).installRoot, canonical(options.installRoot));
});

test('GitHub exact case-insensitive and Netlify exact case-sensitive scopes', t => {
  const { dir, options } = fixture(t);
  const githubRepositories = ['Owner/Atlas']; const netlifySiteIds = ['Site-123'];
  const c = resolveInstallation({ ...options, projectRoot: dir('Atlas'), githubRepositories, netlifySiteIds });
  githubRepositories.push('other/repo'); netlifySiteIds.push('other-site');
  assert.deepEqual(c.githubRepositories, ['owner/atlas']);
  assert.deepEqual(c.netlifySiteIds, ['Site-123']);
  assert.equal(assertServiceScope(c, { service: 'github', repository: 'OWNER/ATLAS' }), true);
  assert.equal(assertServiceScope(c, { service: 'netlify', siteId: 'Site-123' }), true);
  for (const repository of ['other/repo', 'owner/atlas-extra', 'owner/atlas/child']) {
    assert.throws(() => assertServiceScope(c, { service: 'github', repository }));
  }
  for (const siteId of ['site-123', 'other-site', 'Site-123/child']) {
    assert.throws(() => assertServiceScope(c, { service: 'netlify', siteId }));
  }
  assert.throws(() => assertServiceScope(c, { service: 'github' }));
  assert.throws(() => assertServiceScope(c, { service: 'netlify' }));
  assert.throws(() => assertServiceScope(c, { service: 'unknown' }));
  assert.throws(() => assertServiceScope(c, { service: 'github', repository: 'OWNER/ATLAS', write: 'false' }));
  assert.throws(() => assertServiceScope({ ...c }, { service: 'github', repository: 'owner/atlas' }), /context/);
});

test('backend allowlists permit explicit scoped reads only, never service writes', t => {
  const { options } = fixture(t);
  const c = resolveInstallation({ ...options, githubRepositories: ['owner/repo'], netlifySiteIds: ['Site'] });
  for (const args of [{ service: 'github', repository: 'owner/repo' }, { service: 'netlify', siteId: 'Site' }]) {
    assert.throws(() => assertServiceScope(c, args), /backend/);
    assert.throws(() => assertServiceScope(c, { ...args, write: true }), /backend/);
    assert.equal(assertServiceScope(c, { ...args, write: false }), true);
  }
  assert.throws(() => assertServiceScope(c, { service: 'github', repository: 'other/repo', write: false }), /allowlist/);
});

test('repository syntax and allowlist types are validated without coercion', t => {
  const { options } = fixture(t);
  for (const repo of ['repo', 'a/b/c', 'https://github.com/a/b', '-owner/repo', 'owner-/repo', 'a/..', 'a/.', 'a/*', ' a/b', 'a/b ', 'a/b\n', 'a\\b', 123, 'a/'.concat('x'.repeat(101)), `${'a'.repeat(40)}/repo`]) {
    assert.throws(() => resolveInstallation({ ...options, githubRepositories: [repo] }), /repository/);
  }
  for (const bad of ['a/b', null, {}, [undefined]]) assert.throws(() => resolveInstallation({ ...options, githubRepositories: bad }));
  for (const bad of ['site', null, {}, [''], ['site\n'], ['site/path'], [123]]) assert.throws(() => resolveInstallation({ ...options, netlifySiteIds: bad }));
});

test('shared Git common directory rejects linked worktrees despite different paths', t => {
  if (!hasGit(t)) return;
  const { root, options } = fixture(t);
  git(t, options.installRoot, ['init']);
  const projectRoot = path.join(root, 'linked-worktree');
  git(t, options.installRoot, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--orphan', projectRoot]);
  assert.throws(() => resolveInstallation({ ...options, projectRoot }), /shared Git common directory/);
});

test('separate Git repositories are allowed and inherited GIT variables are ignored', t => {
  if (!hasGit(t)) return;
  const { dir, options } = fixture(t);
  const projectRoot = dir('Atlas');
  git(t, options.installRoot, ['init']); git(t, projectRoot, ['init']);
  const injected = { GIT_DIR: path.join(options.installRoot, '.git'), GIT_WORK_TREE: options.installRoot,
    GIT_COMMON_DIR: path.join(options.installRoot, '.git'), GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*', GIT_CONFIG_GLOBAL: path.join(projectRoot, 'does-not-exist') };
  const prior = Object.fromEntries(Object.keys(injected).map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, injected);
    assert.equal(resolveInstallation({ ...options, projectRoot }).kind, 'project');
    for (const [key, value] of Object.entries(injected)) assert.equal(process.env[key], value);
  } finally {
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('two sibling directories within one Git repository share metadata and reject', t => {
  if (!hasGit(t)) return;
  const { root, dir, options } = fixture(t);
  git(t, root, ['init']);
  assert.throws(() => resolveInstallation({ ...options, projectRoot: dir('project') }), /shared Git common directory/);
});

test('malformed Git metadata fails closed', t => {
  if (!hasGit(t)) return;
  const { dir, options } = fixture(t);
  const projectRoot = dir('broken-git');
  fs.writeFileSync(path.join(projectRoot, '.git'), 'gitdir: ./nonexistent\n');
  assert.throws(() => resolveInstallation({ ...options, projectRoot }), /Git/);
});
// os.tmpdir() can itself be an 8.3 alias on Windows. The native form must
// identify the same installation, even though the input strings differ.
test('Windows short-name and native long-name aliases cannot bypass overlap', { skip: process.platform !== 'win32' }, t => {
  const { options } = fixture(t);
  const nativeInstall = fs.realpathSync.native(options.installRoot);
  assert.throws(() => resolveInstallation({ ...options, projectRoot: nativeInstall }), /overlap/);
  assert.equal(resolveInstallation(options).installRoot, nativeInstall.toLowerCase());
});
for (const owner of ['project', 'installation']) {
  for (const target of ['state', 'other']) {
    test(owner + ' separate Git metadata rejects overlap with ' + target + ' root', t => {
      if (!hasGit(t)) return;
      const { dir, options } = fixture(t);
      const projectRoot = dir('project');
      const worktree = owner === 'project' ? projectRoot : options.installRoot;
      const protectedRoot = target === 'state' ? options.stateRoot
        : owner === 'project' ? options.installRoot : projectRoot;
      git(t, worktree, ['init', '--separate-git-dir', path.join(protectedRoot, 'metadata')]);
      assert.throws(() => resolveInstallation({ ...options, projectRoot }),
        /Git (directory|common directory).*overlap/);
    });
  }
}

test('backend-only installation rejects Git metadata inside state', t => {
  if (!hasGit(t)) return;
  const { options } = fixture(t);
  git(t, options.installRoot, ['init', '--separate-git-dir', path.join(options.stateRoot, 'metadata')]);
  assert.throws(() => resolveInstallation(options), /Git (directory|common directory).*stateRoot.*overlap/);
});

for (const protectedPart of ['directory', 'common directory']) {
  test('linked project rejects protected Git ' + protectedPart + ' independently', t => {
    if (!hasGit(t)) return;
    const { root, dir, options } = fixture(t);
    const primary = dir('primary');
    const common = protectedPart === 'common directory'
      ? path.join(options.installRoot, 'metadata') : path.join(root, 'metadata');
    git(t, primary, ['init', '--separate-git-dir', common]);
    const projectRoot = path.join(root, 'project');
    git(t, primary, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--orphan', projectRoot]);
    const oldAdmin = git(t, projectRoot, ['rev-parse', '--absolute-git-dir']);
    const newAdmin = protectedPart === 'directory'
      ? path.join(options.installRoot, 'linked-admin') : path.join(root, 'linked-admin');
    // Relocate only this fixture's linked-worktree admin directory so exactly
    // one of git-dir/common-dir crosses the protected boundary.
    for (const candidate of [oldAdmin, newAdmin]) {
      const relative = path.relative(canonical(root), path.join(canonical(path.dirname(candidate)), path.basename(candidate)));
      assert.ok(relative && relative !== '..' && !relative.startsWith('..' + path.sep)
        && !path.isAbsolute(relative), candidate);
    }
    fs.renameSync(oldAdmin, newAdmin);
    fs.writeFileSync(path.join(newAdmin, 'commondir'), common.replaceAll('\\', '/') + '\n');
    // Git marks this file hidden on Windows; r+ can update it without
    // attempting the hidden-file recreation that the default w flag rejects.
    const marker = fs.openSync(path.join(projectRoot, '.git'), 'r+');
    try {
      fs.ftruncateSync(marker);
      fs.writeFileSync(marker, 'gitdir: ' + newAdmin.replaceAll('\\', '/') + '\n');
    } finally { fs.closeSync(marker); }
    assert.equal(canonical(git(t, projectRoot, ['rev-parse', '--absolute-git-dir'])), canonical(newAdmin));
    assert.equal(canonical(git(t, projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])), canonical(common));
    assert.throws(() => resolveInstallation({ ...options, projectRoot }),
      new RegExp('Project Git ' + protectedPart + '.*installRoot.*overlap'));
  });
}

test('independent separate Git directories outside protected roots remain allowed', t => {
  if (!hasGit(t)) return;
  const { root, dir, options } = fixture(t);
  const projectRoot = dir('project');
  git(t, options.installRoot, ['init', '--separate-git-dir', path.join(root, 'installation-metadata')]);
  git(t, projectRoot, ['init', '--separate-git-dir', path.join(root, 'project-metadata')]);
  assert.equal(resolveInstallation({ ...options, projectRoot }).kind, 'project');
  assert.equal(resolveInstallation(options).kind, 'backend');
});
