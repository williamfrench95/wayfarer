'use strict';

// Installation roots and service scopes only: this module is not an OS sandbox.
// Root aliases/junctions are resolved; descendants are deliberately not scanned.
// Callers must separately authorize each file operation after resolving its path
// and address filesystem replacement races at the point of use.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const contexts = new WeakSet();
const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BUFFER = 64 * 1024;

function directory(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new TypeError(`${label} must be an explicit existing directory path`);
  }
  // Native realpath also expands Windows 8.3 aliases after link resolution.
  const real = fs.realpathSync.native(fs.realpathSync(value));
  if (!fs.statSync(real).isDirectory()) throw new TypeError(`${label} must be an existing directory`);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function disjoint(a, aLabel, b, bLabel) {
  if (contains(a, b) || contains(b, a)) throw new Error(`${aLabel} and ${bLabel} overlap`);
}

function repositoryId(value) {
  if (typeof value !== 'string' || value.length > 140 || /\s/.test(value)) {
    throw new TypeError('Invalid GitHub repository: expected owner/repository');
  }
  const parts = value.split('/');
  if (parts.length !== 2) throw new TypeError('Invalid GitHub repository: expected owner/repository');
  const [owner, repo] = parts;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner) || owner.includes('--') ||
      !/^[a-z0-9_.-]{1,100}$/i.test(repo) || repo === '.' || repo === '..') {
    throw new TypeError('Invalid GitHub repository: expected owner/repository');
  }
  return value.toLowerCase();
}

function siteId(value) {
  // Site IDs remain opaque and case sensitive; URLs, paths, wildcards and empty
  // targets are not scope IDs. No network lookup or credential access occurs.
  if (typeof value !== 'string' || !/^[a-z0-9_-]+$/i.test(value) || /\s/.test(value)) {
    throw new TypeError('Invalid Netlify site ID');
  }
  return value;
}

