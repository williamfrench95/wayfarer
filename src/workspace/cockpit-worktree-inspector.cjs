'use strict';

/*
 * cockpit-worktree-inspector.cjs - read-only, deterministic Git/worktree
 * inspection for the cockpit parent and the Claude reviewer helpers.
 *
 * Problem
 * -------
 * A parent turn or a reviewer often needs to audit a *sibling* worktree (the
 * other worker's checkout) without being handed a shell. Giving a model a shell
 * to run `git status` is not acceptable: it can fetch, checkout, commit, rewrite
 * config, follow a junction out of the repository, or simply hang the turn. This
 * module is the whole surface: three fixed read-only operations over the
 * worktrees git already registers for the selected repository, with a closed,
 * validated argument shape.
 *
 * Contract
 * --------
 *   worktreeSchema                       JSON schema for the single tool
 *   validateWorktreeArgs(raw)            {ok:true,value} | {ok:false,error:{code,message}}
 *   runWorktreeInspection({...})         {status:'completed'|'error'|'timeout'|'cancelled', text, kind}
 *   resolveInspectedWorktree({...})      Promise<{ok:true,worktree}|{ok:false,error}>
 *
 * `arguments` carries exactly `{operation?, worktree?, baseline?}`:
 *   - operation: 'inventory' (default), 'status' or 'compare'.
 *   - worktree: optional exact registered worktree path; defaults to the trusted
 *     selected worktree.
 *   - baseline: compare only; a local ref, default 'origin/main'.
 *
 * Every git call is a fixed argv with `shell:false` and `windowsHide:true`, one
 * exact `-c safe.directory=<canonical worktree>` and `-c core.fsmonitor=false`,
 * hardened against inherited `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/config
 * injection. There is no fetch, pull, checkout, stage, commit, reset or config
 * write, no hook execution and no network. Only the subcommand allowlist in this
 * file can ever reach an argument vector.
 *
 * Membership
 * ----------
 * A sibling is only read after a fresh `git worktree list --porcelain -z` from
 * the selected repository proves it is registered, the requested path is
 * canonicalised and its real path is a member of the canonicalised registration
 * set, and the tree's own `rev-parse --git-common-dir` matches the selected
 * repository's common directory. An arbitrary path, an unregistered path, a
 * path that resolves through a junction to another repository, and an external
 * repository are all refused. A registered-but-missing or inaccessible tree is
 * an explicit error that is counted; it is never silently discarded, and the
 * inventory marks itself incomplete because of it.
 *
 * Read-only
 * ---------
 * Nothing here reads `.git` files, credential files or any file content. It
 * reads only git's own metadata output. Ignored entries are reported as
 * metadata - an ignored directory is a single entry whose contents are NOT
 * inspected - so an inventory that looks empty is never a safe-retirement
 * certificate. `main` and `origin/main` are reported as LOCAL refs with no
 * remote-verification claim.
 *
 * Bounds
 * ------
 * Each git command is bounded by `perCommandMs` (default 10 s), the whole run by
 * `aggregateMs` (default 45 s), stdout by `maxStdoutBytes` (256 KiB) and the
 * returned text by `maxResultBytes` (32 KiB). The caller's AbortSignal stops the
 * run and kills only the process this module owns.
 *
 * Everything external is injectable (`spawn`, `runGit`, `baseEnv`, `signal`,
 * `now`) so the unit tests never mutate a real repository: the parsing, trust,
 * membership, bound and abort behaviour is driven through the seam, and one
 * small disposable temp repository exercises the real process path read-only.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn: nodeSpawn } = require('node:child_process');
// Reused, not re-implemented: the inherited `GIT_CONFIG_*` validator drops
// trust-expanding and malformed overrides exactly as the rest of the cockpit
// does. This module still builds its own exact-path trust argv below.
const { filterInheritedGitConfig } = require('./cockpit-git-context.cjs');
const { isObject } = require('../shared/validate.cjs');

const TOOL_NAME = 'worktree_inspect';
const OPERATIONS = Object.freeze(['inventory', 'status', 'compare']);
const DEFAULT_REMOTE_BASELINE = 'origin/main';
const TOOL_FIELDS = Object.freeze(['operation', 'worktree', 'baseline']);

const DEFAULTS = Object.freeze({
  perCommandMs: 10000,
  aggregateMs: 45000,
  maxStdoutBytes: 262144,
  maxResultBytes: 32768,
  maxRefLength: 200,
  maxWorktreeLength: 4096,
  maxTrees: 32,
  maxStatusTrees: 16,
  maxNames: 100,
  maxInventoryNames: 10,
  maxDiffNames: 200,
});

const LIMITS = Object.freeze({
  perCommandMs: [250, 10000],
  aggregateMs: [1000, 45000],
  maxTrees: [1, 64],
});

const CONTROL = /[\u0000-\u001f\u007f]/;
const WHITESPACE = /\s/;
const HEX = /^[0-9a-f]{7,64}$/i;

// Inherited overrides that could select a different repository.
const REPO_REDIRECT = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/i;
// Inherited overrides that could point git at an unvalidated config file.
const CONFIG_REDIRECT = /^GIT_CONFIG(_COUNT|_PARAMETERS|_SYSTEM|_GLOBAL|_NOSYSTEM|_KEY_\d+|_VALUE_\d+)?$/i;
// Inherited overrides that name a program git could execute.
const EXEC_INJECTION = /^(GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|GIT_EXTERNAL_DIFF|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PAGER|GIT_PREFIX)$/i;

const STATUS_ARGV = Object.freeze([
  'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching',
]);

const realpathNative = fs.realpathSync.native || fs.realpathSync;

class InspectError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InspectError';
    this.code = code;
  }
}

/* --------------------------------------------------------------- helpers -- */

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function bounded(value, max = 300) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

function toGitPath(value) {
  return String(value).replace(/\\/g, '/');
}

function foldPath(value) {
  return toGitPath(path.resolve(String(value))).replace(/\/+$/, '').toLowerCase();
}

function samePath(left, right) {
  return foldPath(left) === foldPath(right);
}

