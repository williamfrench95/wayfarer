'use strict';

/*
 * cockpit-git-context.cjs - process-only Git trust for read-only cockpit children.
 *
 * Problem
 * -------
 * The cockpit spawns Codex/Claude children that run git against the worktree
 * the user selected. On Windows those children run under a sandbox account
 * (for example `<HOST>/CodexSandboxOffline`) while the repositories are owned
 * by the interactive user (`<HOST>/<user>`). Git refuses every command with:
 *
 *   fatal: detected dubious ownership in repository at 'C:/dev/...'
 *
 * The common workarounds are unacceptable: `git config --global --add
 * safe.directory '*'` expands trust to every repository on the machine and is
 * persistent; taking ownership or editing ACLs changes the user's filesystem;
 * writing the shared `.git/config` mutates repository state. None of them
 * belong to a read-only cockpit.
 *
 * What this module does
 * ---------------------
 * `buildGitChildEnv({ worktree })` returns a process-only environment object
 * the caller passes to `spawn`/`execFile` for a git child:
 *
 *   - `GIT_TERMINAL_PROMPT=0` and `GIT_OPTIONAL_LOCKS=0`, so no credential
 *     prompt and no optional index/lock write can happen.
 *   - `core.fsmonitor=false` inside the same `GIT_CONFIG_*` block, so the
 *     child's own git reads never start or consult an fsmonitor daemon either,
 *     not just the discovery commands this module runs itself.
 *   - One exact-path `safe.directory` entry per trusted worktree, delivered
 *     through `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`.
 *     Nothing is written to any config file; the values exist only in the
 *     returned object and die with the child. The mechanism is the command
 *     scope git already honours for `-c safe.directory=...`; it was verified on
 *     this machine against a real cross-account "dubious ownership" failure.
 *   - The user-selected worktree (canonicalised) plus every registration from
 *     `git worktree list` that independently proves, by its own
 *     `rev-parse --git-common-dir`, that it shares the selected worktree's
 *     canonical common Git directory. Missing paths, symlink escapes that do
 *     not resolve, and registrations pointing at another repository are
 *     dropped. Linked-worktree `.git` indirection is handled by asking git for
 *     the common directory; no `.git` file is parsed by hand.
 *   - Never a wildcard and never a prefix: no `*`, no `/*` suffix, no parent
 *     directory, no unrelated repository, no bare `.git` path.
 *
 * Inherited overrides are not trusted blindly. `GIT_DIR`, `GIT_WORK_TREE`,
 * `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`,
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE` (repository redirection)
 * and `GIT_CONFIG`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`,
 * `GIT_CONFIG_VALUE_n`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_SYSTEM`,
 * `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM` (config-file redirection) are
 * removed so `-C <verified path>` is the only thing that selects a repository
 * and the account's normal config files are read. Healthy inherited
 * `GIT_CONFIG_*` entries survive, but entries that are malformed (bad index
 * block, missing value, control characters, keys that are not `section.name`)
 * or that expand trust / load code (`safe.*`, `include.*`, `includeif.*`,
 * `core.sshCommand`, `core.gitProxy`, `core.fsmonitor`, `core.hooksPath`,
 * `core.pager`, `core.editor`, `core.askpass`, `credential.*`,
 * `sequence.editor`, `diff.*.textconv`, `diff.*.command`, `gpg.*`) are dropped.
 * Rationale: those values arrive through an environment this module cannot
 * verify, and each one can either authorize another repository or name a
 * program git will execute.
 *
 * Usage - the caller owns the spawn; this module never spawns a child:
 *
 *   const { buildGitChildEnv, gitSafeDirectoryGuidance } = require('./cockpit-git-context.cjs');
 *   const context = await buildGitChildEnv({ worktree: selectedWorktree });
 *   spawn('codex', args, { cwd: context.worktree, env: context.env });
 *   // The string form is the prompt guidance a model can be given:
 *   const guidance = gitSafeDirectoryGuidance(context);
 *
 * The environment must be passed to the child *whole*: `env: context.env`.
 * Merging only part of it, or re-adding an inherited `safe.directory=*`, loses
 * the property that trust is exact, process-scoped and revocable.
 *
 * Limits: the whole pass is bounded by `totalBudgetMs` (default 5000 ms,
 * clamped to [1000, 30000]) and every single git call by `timeoutMs` and
 * `maxBuffer`; the number of registration probes is bounded by `maxWorktrees`
 * (default 32). When the budget or the probe cap is reached the result reports
 * `truncated: true` and keeps the paths already verified. A discovery run that
 * exhausts the budget still returns exact trust for the selected worktree, with
 * `commonDir: null` and `discoveryError` set, instead of hanging the turn.
 * Reported relative paths are resolved against the directory the git command
 * ran in (`-C <directory>`), never against this process's cwd. Errors are
 * bounded and contain no repository content.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({ timeoutMs: 4000, maxBuffer: 262144, maxWorktrees: 32, totalBudgetMs: 5000 });
const LIMITS = Object.freeze({
  timeoutMs: [250, 30000],
  maxBuffer: [4096, 4194304],
  maxWorktrees: [1, 64],
  totalBudgetMs: [1000, 30000],
});

// More inherited entries than this is not a normal environment override; the
// whole block is dropped rather than replayed into the child.
const MAX_INHERITED_ENTRIES = 64;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CONFIG_KEY_SHAPE = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*)+$/;
const KEY_INDEX = /^GIT_CONFIG_KEY_(\d+)$/;
const VALUE_INDEX = /^GIT_CONFIG_VALUE_(\d+)$/;
// An inherited value would let the environment, not `-C <verified path>`,
// decide which repository git opens.
const REPO_REDIRECT = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/i;
// An inherited value can point git at a config file we have not validated.
const CONFIG_REDIRECT = /^GIT_CONFIG(_COUNT|_PARAMETERS|_SYSTEM|_GLOBAL|_NOSYSTEM|_KEY_\d+|_VALUE_\d+)?$/i;
// Env-injected overrides in these namespaces can authorize another repository
// or name a program git will execute; none of them is needed by a read-only
// cockpit and none is emitted by this module.
const TRUST_EXPANDING = Object.freeze([
  /^safe\./i,
  /^include\./i,
  /^includeif\./i,
  /^core\.(sshcommand|gitproxy|fsmonitor|hookspath|pager|editor|askpass)$/i,
  /^credential(\.|$)/i,
  /^sequence\.editor$/i,
  /^diff\..*\.(textconv|command)$/i,
  /^gpg\./i,
]);

const realpath = fs.realpathSync.native || fs.realpathSync;

function bound(name, value, fallback) {
  const [min, max] = LIMITS[name];
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

// The total discovery budget has to survive a runner that never settles (a
// wedged git, an injected runner that hangs), so each call races the remaining
// budget instead of trusting the per-call timeout alone.
function withBudget(promise, remainingMs) {
  const exhausted = () => Object.assign(new Error('discovery budget exhausted'), { code: 'GIT_DISCOVERY_BUDGET' });
  if (!(remainingMs > 0)) return Promise.reject(exhausted());
  let timer;
  const expired = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(exhausted()), remainingMs);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function boundedText(value, max = 300) {
  const text = typeof value === 'string' ? value : String(value == null ? '' : value);
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function toGitPath(value) {
  return String(value).replace(/\\/g, '/');
}

function samePath(left, right) {
  return toGitPath(left).toLowerCase() === toGitPath(right).toLowerCase();
}

// `rev-parse --show-toplevel` prints an absolute path, but `--git-common-dir`
// prints `.git` for the main worktree. A relative value is relative to the
// directory the git invocation ran in (`-C <directory>`), never to this
// process's cwd, so it is resolved against that invocation directory.
function resolveReported(directory, value) {
  return path.isAbsolute(value) ? value : path.resolve(directory, value);
}

// Windows process environments are case-insensitive, so read the name the way
// git will find it without assuming how it was spelled.
function envValue(source, name) {
  if (typeof source[name] === 'string' || typeof source[name] === 'number') return source[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(source)) if (key.toUpperCase() === upper) return source[key];
  return undefined;
}

function canonicalDirectory(value, label) {
  let resolved;
  try {
    resolved = realpath(value);
  } catch (error) {
    throw new Error(`${label} ${toGitPath(value)} is not a readable directory`);
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`${label} ${toGitPath(value)} is not a readable directory`);
  }
  if (!stat.isDirectory()) throw new Error(`${label} ${toGitPath(value)} is not a directory`);
  return resolved;
}

/*
 * Rebuild the inherited `GIT_CONFIG_*` override block into a validated entry
 * list. Harmless entries (for example `user.name`, `core.autocrlf`) survive in
 * order; trust-expanding and malformed entries are dropped; an absent, empty,
 * non-integer, negative or oversized count drops the whole block. Git only
 * reads indices `0..GIT_CONFIG_COUNT-1`, so stray indices beyond the count are
 * removed by the env builder rather than interpreted here.
 */