function allowlist(values, validate, label) {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`);
  return Object.freeze([...new Set(Array.from(values, validate))]);
}

function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env,
    // Disable user/system Git config, prompts, inherited discovery overrides,
    // injected -c configuration and optional locks for this subprocess only.
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    LANG: 'C',
  };
}

function exists(candidate) {
  try { fs.lstatSync(candidate); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function hasGitMetadata(root) {
  // Only an ancestor chain, never a descendant traversal. Used to fail closed
  // for Git roots when Git is unavailable while permitting ordinary folders.
  for (let current = root; ; current = path.dirname(current)) {
    if (exists(path.join(current, '.git')) ||
        (exists(path.join(current, 'HEAD')) && exists(path.join(current, 'objects')))) return true;
    if (path.dirname(current) === current) return false;
  }
}

function gitDirectories(root) {
  const result = spawnSync('git', [
    '-c', 'safe.directory=',
    '-c', `safe.directory=${root.replaceAll('\\', '/')}`,
    '-C', root, 'rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir',
  ], {
    env: gitEnvironment(), encoding: 'utf8', timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER, windowsHide: true, shell: false,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT' && !hasGitMetadata(root)) return null;
    throw new Error(`Cannot verify Git metadata directories for ${root}: ${result.error.code || 'subprocess error'}`);
  }
  if (result.status !== 0) {
    if (/^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(result.stderr) && !hasGitMetadata(root)) return null;
    throw new Error(`Cannot verify Git metadata directories for ${root} (exit ${result.status})`);
  }
  // Git emits one path per requested directory. Preserve path whitespace and
  // reject malformed/extra lines before canonicalizing both metadata locations.
  const paths = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (paths.length !== 2 || paths.some(value => !value || /[\r\n\0]/.test(value))) {
    throw new Error('Invalid Git metadata directories response');
  }
  return {
    gitDir: directory(path.resolve(root, paths[0]), 'Git directory'),
    commonDir: directory(path.resolve(root, paths[1]), 'Git common directory'),
  };
}

/**
 * Resolve an installation without reading runtime settings or credentials.
 * All supplied roots must exist. userHome is the native auth/catalog home and
 * may contain any other root. Omit projectRoot for a backend-only context.
 * workspace is always a path; worktree/projectRoot are null without a project.
 * protectedRoots denotes roots callers must protect, not OS-enforced policy.
 */
function resolveInstallation({ installRoot, stateRoot, userHome, projectRoot,
  githubRepositories = [], netlifySiteIds = [] } = {}) {
  const install = directory(installRoot, 'installRoot');
  const state = directory(stateRoot, 'stateRoot');
  const home = directory(userHome, 'userHome');
  const project = projectRoot === undefined ? null : directory(projectRoot, 'projectRoot');
  const repositories = allowlist(githubRepositories, repositoryId, 'githubRepositories');
  const sites = allowlist(netlifySiteIds, siteId, 'netlifySiteIds');
  disjoint(state, 'stateRoot', install, 'installRoot');
  if (project !== null) {
    disjoint(install, 'installRoot', project, 'projectRoot');
    disjoint(state, 'stateRoot', project, 'projectRoot');
  }
  const installationGit = gitDirectories(install);
  const projectGit = project === null ? null : gitDirectories(project);
  if (installationGit !== null && projectGit !== null
      && installationGit.commonDir === projectGit.commonDir) {
    throw new Error('Installation and project have a shared Git common directory');
  }
  // Metadata can live outside the selected checkout (separate Git directories
  // and linked worktrees). Check both locations, including backend-only state.
  for (const [metadata, label, forbidden] of [
    [projectGit, 'Project', [[install, 'installRoot'], [state, 'stateRoot']]],
    [installationGit, 'Installation', [[state, 'stateRoot'], ...(project === null ? [] : [[project, 'projectRoot']])]],
  ]) {
    if (metadata === null) continue;
    for (const [location, kind] of [[metadata.gitDir, 'directory'], [metadata.commonDir, 'common directory']]) {
      for (const [root, rootLabel] of forbidden) {
        disjoint(location, label + ' Git ' + kind, root, rootLabel);
      }
    }
  }
  const context = Object.freeze({
    kind: project === null ? 'backend' : 'project',
    installRoot: install, stateRoot: state, userHome: home, projectRoot: project,
    workspace: project === null ? install : project,
    worktree: project,
    protectedRoots: Object.freeze(project === null ? [state] : [install, state]),
    githubRepositories: repositories,
    netlifySiteIds: sites,
  });
  contexts.add(context);
  return context;
}

/**
 * assertServiceScope(context, {service: 'github', repository: 'owner/repo', write?: boolean})
 * assertServiceScope(context, {service: 'netlify', siteId: 'exact-id', write?: boolean})
 * Returns true or throws. Missing write defaults to true (fail closed).
 * Only an explicit write:false permits scoped service reads in backend mode.
 * Callers must truthfully classify operations; this function performs no I/O.
 * Context must be the original frozen value returned by resolveInstallation.
 */
function assertServiceScope(context, args) {
  if (!contexts.has(context)) throw new TypeError('Expected an installation context from resolveInstallation');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Expected service scope arguments');
  const { service, write = true } = args;
  if (typeof write !== 'boolean') throw new TypeError('write must be a boolean');
  if (context.kind === 'backend' && write) throw new Error('A backend-only context cannot perform service writes');
  if (service === 'github') {
    if (!context.githubRepositories.includes(repositoryId(args.repository))) throw new Error('GitHub repository is outside the allowlist');
  } else if (service === 'netlify') {
    if (!context.netlifySiteIds.includes(siteId(args.siteId))) throw new Error('Netlify site is outside the allowlist');
  } else {
    throw new TypeError('Unsupported service: expected github or netlify');
  }
  return true;
}

module.exports = { resolveInstallation, assertServiceScope };