// `rev-parse` prints an absolute path for `--show-toplevel` but `.git` for the
// main worktree's `--git-common-dir`; a relative value is relative to the
// directory the git invocation ran in, never to this process's cwd.
function resolveReported(directory, value) {
  const text = String(value == null ? '' : value).trim();
  return path.isAbsolute(text) ? text : path.resolve(directory, text);
}

function firstLine(value) {
  const lines = String(value == null ? '' : value).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}

function canonicalDirOrNull(value) {
  try {
    const resolved = realpathNative(value);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return null;
    return resolved;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ validation -- */

function validateRef(raw) {
  if (typeof raw !== 'string') return fail('invalid_ref', 'baseline must be a string');
  if (raw.length === 0) return fail('invalid_ref', 'baseline must not be empty');
  if (raw.length > DEFAULTS.maxRefLength) return fail('ref_too_long', 'baseline exceeds ' + DEFAULTS.maxRefLength + ' characters');
  if (raw.startsWith('-')) return fail('invalid_ref', 'baseline must not begin with "-"');
  if (CONTROL.test(raw) || WHITESPACE.test(raw)) return fail('invalid_ref', 'baseline must not contain whitespace or control characters');
  return { ok: true, value: raw };
}

/*
 * Pure, closed validation. Unknown keys, unknown operations, a wrong-operation
 * baseline, a relative or malformed worktree and an injection-shaped ref all
 * refuse here, before any process is spawned.
 */
function validateWorktreeArgs(raw) {
  if (!isObject(raw)) return fail('invalid_arguments', 'arguments must be an object');
  for (const key of Object.keys(raw)) {
    if (TOOL_FIELDS.indexOf(key) < 0) return fail('unknown_field', 'unknown argument: ' + key);
  }

  let operation = raw.operation;
  if (operation === undefined || operation === null) operation = 'inventory';
  if (typeof operation !== 'string' || OPERATIONS.indexOf(operation) < 0) {
    return fail('invalid_operation', 'operation must be one of: ' + OPERATIONS.join(', '));
  }

  let worktree = null;
  if (raw.worktree !== undefined && raw.worktree !== null) {
    if (typeof raw.worktree !== 'string') return fail('invalid_worktree', 'worktree must be a string');
    const text = raw.worktree;
    if (text.length === 0) return fail('invalid_worktree', 'worktree must not be empty');
    if (text.length > DEFAULTS.maxWorktreeLength) return fail('worktree_too_long', 'worktree exceeds ' + DEFAULTS.maxWorktreeLength + ' characters');
    if (CONTROL.test(text)) return fail('invalid_worktree', 'worktree must not contain control characters');
    if (text !== text.trim()) return fail('invalid_worktree', 'worktree must not begin or end with whitespace');
    if (!path.isAbsolute(text)) return fail('invalid_worktree', 'worktree must be an absolute path');
    worktree = text;
  }

  let baseline = null;
  if (raw.baseline !== undefined && raw.baseline !== null) {
    if (operation !== 'compare') return fail('baseline_not_allowed', 'baseline is only valid for the compare operation');
    const ref = validateRef(raw.baseline);
    if (!ref.ok) return ref;
    baseline = ref.value;
  } else if (operation === 'compare') {
    baseline = DEFAULT_REMOTE_BASELINE;
  }

  return { ok: true, value: Object.freeze({ operation, worktree, baseline }) };
}

/* The model-facing schema. Exactly three optional keys: no command, no argv, no
 * executable and no path outside the registered worktree set. */
const worktreeSchema = Object.freeze({
  title: TOOL_NAME,
  description: [
    'Read-only inspection of the Git worktrees registered for the selected repository.',
    'inventory lists every registered worktree with branch, HEAD, locked/prunable flags and (bounded) status counts.',
    'status reports one registered worktree; compare reports local HEAD against a local baseline ref.',
    'No fetch, checkout, commit, stage, reset or config write is performed. Ignored entries are metadata only.',
  ].join(' '),
  type: 'object',
  additionalProperties: false,
  required: Object.freeze([]),
  properties: Object.freeze({
    operation: Object.freeze({
      type: 'string',
      enum: OPERATIONS,
      default: 'inventory',
      description: 'inspection operation; defaults to inventory',
    }),
    worktree: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: DEFAULTS.maxWorktreeLength,
      description: 'exact registered worktree path; defaults to the trusted selected worktree',
    }),
    baseline: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: DEFAULTS.maxRefLength,
      description: 'compare only; local baseline ref, default origin/main',
    }),
  }),
});

/* --------------------------------------------------------- process trust -- */

