'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fail = message => { throw Object.assign(Error(message), { status: 400, code: 'project_scope_invalid' }); };
const idOf = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
const within = (root, target) => { const rel = path.relative(root, target); return !rel || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
function canonical(value, { missing = false } = {}) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096) fail('An absolute directory is required.');
  const full = path.resolve(value);
  let cursor = full;
  while (!fs.existsSync(cursor)) {
    if (!missing || path.dirname(cursor) === cursor) fail('The directory does not exist.');
    cursor = path.dirname(cursor);
  }
  const real = fs.realpathSync.native(cursor);
  if (real.toLowerCase() !== cursor.toLowerCase()) fail('Linked or redirected workspace paths are not accepted.');
  // Existing path components must not redirect to other workspaces.
  for (let part = cursor; path.dirname(part) !== part; part = path.dirname(part)) {
    if (fs.lstatSync(part).isSymbolicLink()) fail('Linked workspace paths are not accepted.');
  }
  if (!fs.statSync(cursor).isDirectory() || full === path.parse(full).root) fail('Select a specific directory, not a drive.');
  return full;
}
function protect(target, protectedRoots) {
  for (const root of protectedRoots) if (within(root, target) || within(target, root)) fail('The scope overlaps protected files or runtime state.');
}
function git(cwd, args) {
  return execFileSync('git', ['-c', 'safe.directory=' + cwd, '-C', cwd, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}
function identity(directory) {
  const root = canonical(directory);
  const top = canonical(git(root, ['rev-parse', '--show-toplevel']));
  if (root.toLowerCase() !== top.toLowerCase()) fail('Select the repository or worktree root.');
  return { path: root, commonDir: canonical(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])),
    gitDir: canonical(git(root, ['rev-parse', '--absolute-git-dir'])) };
}
function validate(raw, { protectedRoots = [] } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Project access configuration is required.');
  if (Object.keys(raw).some(k => !['repositories', 'workspaces', 'cacheRoots', 'networkAccess', 'defaultWorkspaceId', 'revision'].includes(k))) fail('Unknown project access field.');
  if (!Array.isArray(raw.repositories) || !raw.repositories.length || raw.repositories.length > 8) fail('Select one to eight repositories.');
  if (!Array.isArray(raw.workspaces) || !raw.workspaces.length || raw.workspaces.length > 32) fail('Select one to 32 workspaces.');
  if (!Array.isArray(raw.cacheRoots) || raw.cacheRoots.length > 8 || typeof raw.networkAccess !== 'boolean') fail('Explicit cache roots and network choice are required.');
  const repositories = raw.repositories.map(r => {
    if (!idOf(r?.id)) fail('Repository id is invalid.');
    const observed = identity(r.path);
    if (r.commonDir && canonical(r.commonDir) !== observed.commonDir) fail('Repository identity changed; configure its access again.');
    const worktreeRoot = canonical(r.worktreeRoot);
    protect(worktreeRoot, protectedRoots); protect(observed.commonDir, protectedRoots);
    if (within(observed.path, worktreeRoot)) fail('New worktrees must be outside the source checkout.');
    return { id: r.id, path: observed.path, commonDir: observed.commonDir, worktreeRoot };
  });
  if (new Set(repositories.map(r => r.id)).size !== repositories.length) fail('Duplicate repository id.');
  const workspaces = raw.workspaces.map(w => {
    if (!idOf(w?.id)) fail('Workspace id is invalid.');
    const repo = repositories.find(r => r.id === w.repositoryId); if (!repo) fail('Workspace repository is not trusted.');
    const observed = identity(w.path); protect(observed.path, protectedRoots); protect(observed.gitDir, protectedRoots);
    if (observed.path === repo.path) fail('Use an isolated development worktree; the source checkout remains protected.');
    if (observed.commonDir !== repo.commonDir) fail('Workspace belongs to a different repository.');
    return { id: w.id, label: String(w.label || w.id).slice(0, 120), repositoryId: repo.id, ...observed };
  });
  if (new Set(workspaces.map(w => w.id)).size !== workspaces.length || new Set(workspaces.map(w => w.path.toLowerCase())).size !== workspaces.length) fail('Duplicate workspace.');
  if (!workspaces.some(w => w.id === raw.defaultWorkspaceId)) fail('Select a default workspace.');
  const cacheRoots = raw.cacheRoots.map(r => { const dir = canonical(r); protect(dir, protectedRoots); return dir; });
  const config = { repositories, workspaces, cacheRoots, networkAccess: raw.networkAccess, defaultWorkspaceId: raw.defaultWorkspaceId };
  config.revision = crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
  return config;
}
function resolve(config, workspaceId, mode, options) {
  const fresh = validate(config, options);
  const workspace = fresh.workspaces.find(w => w.id === (workspaceId || fresh.defaultWorkspaceId));
  if (!workspace) fail('This workspace is not approved for the project.');
  const repo = fresh.repositories.find(r => r.id === workspace.repositoryId);
  const build = mode === 'build';
  return { workspace, config: fresh, policy: { profile: 'native', trustedProject: true, workspaceId: workspace.id,
    revision: fresh.revision, readRoots: fresh.workspaces.map(w => w.path),
    writeRoots: build ? (options?.workerOnly ? [workspace.path] : fresh.workspaces.map(w => w.path)) : [], cacheRoots: build ? fresh.cacheRoots : [],
    gitRoots: build ? [...new Set(options?.workerOnly ? [workspace.gitDir, repo.commonDir]
      : fresh.workspaces.flatMap(w => [w.gitDir, w.commonDir]))] : [],
    networkAccess: fresh.networkAccess, protectedRoots: options?.protectedRoots || [] } };
}
function provision(config, request, options) {
  const fresh = validate(config, options);
  if (!request || Object.keys(request).some(k => !['repositoryId', 'slug', 'baseRef'].includes(k))
      || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(request.slug || '')) fail('Use a short lowercase workspace slug.');
  const repo = fresh.repositories.find(r => r.id === request.repositoryId); if (!repo) fail('Repository is not trusted.');
  const base = request.baseRef || 'origin/main';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,180}$/.test(base) || base.includes('..')) fail('Invalid base ref.');
  const target = path.join(repo.worktreeRoot, request.slug);
  canonical(target, { missing: true }); protect(target, options?.protectedRoots || []);
  if (fs.existsSync(target)) fail('Target already exists; no existing checkout was changed.');
  const commit = git(repo.path, ['rev-parse', '--verify', base + '^{commit}']);
  git(repo.path, ['worktree', 'add', '-b', 'codex/' + request.slug, target, commit]);
  // If saving later fails, the new worktree is intentionally retained for recovery.
  return validate({ ...fresh, workspaces: [...fresh.workspaces, { id: request.slug, label: request.slug,
    repositoryId: repo.id, path: target }] }, options);
}
function fromPaths(input, options) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['workspacePaths', 'worktreeRoot', 'cacheRoots', 'networkAccess'].includes(k))) fail('Unknown project access field.');
  if (!Array.isArray(input.workspacePaths) || !input.workspacePaths.length || input.workspacePaths.length > 32) fail('Enter at least one development worktree.');
  const repositories = [], workspaces = [];
  for (const directory of input.workspacePaths) {
    const found = identity(directory);
    let repo = repositories.find(r => r.commonDir === found.commonDir);
    if (!repo) {
      const first = git(found.path, ['worktree', 'list', '--porcelain']).split('\n').find(line => line.startsWith('worktree '));
      if (!first) fail('Repository checkout not found.');
      repo = { id: 'repo-' + crypto.createHash('sha256').update(found.commonDir).digest('hex').slice(0, 12),
        path: first.slice(9), commonDir: found.commonDir, worktreeRoot: input.worktreeRoot };
      repositories.push(repo);
    }
    workspaces.push({ id: 'ws-' + crypto.createHash('sha256').update(found.path).digest('hex').slice(0, 12),
      path: found.path, repositoryId: repo.id, label: path.basename(found.path) });
  }
  return validate({ repositories, workspaces, cacheRoots: input.cacheRoots || [],
    networkAccess: input.networkAccess === true, defaultWorkspaceId: workspaces[0].id }, options);
}
// Redirect package managers into a configured cache instead of expanding access to
// the user's whole home directory. No folders or global settings are changed here.
function dependencyEnvironment(policy, inherited = {}) {
  if (!policy?.trustedProject || !policy.writeRoots?.length || !policy.cacheRoots?.length) return inherited;
  const cache = policy.cacheRoots[0];
  const overrides = { npm_config_cache: path.join(cache, 'npm'),
    npm_config_store_dir: path.join(cache, 'pnpm-store'), PIP_CACHE_DIR: path.join(cache, 'pip'),
    UV_CACHE_DIR: path.join(cache, 'uv'), XDG_CACHE_HOME: cache, TEMP: cache, TMP: cache };
  const env = { ...inherited }, names = new Set(Object.keys(overrides).map(k => k.toLowerCase()));
  for (const name of Object.keys(env)) if (names.has(name.toLowerCase())) delete env[name];
  return Object.assign(env, overrides);
}
module.exports = { validate, resolve, provision, fromPaths, canonical, identity, within, dependencyEnvironment };