function filterInheritedGitConfig(baseEnv) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const count = Number(envValue(source, 'GIT_CONFIG_COUNT'));
  if (!Number.isInteger(count) || count <= 0 || count > MAX_INHERITED_ENTRIES) return [];
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const key = envValue(source, `GIT_CONFIG_KEY_${index}`);
    const value = envValue(source, `GIT_CONFIG_VALUE_${index}`);
    if (typeof key !== 'string' || !CONFIG_KEY_SHAPE.test(key) || CONTROL.test(key)) continue;
    if (typeof value !== 'string' || value.includes('\u0000') || /[\r\n]/.test(value)) continue;
    if (TRUST_EXPANDING.some(pattern => pattern.test(key))) continue;
    entries.push({ key, value });
  }
  return entries;
}

function hardenedEnv(baseEnv) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  for (const key of Object.keys(source)) {
    if (REPO_REDIRECT.test(key) || CONFIG_REDIRECT.test(key)) continue;
    env[key] = source[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function withConfigEntries(env, entries) {
  for (const key of Object.keys(env)) {
    if (KEY_INDEX.test(key) || VALUE_INDEX.test(key) || /^GIT_CONFIG_COUNT$/i.test(key)) delete env[key];
  }
  entries.forEach((entry, index) => {
    env[`GIT_CONFIG_KEY_${index}`] = entry.key;
    env[`GIT_CONFIG_VALUE_${index}`] = entry.value;
  });
  if (entries.length) env.GIT_CONFIG_COUNT = String(entries.length);
  return env;
}

/*
 * The one git argument vector this module produces: no pager, no optional
 * lock, no fsmonitor lookup, an optional exact-path trust entry, and `-C` on
 * the verified directory so nothing else can select a repository. The caller's
 * subcommand is appended by the call site.
 */
function gitArgv(directory, safeDirectory) {
  const args = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false'];
  if (typeof safeDirectory === 'string' && safeDirectory) args.push('-c', 'safe.directory=' + toGitPath(safeDirectory));
  args.push('-C', directory);
  return args;
}

function defaultRunGit(args, options) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: options.maxBuffer,
      windowsHide: true,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = boundedText((typeof stderr === 'string' && stderr.trim()) || (error && error.message) || 'git failed');
        reject(new Error(detail));
        return;
      }
      resolve(typeof stdout === 'string' ? stdout : String(stdout == null ? '' : stdout));
    });
  });
}