// Drop every inherited name that could select a repository, point git at an
// unvalidated config file, or name a program git could execute. Auth and path
// variables survive, but are never logged.
function hardenEnv(baseEnv) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  for (const key of Object.keys(source)) {
    if (REPO_REDIRECT.test(key) || CONFIG_REDIRECT.test(key) || EXEC_INJECTION.test(key)) continue;
    env[key] = source[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  return env;
}

// The exact process-scoped trust for one command: the validated inherited
// entries, `core.fsmonitor=false`, and one exact-path `safe.directory`. Never a
// wildcard and never a config-file write.
function buildEnv(baseEnv, inherited, cwd) {
  const env = hardenEnv(baseEnv);
  for (const key of Object.keys(env)) {
    if (CONFIG_REDIRECT.test(key)) delete env[key];
  }
  const entries = inherited.concat([
    { key: 'core.fsmonitor', value: 'false' },
    { key: 'safe.directory', value: toGitPath(cwd) },
  ]);
  entries.forEach((entry, index) => {
    env[`GIT_CONFIG_KEY_${index}`] = entry.key;
    env[`GIT_CONFIG_VALUE_${index}`] = entry.value;
  });
  env.GIT_CONFIG_COUNT = String(entries.length);
  return env;
}

// The one git prefix this module produces. The caller's fixed subcommand is the
// only thing appended after `-C <directory>`.
function buildGitArgv(directory, safeDirectory, subcommand) {
  const args = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false'];
  if (typeof safeDirectory === 'string' && safeDirectory) args.push('-c', 'safe.directory=' + toGitPath(safeDirectory));
  args.push('-C', directory);
  return args.concat(subcommand);
}

/*
 * The default runner: spawn `git` with the fixed argv, `shell:false` and
 * `windowsHide:true`, collect bounded stdout, and resolve one normalised shape.
 * It never rejects; a spawn failure or a non-zero exit is reported as data.
 */
function defaultRunGit(spawnFn, gitArgs, options) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnFn('git', gitArgs, {
        // The bound metadata rides along so a caller that records the seam sees
        // the same shape the mocked runner does; spawn ignores unknown keys.
        ...options,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ stdout: '', stderr: '', code: null, spawnError: bounded(error && error.message) });
      return;
    }

    let settled = false;
    let stdoutBytes = 0;
    const chunks = [];
    let stderr = '';
    const state = { timedOut: false, aborted: false, outputLimit: false, spawnError: null };
    const platform = options && typeof options.platform === 'string' ? options.platform : process.platform;
    const killSpawn = options && typeof options.spawnKill === 'function' ? options.spawnKill : nodeSpawn;

    // Destroy the pipes this process owns so a timed-out git cannot keep the
    // event loop (and therefore the caller) alive through its stdio.
    const destroyStdio = () => {
      for (const stream of [child.stdout, child.stderr]) {
        if (stream && typeof stream.destroy === 'function') {
          try { stream.destroy(); } catch { /* best effort */ }
        }
      }
    };
    // Tear down only the process tree this module owns: an explicit PID (never a
    // name) with a bounded, unrefed `taskkill /T /F` on Windows. The direct
    // signal is a fallback that runs only after the helper finishes, errors or
    // hits its short bound, so the parent is never killed before taskkill has
    // had a chance to walk the owned tree.
    const killHelperMs = clampInt(options.killHelperMs, 2000, 1, 60000);
    const killChildDirect = () => {
      try {
        if (child && child.killed !== true && typeof child.kill === 'function') child.kill('SIGKILL');
      } catch { /* best effort */ }
    };
    const killTree = () => {
      if (platform !== 'win32' || !child || typeof child.pid !== 'number' || child.pid <= 0) {
        killChildDirect();
        return;
      }
      let helper = null;
      let guard = null;
      let helperSettled = false;
      const onHelperSettled = () => {
        if (helperSettled) return;
        helperSettled = true;
        if (guard) clearTimeout(guard);
        killChildDirect();
      };
      try {
        helper = killSpawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          shell: false, windowsHide: true, stdio: 'ignore',
        });
      } catch {
        helper = null;
      }
      if (!helper || typeof helper.on !== 'function') { onHelperSettled(); return; }
      helper.on('error', onHelperSettled);
      helper.on('close', onHelperSettled);
      if (typeof helper.unref === 'function') { try { helper.unref(); } catch { /* best effort */ } }
      guard = setTimeout(onHelperSettled, killHelperMs);
      if (guard && typeof guard.unref === 'function') guard.unref();
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (options.signal && typeof options.signal.removeEventListener === 'function') {
        options.signal.removeEventListener('abort', onAbort);
      }
      destroyStdio();
      if (child && typeof child.removeAllListeners === 'function') {
        try { child.removeAllListeners(); } catch { /* best effort */ }
      }
      // After the listeners are dropped a late error (EPIPE/ESRCH from the
      // killed tree) must not become an unhandled 'error' event on the child.
      if (child && typeof child.on === 'function') {
        try { child.on('error', () => {}); } catch { /* best effort */ }
      }
    };
    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Object.assign({
        stdout: Buffer.concat(chunks).toString('utf8'),
        stderr,
        code: typeof code === 'number' ? code : null,
      }, state));
    };
    const onAbort = () => { state.aborted = true; killTree(); finish(null); };

    const timer = setTimeout(() => { state.timedOut = true; killTree(); finish(null); }, options.timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) { onAbort(); return; }
      if (typeof options.signal.addEventListener === 'function') {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', chunk => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stdoutBytes += buffer.length;
        if (stdoutBytes > options.maxBytes) { state.outputLimit = true; killTree(); finish(null); return; }
        chunks.push(buffer);
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', chunk => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        stderr = (stderr + text).slice(-2048);
      });
    }
    child.on('error', error => {
      if (settled) return;
      state.spawnError = bounded(error && error.message);
      finish(null);
    });
    child.on('close', code => finish(code));
  });
}

function normalizeResult(result, allowedExitCodes, callOptions) {
  let value = result;
  if (typeof value === 'string') value = { stdout: value, code: 0 };
  if (!value || typeof value !== 'object') return { ok: false, error: { code: 'git_error', message: 'the git runner returned no result' } };
  const stdout = typeof value.stdout === 'string' ? value.stdout : String(value.stdout == null ? '' : value.stdout);
  if (value.aborted) return { ok: false, error: { code: 'cancelled', message: 'the inspection was aborted' } };
  if (value.timedOut) return { ok: false, error: { code: 'timeout', message: 'git exceeded its ' + callOptions.timeoutMs + ' ms command budget' } };
  if (value.outputLimit) return { ok: false, error: { code: 'output_limit', message: 'git output exceeded ' + callOptions.maxBytes + ' bytes' } };
  if (value.spawnError) return { ok: false, error: { code: 'git_error', message: bounded(value.spawnError, 200) } };
  const code = value.code;
  if (typeof code === 'number' && allowedExitCodes.indexOf(code) >= 0) return { ok: true, stdout, code };
  const detail = bounded((typeof value.stderr === 'string' && value.stderr.trim()) || ('git exited with code ' + code), 200);
  return { ok: false, error: { code: 'git_error', message: detail } };
}

/*
 * One bounded runner per inspection. `options.runGit` (a test seam) or
 * `options.spawn` (the real child_process.spawn) drives it; both see the exact
 * argv and hardened env this module would use in production.
 */