// `git worktree list --porcelain` prints one `worktree <path>` line per
// registration; with `-z` each record is NUL-terminated instead. Both shapes
// are accepted, and only the path is kept. Nothing else in the record is read.
function parseWorktreeList(stdout) {
  if (typeof stdout !== 'string' || stdout === '') return [];
  const records = stdout.includes('\u0000') ? stdout.split('\u0000') : stdout.split(/\r?\n/);
  const paths = [];
  for (const record of records) {
    const line = record.replace(/\r$/, '');
    if (line.startsWith('worktree ')) paths.push(line.slice('worktree '.length));
  }
  return paths;
}

function parseRevParse(stdout) {
  const lines = String(stdout == null ? '' : stdout).split(/\r?\n/).map(line => line.trim()).filter(line => line !== '');
  if (lines.length < 3) return null;
  return { inside: lines[0], toplevel: lines[1], commonDir: lines[2] };
}

async function buildGitChildEnv(options = {}) {
  const baseEnv = options.baseEnv && typeof options.baseEnv === 'object' ? options.baseEnv : process.env;
  const runGit = typeof options.runGit === 'function' ? options.runGit : defaultRunGit;
  const timeoutMs = bound('timeoutMs', options.timeoutMs, DEFAULTS.timeoutMs);
  const maxBuffer = bound('maxBuffer', options.maxBuffer, DEFAULTS.maxBuffer);
  const maxWorktrees = bound('maxWorktrees', options.maxWorktrees, DEFAULTS.maxWorktrees);
  const totalBudgetMs = bound('totalBudgetMs', options.totalBudgetMs, DEFAULTS.totalBudgetMs);

  const input = typeof options.worktree === 'string' ? options.worktree.trim() : '';
  if (!input || CONTROL.test(input) || !path.isAbsolute(input)) {
    throw new Error('buildGitChildEnv requires an absolute worktree path');
  }
  const selected = canonicalDirectory(input, 'worktree');
  const probeEnv = hardenedEnv(baseEnv);
  const deadline = Date.now() + totalBudgetMs;
  const remaining = () => deadline - Date.now();
  const invoke = (directory, safeDirectory, subcommand) => withBudget(
    runGit(gitArgv(directory, safeDirectory).concat(subcommand), {
      cwd: directory,
      env: probeEnv,
      timeoutMs: Math.min(timeoutMs, Math.max(1, remaining())),
      maxBuffer,
      windowsHide: true,
    }),
    remaining(),
  );
  const inherited = filterInheritedGitConfig(baseEnv);
  // Every return path shares this shape: exact trust for the paths verified so
  // far, `core.fsmonitor=false` so the child's own git reads never start an
  // fsmonitor daemon, and no config file or persistent trust written anywhere.
  const finish = (worktreePath, common, trusted, truncated, discoveryError) => {
    const entries = inherited
      .concat([{ key: 'core.fsmonitor', value: 'false' }])
      .concat(trusted.map(directory => ({ key: 'safe.directory', value: toGitPath(directory) })));
    return Object.freeze({
      worktree: worktreePath,
      commonDir: common,
      safeDirectories: Object.freeze(trusted.slice()),
      env: withConfigEntries(hardenedEnv(baseEnv), entries),
      inheritedConfigEntries: Object.freeze(inherited.map(entry => Object.freeze({ ...entry }))),
      truncated,
      discoveryError: discoveryError || null,
      timeoutMs,
      maxBuffer,
      maxWorktrees,
      totalBudgetMs,
    });
  };

  // The selected user-chosen worktree is approved for this one command; that is
  // what lets the discovery run happen even when the checkout is not trusted
  // by any config file yet. `--git-common-dir` respects linked-worktree `.git`
  // indirection by asking git rather than reading the `.git` file ourselves.
  let discovery;
  try {
    discovery = await invoke(selected, selected, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir']);
  } catch (error) {
    const detail = boundedText(error && error.message);
    // A fast failure is a real error (not a repository, unreadable path). A
    // failure once the budget is gone still leaves the approved selected
    // worktree, so return exact trust for it instead of lagging the turn.
    if (error?.code !== 'GIT_DISCOVERY_BUDGET' && remaining() > 0) throw new Error(`git rev-parse failed for ${toGitPath(selected)}: ${detail}`);
    return finish(selected, null, [selected], true, detail);
  }
  const report = parseRevParse(discovery);
  if (!report || report.inside !== 'true') throw new Error(`${toGitPath(selected)} is not inside a git working tree`);
  const worktree = canonicalDirectory(resolveReported(selected, report.toplevel), 'worktree top level');
  const commonDir = canonicalDirectory(resolveReported(selected, report.commonDir), 'git common directory');

  let listing;
  try {
    listing = await invoke(worktree, worktree, ['worktree', 'list', '--porcelain']);
  } catch (error) {
    const detail = boundedText(error && error.message);
    if (error?.code !== 'GIT_DISCOVERY_BUDGET' && remaining() > 0) throw new Error(`git worktree list failed for ${toGitPath(worktree)}: ${detail}`);
    return finish(worktree, commonDir, [worktree], true, detail);
  }
  const registered = parseWorktreeList(listing);

  const trusted = [worktree];
  const seen = new Set([toGitPath(worktree).toLowerCase()]);
  let probes = 0;
  let truncated = registered.length > maxWorktrees;
  for (const entry of registered) {
    if (probes >= maxWorktrees) {
      truncated = true;
      break;
    }
    if (remaining() <= 0) {
      truncated = true;
      break;
    }
    if (typeof entry !== 'string' || entry === '') continue;
    let candidate;
    try {
      // A registration path is printed absolute, but resolving it against the
      // listing's worktree keeps a relative value honest instead of resolving
      // it against this process's cwd.
      candidate = canonicalDirectory(resolveReported(worktree, entry), 'registered worktree');
    } catch {
      continue; // vanished, unreadable or not a directory: never trusted
    }
    const normalised = toGitPath(candidate).toLowerCase();
    if (seen.has(normalised)) continue;
    probes += 1;
    // The candidate is only a *candidate* until its own git reports the same
    // canonical common directory. The trust entry for this one probe is
    // command-scoped and is never persisted anywhere.
    let probe;
    try {
      probe = await invoke(candidate, candidate, ['rev-parse', '--git-common-dir']);
    } catch {
      if (remaining() <= 0) truncated = true;
      continue;
    }
    const line = String(probe == null ? '' : probe).split(/\r?\n/).map(value => value.trim()).filter(value => value !== '')[0];
    if (!line) continue;
    let candidateCommon;
    try {
      candidateCommon = canonicalDirectory(resolveReported(candidate, line), 'registered common directory');
    } catch {
      continue;
    }
    if (!samePath(candidateCommon, commonDir)) continue;
    seen.add(normalised);
    trusted.push(candidate);
  }

  return finish(worktree, commonDir, trusted, truncated, null);
}

/*
 * Prompt guidance for a model driving the cockpit. It names the exact trusted
 * paths and allows only a command-scoped `-c safe.directory=<exact path>` for a
 * registered worktree that still needs trust; wildcards, persistent config and
 * owner/ACL changes stay forbidden.
 */
function gitSafeDirectoryGuidance(context, options = {}) {
  const paths = Array.isArray(context) ? context : context && Array.isArray(context.safeDirectories) ? context.safeDirectories : null;
  if (!paths || paths.length === 0) {
    throw new TypeError('gitSafeDirectoryGuidance needs the result of buildGitChildEnv (or a non-empty array of trusted paths)');
  }
  const maxPaths = Number.isInteger(options.maxPaths) && options.maxPaths > 0 ? options.maxPaths : 32;
  return [
    'Git trust for this workspace is process-scoped, never persistent:',
    '- Git may report "detected dubious ownership in repository" because cockpit child processes run as a',
    '  different Windows account than the account that owns the checkout.',
    '- Spawn git with the exact environment returned by buildGitChildEnv(): GIT_TERMINAL_PROMPT=0,',
    '  GIT_OPTIONAL_LOCKS=0, and one exact-path safe.directory entry per trusted worktree delivered',
    '  through GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n.',
    '- If one command still needs trust for a discovered registered worktree, pass it command-scoped only,',
    '  for example: git -c safe.directory=<exact path> -C <exact path> status --porcelain.',
    '- Never use safe.directory=*, never add a parent-directory or prefix wildcard, never run',
    '  git config --global / --system / --local, and never change file owners or ACLs.',
    '- These cockpit tasks are read-only: do not write repository content, the index, refs or git config.',
    'Trusted worktree paths (exact):',
    ...paths.slice(0, maxPaths).map(directory => '  ' + toGitPath(directory)),
  ].join('\n');
}

module.exports = {
  buildGitChildEnv,
  gitSafeDirectoryGuidance,
  parseWorktreeList,
  filterInheritedGitConfig,
  DEFAULTS,
  LIMITS,
};