function createRunner(options) {
  const spawnFn = typeof options.spawn === 'function' ? options.spawn : nodeSpawn;
  const externalRunGit = typeof options.runGit === 'function' ? options.runGit : null;
  const baseEnv = options.baseEnv && typeof options.baseEnv === 'object' ? options.baseEnv : process.env;
  const perCommandMs = clampInt(options.perCommandMs, DEFAULTS.perCommandMs, LIMITS.perCommandMs[0], LIMITS.perCommandMs[1]);
  const aggregateMs = clampInt(options.aggregateMs, DEFAULTS.aggregateMs, LIMITS.aggregateMs[0], LIMITS.aggregateMs[1]);
  const maxStdoutBytes = clampInt(options.maxStdoutBytes, DEFAULTS.maxStdoutBytes, 4096, 4194304);
  const parentSignal = options.signal;
  const inherited = filterInheritedGitConfig(baseEnv);
  const deadline = Date.now() + aggregateMs;

  const remainingMs = () => deadline - Date.now();

  function exec(cwd, subcommand, execOptions = {}) {
    const allowedExitCodes = Array.isArray(execOptions.allowedExitCodes) && execOptions.allowedExitCodes.length
      ? execOptions.allowedExitCodes.slice()
      : [0];
    const remaining = remainingMs();
    if (remaining <= 0) return Promise.resolve({ ok: false, error: { code: 'timeout', message: 'the inspection exceeded its ' + aggregateMs + ' ms budget' } });
    if (parentSignal && parentSignal.aborted) return Promise.resolve({ ok: false, error: { code: 'cancelled', message: 'the inspection was aborted' } });

    const gitArgs = buildGitArgv(cwd, cwd, subcommand);
    const env = buildEnv(baseEnv, inherited, cwd);
    const timeoutMs = Math.max(1, Math.min(perCommandMs, remaining));
    const callOptions = { cwd, env, timeoutMs, maxBytes: maxStdoutBytes, signal: parentSignal, shell: false, windowsHide: true };

    let pending;
    if (externalRunGit) {
      try {
        pending = Promise.resolve(externalRunGit(gitArgs, callOptions));
      } catch (error) {
        const code = error && (error.code === 'timeout' || error.code === 'cancelled') ? error.code : 'git_error';
        return Promise.resolve({ ok: false, error: { code, message: bounded(error && error.message) } });
      }
    } else {
      pending = defaultRunGit(spawnFn, gitArgs, callOptions);
    }

    return Promise.resolve(pending).then(
      result => normalizeResult(result, allowedExitCodes, callOptions),
      error => {
        const code = error && (error.code === 'timeout' || error.code === 'cancelled') ? error.code : 'git_error';
        return { ok: false, error: { code, message: bounded(error && error.message) } };
      },
    );
  }

  return { exec, remainingMs, perCommandMs, aggregateMs, maxStdoutBytes, baseEnv };
}

/* ------------------------------------------------------------- listing --- */

/*
 * `git worktree list --porcelain -z` prints NUL-terminated attribute records
 * separated by an empty record. Only the attributes the tool needs are read;
 * nothing else in the record is interpreted.
 */
function parseWorktreeListZ(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  if (text === '') return [];
  const useNul = text.includes('\u0000');
  const tokens = useNul ? text.split('\u0000') : text.split(/\r?\n/);
  const records = [];
  let current = null;
  for (const token of tokens) {
    const line = useNul ? token : token.replace(/\r$/, '');
    if (line.startsWith('worktree ')) {
      if (current) records.push(current);
      current = {
        path: line.slice('worktree '.length),
        head: null, branch: null, detached: false, bare: false,
        locked: false, lockedReason: null, prunable: false, prunableReason: null,
      };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) current.branch = line.slice(7).trim();
      else if (line === 'detached') current.detached = true;
      else if (line === 'bare') current.bare = true;
      else if (line === 'locked' || line.startsWith('locked ')) {
        current.locked = true;
        const reason = line.slice('locked'.length).trim();
        if (reason) current.lockedReason = reason;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        current.prunable = true;
        const reason = line.slice('prunable'.length).trim();
        if (reason) current.prunableReason = reason;
      }
    }
  }
  if (current) records.push(current);
  return records;
}

/*
 * `git status --porcelain=v1 -z` yields `XY PATH\0` records; a rename or copy
 * adds the other path as a following NUL-terminated token. Only the fields the
 * three categories need are kept.
 */
function parseStatusPorcelainZ(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  if (text === '') return [];
  const tokens = text.split('\u0000');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '') continue;
    if (token.length < 3) { entries.push({ xy: token.slice(0, 2), path: token.slice(3), from: null }); continue; }
    const xy = token.slice(0, 2);
    const record = { xy, path: token.slice(3), from: null };
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const other = tokens[index + 1];
      if (typeof other === 'string' && other !== '') { record.from = other; index += 1; }
    }
    entries.push(record);
  }
  return entries;
}

function statusKind(xy) {
  if (xy === '!!') return 'ignored';
  if (xy === '??') return 'untracked';
  return 'tracked';
}

// Counts and bounded exact names per category. An ignored entry that ends in a
// slash is a whole directory whose contents were not enumerated, so the summary
// carries an explicit `ignoredDirectoriesNotInspected` flag.
function summarizeStatus(entries, nameLimit) {
  const limit = clampInt(nameLimit, DEFAULTS.maxNames, 1, 1000);
  const buckets = { tracked: [], untracked: [], ignored: [] };
  let ignoredDirectoriesNotInspected = false;
  for (const entry of entries) {
    const kind = statusKind(entry.xy);
    if (kind === 'ignored' && entry.path.endsWith('/')) ignoredDirectoriesNotInspected = true;
    buckets[kind].push(entry.from ? entry.path + ' <- ' + entry.from : entry.path);
  }
  const shape = (names) => Object.freeze({
    count: names.length,
    names: Object.freeze(names.slice(0, limit)),
    truncated: names.length > limit,
  });
  return Object.freeze({
    tracked: shape(buckets.tracked),
    untracked: shape(buckets.untracked),
    ignored: shape(buckets.ignored),
    ignoredDirectoriesNotInspected,
    total: entries.length,
  });
}

/* ---------------------------------------------------------- repository --- */

async function readCommonDir(runner, cwd) {
  const result = await runner.exec(cwd, ['rev-parse', '--git-common-dir']);
  if (!result.ok) return result;
  const line = firstLine(result.stdout);
  const commonDir = canonicalDirOrNull(resolveReported(cwd, line));
  return { ok: true, commonDir, raw: line };
}

async function listRegistered(runner, cwd) {
  const result = await runner.exec(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (!result.ok) return result;
  return { ok: true, records: parseWorktreeListZ(result.stdout) };
}

async function resolveHeadSha(runner, cwd) {
  const result = await runner.exec(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}'], { allowedExitCodes: [0, 1] });
  if (!result.ok) throw new InspectError(result.error.code, result.error.message);
  const line = firstLine(result.stdout);
  if (line === '') return null;
  if (!HEX.test(line)) throw new InspectError('bad_sha', 'HEAD did not resolve to a commit sha');
  return line;
}

async function resolveLocalRef(runner, cwd, ref) {
  const result = await runner.exec(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'], { allowedExitCodes: [0, 1] });
  if (!result.ok) return null;
  const line = firstLine(result.stdout);
  return HEX.test(line) ? line : null;
}

// Resolve a validated baseline ref to its full commit sha. `--end-of-options`
// makes a ref that begins with `-` impossible to mistake for a flag, and the
// validated ref carries no whitespace or control characters.
async function resolveCommitRef(runner, cwd, ref) {
  const result = await runner.exec(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
  if (!result.ok) return null;
  const line = firstLine(result.stdout);
  return HEX.test(line) ? line : null;
}

/* ------------------------------------------------------------ resolve ---- */

/*
 * Resolve a requested worktree to one canonical, repo-verified absolute path.
 * The selected worktree is trusted; every sibling must be freshly registered by
 * `git worktree list` from the selected repository, must canonicalise to a
 * registered path, and must independently report the selected repository's
 * common directory.
 */
async function resolveInspectedWorktree(options = {}) {
  const selectedCanon = canonicalDirOrNull(options.worktree);
  if (!selectedCanon) return { ok: false, error: { code: 'worktree_unresolved', message: 'the selected worktree is not a readable directory' } };

  const runner = createRunner(options);
  const common = await readCommonDir(runner, selectedCanon);
  if (!common.ok) return { ok: false, error: common.error };
  if (!common.commonDir) return { ok: false, error: { code: 'repo_identity', message: 'could not determine the selected worktree git common directory' } };

  const requestedRaw = options.requestedWorktree;
  if (requestedRaw === undefined || requestedRaw === null || requestedRaw === '') {
    return { ok: true, worktree: selectedCanon };
  }
  if (typeof requestedRaw !== 'string' || requestedRaw.length === 0 || CONTROL.test(requestedRaw)
    || requestedRaw !== requestedRaw.trim() || !path.isAbsolute(requestedRaw)) {
    return { ok: false, error: { code: 'worktree_not_absolute', message: 'the requested worktree must be an absolute path without control characters' } };
  }

  const requestedCanon = canonicalDirOrNull(requestedRaw);
  if (!requestedCanon) return { ok: false, error: { code: 'worktree_not_found', message: 'the requested worktree does not exist as a readable directory' } };

  const listing = await listRegistered(runner, selectedCanon);
  if (!listing.ok) return { ok: false, error: listing.error };

  const members = new Set([foldPath(selectedCanon)]);
  for (const record of listing.records) {
    const member = canonicalDirOrNull(resolveReported(selectedCanon, record.path));
    if (member) members.add(foldPath(member));
  }
  if (!members.has(foldPath(requestedCanon))) {
    return { ok: false, error: { code: 'worktree_not_registered', message: 'the requested path is not a registered worktree of the selected repository' } };
  }

  const targetCommon = await readCommonDir(runner, requestedCanon);
  if (!targetCommon.ok) return { ok: false, error: targetCommon.error };
  if (!targetCommon.commonDir || !samePath(targetCommon.commonDir, common.commonDir)) {
    return { ok: false, error: { code: 'repo_mismatch', message: 'the requested worktree belongs to a different repository' } };
  }

  return { ok: true, worktree: requestedCanon };
}

// The same membership rule, but reusing the listing already read by a run so a
// single inspection never lists worktrees twice.
async function resolveFromListing(runner, selectedCanon, selectedCommon, records, requestedRaw) {
  if (typeof requestedRaw !== 'string' || requestedRaw.length === 0 || CONTROL.test(requestedRaw)
    || requestedRaw !== requestedRaw.trim() || !path.isAbsolute(requestedRaw)) {
    return { ok: false, error: { code: 'worktree_not_absolute', message: 'the requested worktree must be an absolute path without control characters' } };
  }
  const requestedCanon = canonicalDirOrNull(requestedRaw);
  if (!requestedCanon) return { ok: false, error: { code: 'worktree_not_found', message: 'the requested worktree does not exist as a readable directory' } };

  const members = new Set([foldPath(selectedCanon)]);
  for (const record of records) {
    const member = canonicalDirOrNull(resolveReported(selectedCanon, record.path));
    if (member) members.add(foldPath(member));
  }
  if (!members.has(foldPath(requestedCanon))) {
    return { ok: false, error: { code: 'worktree_not_registered', message: 'the requested path is not a registered worktree of the selected repository' } };
  }

  const targetCommon = await readCommonDir(runner, requestedCanon);
  if (!targetCommon.ok) return { ok: false, error: targetCommon.error };
  if (!targetCommon.commonDir || !samePath(targetCommon.commonDir, selectedCommon)) {
    return { ok: false, error: { code: 'repo_mismatch', message: 'the requested worktree belongs to a different repository' } };
  }
  return { ok: true, worktree: requestedCanon };
}

function recordFor(records, selectedCanon, targetCanon) {
  for (const record of records) {
    const member = canonicalDirOrNull(resolveReported(selectedCanon, record.path));
    if (member && samePath(member, targetCanon)) return record;
  }
  return null;
}

/* ---------------------------------------------------------- operations -- */

async function runStatusOperation(context) {
  const { runner, selectedCommon, target, records, selectedCanon } = context;
  const common = await readCommonDir(runner, target);
  if (!common.ok) throw new InspectError(common.error.code, common.error.message);
  if (!common.commonDir || !samePath(common.commonDir, selectedCommon)) {
    throw new InspectError('repo_mismatch', 'the worktree does not report the selected repository common directory');
  }

  const head = await resolveHeadSha(runner, target);
  const statusResult = await runner.exec(target, STATUS_ARGV);
  if (!statusResult.ok) throw new InspectError(statusResult.error.code, statusResult.error.message);
  const summary = summarizeStatus(parseStatusPorcelainZ(statusResult.stdout), DEFAULTS.maxNames);
  const record = recordFor(records, selectedCanon, target);

  return {
    operation: 'status',
    worktree: toGitPath(target),
    repository: { commonDir: toGitPath(common.commonDir), selected: toGitPath(selectedCanon) },
    head,
    branch: record && record.branch ? record.branch : null,
    detached: record ? record.detached === true : null,
    status: summary,
    complete: true,
    truncated: summary.tracked.truncated || summary.untracked.truncated || summary.ignored.truncated,
    notes: [
      'Ignored entries are metadata only; an ignored directory is one entry and its contents are not inspected.',
      'An empty status is not a safe-retirement certificate.',
    ],
  };
}

/*
 * `git merge-base --is-ancestor` exits 0 when the first commit is an ancestor
 * of the second and 1 when it is not, so the flag is read back through the
 * exit code rather than a rejected command.
 */
function parseLeftRight(stdout) {
  const line = firstLine(stdout);
  const match = /^(\d+)\s+(\d+)$/.exec(line);
  if (!match) return null;
  // `A...B` prints commits reachable from A but not B first (the caller is
  // behind those), then commits reachable from B but not A (ahead).
  return { behind: Number(match[1]), ahead: Number(match[2]) };
}

function parseNameStatus(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  const files = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const fields = line.split('\t');
    const status = fields[0];
    if (status === '') continue;
    if ((status[0] === 'R' || status[0] === 'C') && fields.length >= 3) {
      files.push({ status, path: fields[2], from: fields[1] });
    } else if (fields.length >= 2) {
      files.push({ status, path: fields[1] });
    }
  }
  return files;
}

async function runCompareOperation(context) {
  const { runner, selectedCommon, target, value, selectedCanon } = context;
  const common = await readCommonDir(runner, target);
  if (!common.ok) throw new InspectError(common.error.code, common.error.message);
  if (!common.commonDir || !samePath(common.commonDir, selectedCommon)) {
    throw new InspectError('repo_mismatch', 'the worktree does not report the selected repository common directory');
  }

  const head = await resolveHeadSha(runner, target);
  if (!head) throw new InspectError('no_head', 'the worktree HEAD is unborn and cannot be compared');

  const baselineRef = value.baseline || DEFAULT_REMOTE_BASELINE;
  const baselineSha = await resolveCommitRef(runner, target, baselineRef);

  const result = {
    operation: 'compare',
    worktree: toGitPath(target),
    repository: { commonDir: toGitPath(common.commonDir), selected: toGitPath(selectedCanon) },
    baseline: { ref: baselineRef, fullSHA: baselineSha, label: 'LOCAL ref; no remote verification' },
    head,
    mergeBase: null,
    ancestor: null,
    leftRight: null,
    files: [],
    truncated: false,
    complete: false,
  };

  if (!baselineSha) {
    result.notes = ['the baseline ref did not resolve to a local commit; compare was not run'];
    return result;
  }

  const mergeBase = await runner.exec(target, ['merge-base', baselineSha, head], { allowedExitCodes: [0, 1] });
  if (!mergeBase.ok) throw new InspectError(mergeBase.error.code, mergeBase.error.message);
  const mergeBaseLine = firstLine(mergeBase.stdout);
  result.mergeBase = HEX.test(mergeBaseLine) ? mergeBaseLine : null;

  const ancestor = await runner.exec(target, ['merge-base', '--is-ancestor', baselineSha, head], { allowedExitCodes: [0, 1] });
  if (!ancestor.ok) throw new InspectError(ancestor.error.code, ancestor.error.message);
  result.ancestor = typeof ancestor.code === 'number' ? ancestor.code === 0 : null;

  const leftRight = await runner.exec(target, ['rev-list', '--left-right', '--count', baselineSha + '...' + head]);
  if (!leftRight.ok) throw new InspectError(leftRight.error.code, leftRight.error.message);
  result.leftRight = parseLeftRight(leftRight.stdout);

  const diff = await runner.exec(target, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', baselineSha, head, '--']);
  if (!diff.ok) throw new InspectError(diff.error.code, diff.error.message);
  const files = parseNameStatus(diff.stdout);
  result.files = files.slice(0, DEFAULTS.maxDiffNames);
  result.truncated = files.length > DEFAULTS.maxDiffNames;
  result.complete = true;
  result.notes = [
    'name-status only; no textconv or external diff is invoked',
    'baseline and head are local commit shas',
  ];
  return result;
}

// Metadata-only ref counts; no ref contents are read. Best effort - a failure
// is reported as null rather than failing the whole inventory.
async function readMetadataCounts(runner, cwd) {
  const result = await runner.exec(cwd, ['for-each-ref', '--format=%(refname)', '--count=100000', 'refs/heads', 'refs/tags', 'refs/remotes', 'refs/stash'], { allowedExitCodes: [0, 1] });
  if (!result.ok) return { refCount: null, hasStash: null };
  const lines = result.stdout.split(/\r?\n/).filter(line => line.trim() !== '');
  return {
    refCount: lines.length,
    hasStash: lines.some(line => line.trim() === 'refs/stash'),
  };
}

/*
 * Inventory. It never treats a missing or inaccessible registration as
 * absent-looking: those become explicit entries and force `complete:false`.
 * Registered paths, branches, HEADs, locked/prunable flags, bounded per-tree
 * status counts and locally recorded main/origin-main shas are all reported.
 */
async function runInventoryOperation(context) {
  const { runner, selectedCanon, selectedCommon, records, now, maxTrees, maxStatusTrees } = context;
  const registered = [];
  for (const record of records) {
    const registeredPath = resolveReported(selectedCanon, record.path);
    const canonical = canonicalDirOrNull(registeredPath);
    registered.push({
      path: toGitPath(registeredPath),
      canonical: canonical ? toGitPath(canonical) : null,
      head: record.head || null,
      branch: record.branch || null,
      detached: record.detached === true,
      bare: record.bare === true,
      locked: record.locked === true,
      lockedReason: record.lockedReason || null,
      prunable: record.prunable === true,
      prunableReason: record.prunableReason || null,
      missing: canonical === null,
      inaccessible: false,
      error: null,
      status: null,
    });
  }
  // The selected worktree is trusted even if the listing did not surface it.
  if (!registered.some(entry => entry.canonical && samePath(entry.canonical, selectedCanon))) {
    registered.unshift({
      path: toGitPath(selectedCanon), canonical: toGitPath(selectedCanon),
      head: null, branch: null, detached: false, bare: false,
      locked: false, lockedReason: null, prunable: false, prunableReason: null,
      missing: false, inaccessible: false, error: null, status: null,
    });
  }

  const mainSha = await resolveLocalRef(runner, selectedCanon, 'refs/heads/main');
  const originMainSha = await resolveLocalRef(runner, selectedCanon, 'refs/remotes/origin/main');

  let budgetExhausted = false;
  let cancelled = false;
  let truncated = registered.length > maxTrees;
  let inspectedCount = 0;
  let statusProbes = 0;
  let perCommandTimeouts = 0;
  const inaccessible = [];
  const missing = [];

  const limit = Math.min(registered.length, maxTrees);
  for (let index = 0; index < limit; index += 1) {
    const entry = registered[index];
    if (entry.missing) { missing.push({ path: entry.path, reason: 'the registered worktree path is not a readable directory' }); continue; }
    if (runner.remainingMs() <= 0) { budgetExhausted = true; break; }

    const common = await readCommonDir(runner, entry.canonical);
    if (!common.ok) {
      if (common.error.code === 'cancelled') { cancelled = true; break; }
      entry.inaccessible = true;
      entry.error = common.error.code + ': ' + common.error.message;
      inaccessible.push({ path: entry.path, reason: entry.error });
      // A single command timing out is not the aggregate budget running out;
      // keep the entry explicit and go on while the aggregate budget remains.
      if (runner.remainingMs() <= 0) { budgetExhausted = true; break; }
      if (common.error.code === 'timeout') perCommandTimeouts += 1;
      continue;
    }
    if (!common.commonDir || !samePath(common.commonDir, selectedCommon)) {
      entry.inaccessible = true;
      entry.error = 'repo_mismatch: the worktree reports a different repository';
      inaccessible.push({ path: entry.path, reason: entry.error });
      continue;
    }

    if (statusProbes >= maxStatusTrees || runner.remainingMs() <= 0) {
      truncated = true;
      if (runner.remainingMs() <= 0) budgetExhausted = true;
      continue;
    }
    statusProbes += 1;
    const statusResult = await runner.exec(entry.canonical, STATUS_ARGV);
    if (!statusResult.ok) {
      if (statusResult.error.code === 'cancelled') { cancelled = true; break; }
      entry.inaccessible = true;
      entry.error = statusResult.error.code + ': ' + statusResult.error.message;
      inaccessible.push({ path: entry.path, reason: entry.error });
      if (runner.remainingMs() <= 0) { budgetExhausted = true; break; }
      if (statusResult.error.code === 'timeout') perCommandTimeouts += 1;
      continue;
    }
    entry.status = summarizeStatus(parseStatusPorcelainZ(statusResult.stdout), DEFAULTS.maxInventoryNames);
    entry.statusNamesTruncated = entry.status.tracked.truncated || entry.status.untracked.truncated || entry.status.ignored.truncated;
    if (!entry.inaccessible) inspectedCount += 1;
  }

  const counts = await readMetadataCounts(runner, selectedCanon);

  const complete = !cancelled && !truncated && !budgetExhausted && inaccessible.length === 0 && missing.length === 0 && inspectedCount === registered.length;
  const causes = [];
  if (missing.length) causes.push(missing.length + ' registered worktree(s) are missing');
  if (inaccessible.length) causes.push(inaccessible.length + ' registered worktree(s) are inaccessible');
  if (perCommandTimeouts) causes.push(perCommandTimeouts + ' git command(s) exceeded the per-command time budget while the aggregate budget remained');
  if (truncated) causes.push('the registration or status set was truncated by the inspection caps');
  if (budgetExhausted) causes.push('the inspection budget was exhausted before every worktree was inspected');
  if (cancelled) causes.push('the caller cancelled the inspection before every worktree was inspected');

  return {
    operation: 'inventory',
    root: toGitPath(selectedCanon),
    repository: { commonDir: toGitPath(selectedCommon), selected: toGitPath(selectedCanon) },
    observedAt: new Date(now()).toISOString(),
    refs: {
      main: mainSha,
      originMain: originMainSha,
      label: 'LOCAL refs only; no remote verification is performed',
    },
    metadata: counts,
    registered,
    completeness: {
      complete,
      registeredCount: registered.length,
      inspectedCount,
      inaccessible,
      missing,
      truncated,
      budgetExhausted,
      perCommandTimeouts,
      cancelled,
      causes,
    },
    notes: [
      'Ignored entries are metadata only; an ignored directory is one entry and its contents are not inspected.',
      'main and origin/main are locally recorded refs, not a remote check.',
      'No worktree is certified safe to retire by this inventory.',
    ],
  };
}

/* ---------------------------------------------------------------- result -- */

/*
 * Keep the returned text under the byte bound deterministically. A result that
 * does not fit is reduced by emptying bounded name lists first, then whole
 * entry arrays, flagging the truncation and flipping every completion flag
 * false; the fallback is a valid JSON object with no arrays at all.
 */
// A reduced result must never claim it is complete or untruncated, and the
// reduction itself is an explicit, retained reason.
function markReduced(node, maxBytes) {
  if (!node || typeof node !== 'object') return;
  node.truncated = true;
  if (node.complete === true) node.complete = false;
  const completeness = node.completeness;
  if (completeness && typeof completeness === 'object') {
    if (completeness.complete === true) completeness.complete = false;
    completeness.truncated = true;
  }
  node.truncatedReason = 'the inspection result exceeded ' + maxBytes + ' bytes and array content was dropped';
}

// Order the arrays to empty: per-status bounded name lists first (structure and
// counts survive), then whole registered entries, then keep the explicit
// reason/detail arrays until last.
function reductionRank(path) {
  if (/(^|\.)names$/.test(path)) return 0;
  if (path === 'registered') return 2;
  if (/(^|\.)(causes|inaccessible|missing)$/.test(path)) return 3;
  return 1;
}

function hardenResult(value, maxBytes) {
  const pretty = JSON.stringify(value, null, 2);
  if (byteLength(pretty) <= maxBytes) return pretty;
  const compact = JSON.stringify(value);
  if (byteLength(compact) <= maxBytes) return compact;

  const clone = JSON.parse(compact);
  markReduced(clone, maxBytes);
  const arrays = [];
  const visit = (node, path) => {
    if (Array.isArray(node)) {
      arrays.push({ array: node, path });
      node.forEach((child, index) => visit(child, path + '[' + index + ']'));
      return;
    }
    if (node && typeof node === 'object') { for (const key of Object.keys(node)) visit(node[key], path ? path + '.' + key : key); }
  };
  visit(clone, '');
  arrays.sort((left, right) => reductionRank(left.path) - reductionRank(right.path) || right.array.length - left.array.length);
  for (const entry of arrays) {
    if (entry.array.length === 0) continue;
    entry.array.length = 0;
    if (byteLength(JSON.stringify(clone)) <= maxBytes) return JSON.stringify(clone);
  }
  return JSON.stringify({
    operation: clone.operation || TOOL_NAME,
    truncated: true,
    truncatedReason: clone.truncatedReason,
    note: 'the inspection result exceeded the size bound and was reduced to metadata',
  });
}

/* ----------------------------------------------------------------- run --- */

function runResult(status, kind, text) {
  return { status, kind: kind || null, text };
}

function errorRun(status, kind, code, message) {
  return runResult(status, kind, JSON.stringify({ error: { code, message: bounded(message) } }));
}

/*
 * The one entry point the cockpit calls. It validates, resolves the target
 * worktree, runs exactly one operation, and returns a bounded text result.
 */
async function runWorktreeInspection(options = {}) {
  const validation = validateWorktreeArgs(options.arguments);
  if (!validation.ok) return errorRun('error', null, validation.error.code, validation.error.message);
  const value = validation.value;
  const operation = value.operation;

  try {
    const runner = createRunner(options);
    const selectedCanon = canonicalDirOrNull(options.worktree);
    if (!selectedCanon) throw new InspectError('worktree_unresolved', 'the selected worktree is not a readable directory');

    const common = await readCommonDir(runner, selectedCanon);
    if (!common.ok) throw new InspectError(common.error.code, common.error.message);
    if (!common.commonDir) throw new InspectError('repo_identity', 'could not determine the selected worktree git common directory');

    const listing = await listRegistered(runner, selectedCanon);
    if (!listing.ok) throw new InspectError(listing.error.code, listing.error.message);

    let target = selectedCanon;
    if (value.worktree) {
      const resolved = await resolveFromListing(runner, selectedCanon, common.commonDir, listing.records, value.worktree);
      if (!resolved.ok) throw new InspectError(resolved.error.code, resolved.error.message);
      target = resolved.worktree;
    }

    const context = {
      runner,
      value,
      selectedCanon,
      selectedCommon: common.commonDir,
      target,
      records: listing.records,
      now: typeof options.now === 'function' ? options.now : Date.now,
      maxTrees: clampInt(options.maxTrees, DEFAULTS.maxTrees, LIMITS.maxTrees[0], LIMITS.maxTrees[1]),
      maxStatusTrees: clampInt(options.maxStatusTrees, DEFAULTS.maxStatusTrees, 1, LIMITS.maxTrees[1]),
    };

    let result;
    if (operation === 'status') result = await runStatusOperation(context);
    else if (operation === 'compare') result = await runCompareOperation(context);
    else result = await runInventoryOperation(context);

    // A partially inspected inventory still reports its collected data, but an
    // aborted run is honestly labelled as cancelled rather than complete.
    const cancelled = Boolean(result && result.completeness && result.completeness.cancelled === true);
    return runResult(cancelled ? 'cancelled' : 'completed', operation, hardenResult(result, DEFAULTS.maxResultBytes));
  } catch (error) {
    const code = error && error.code ? error.code : 'inspection_error';
    const message = error && error.message ? error.message : 'worktree inspection failed';
    const status = code === 'timeout' ? 'timeout' : (code === 'cancelled' || code === 'aborted' ? 'cancelled' : 'error');
    return errorRun(status, operation, code, message);
  }
}

module.exports = {
  TOOL_NAME,
  worktreeSchema,
  validateWorktreeArgs,
  runWorktreeInspection,
  resolveInspectedWorktree,
  // Exported for the focused unit tests and integrators; not the model-facing
  // contract.
  validateRef,
  parseWorktreeListZ,
  parseStatusPorcelainZ,
  parseNameStatus,
  summarizeStatus,
  hardenEnv,
  buildEnv,
  buildGitArgv,
  defaultRunGit,
  hardenResult,
  DEFAULTS,
  LIMITS,
  OPERATIONS,
  DEFAULT_REMOTE_BASELINE,
};
