'use strict';
// Cockpit DSH adapter: the write-capable implementation runner behind the
// cockpit chat dispatcher.
//
// `createDshRunner({worktree, stateRoot, runtimeRoot, protectedRoots})` returns a callable that satisfies the adapter
// contract in cockpit-chat.cjs: `runner({prompt, model, allowEdits, worktree,
// timeoutMs, signal}) -> Promise<{status, text, model, usage, id, partial}>`,
// plus `available()` (a synchronous boolean readiness flag), the async probe a
// unit test or smoke can await (`check()` / `readyPromise`), `close()`,
// `writeCapable` and `capabilities`.
//
// WHAT CROSSES THE BOUNDARY. The prompt goes to the Python bridge on stdin and
// is never an argv element of the Node process, never a shell string, and never
// logged. Nothing this module receives is echoed to stdout, stderr, or a file:
// the only outputs are the returned turn and the metadata-only telemetry the
// core worker writes. Stderr from the bridge (a traceback could quote the
// prompt) is drained and dropped.
//
// WRITE CAPABILITY IS OBSERVED, NOT CLAIMED. `writeCapable` starts false and
// only turns true after the bridge has run dsh's own `--dump-config` for the
// read-only AND edit overlays and every named row came back disabled with exit
// 0. `--dump-config` composes a profile tree; it contacts no provider. Until
// that check passes, an edit turn is refused here, before anything is spawned.
// Neither overlay is an OS sandbox, and nothing here says one is.
//
// ABORT AND DEADLINE. The only two automatic teardowns are an explicit abort
// (`signal`) and the caller's deadline (`timeoutMs`, plus a short grace for the
// bridge to settle on its own). Browser polling never cancels a run. Teardown
// is an async `taskkill /T /F` on the pid this adapter started -- exactly that
// tree, never a sibling run.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { trustedProjectScope } = require('./cockpit-agy-task-executor.cjs');

const RUNNER_FILE = path.join(__dirname, 'cockpit-dsh-runner.py');

// Bounds, matching the dispatcher's own window (1800 s default, 7200 s cap).
const DEFAULT_TIMEOUT_MS = 1800 * 1000;
const MAX_TIMEOUT_MS = 7200 * 1000;
const MIN_TIMEOUT_MS = 1;

// The bridge's stdin bound; a larger body is refused rather than truncated.
const REQUEST_LIMIT_BYTES = 64 * 1024;
const TEXT_LIMIT = 16 * 1024;
const STDOUT_CAP = 1024 * 1024;
const KILL_GRACE_MS = 5000;
const CHECK_TIMEOUT_MS = 120 * 1000;
const DEFAULT_MODEL = 'deepseek-flash';

/** True for a LINKED git worktree, the same shape the core's guard requires. */
function isLinkedWorktree(directory) {
  const marker = path.join(directory, '.git');
  let stat;
  try {
    stat = fs.statSync(marker);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  try {
    const pointer = fs.readFileSync(marker, 'utf8').slice(0, 4096).replace(/\\/g, '/').toLowerCase();
    return pointer.startsWith('gitdir:') && pointer.includes('/worktrees/');
  } catch {
    return false;
  }
}

function clampTimeout(value) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(requested, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

/** The dispatcher's token vocabulary; an unreported count stays null. */
function usageOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const pick = key => (Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : null);
  const input = pick('input_tokens');
  const output = pick('output_tokens');
  if (input === null && output === null) return null;
  return { input_tokens: input, output_tokens: output, cached_tokens: pick('cached_tokens') };
}

function failed(kind, text, model, status = 'error') {
  return { status, kind, text: String(text || ''), model, usage: null, id: null, partial: false };
}

/** One bridge record -> the adapter contract. Never invents a completed turn. */
function interpret(raw, model) {
  let value;
  try {
    value = JSON.parse(String(raw || '').trim());
  } catch {
    return failed('bad_response', 'the DSH bridge returned no JSON', model);
  }
  if (!value || typeof value !== 'object' || value.mode === 'check') {
    return failed('bad_response', 'the DSH bridge returned an unexpected record', model);
  }
  const status = value.status === 'completed' || value.status === 'ok' ? 'completed'
    : value.status === 'timeout' ? 'timeout' : 'error';
  return {
    status,
    kind: status === 'completed' ? null : (typeof value.kind === 'string' && value.kind ? value.kind : 'error'),
    text: typeof value.text === 'string' ? value.text.slice(0, TEXT_LIMIT) : '',
    model: typeof value.model === 'string' && value.model ? value.model : model,
    usage: usageOf(value.usage),
    id: typeof value.id === 'string' && value.id ? value.id : null,
    partial: value.partial === true,
  };
}

function explicitPath(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !path.isAbsolute(value)) {
    throw new TypeError(`${label} must be an explicit absolute path.`);
  }
  // Resolve existing ancestors too, so a not-yet-created runtime directory
  // cannot conceal an overlap through a junction or symlink.
  const absolute = path.resolve(value);
  let real;
  try {
    fs.lstatSync(absolute);
    real = fs.realpathSync.native(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    real = path.join(explicitPath(parent, label), path.basename(absolute));
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function overlaps(a, b) {
  return contains(a, b) || contains(b, a);
}

function createDshRunner(options = {}) {
  const worktree = explicitPath(options.worktree, 'worktree');
  if (!fs.existsSync(worktree) || !fs.statSync(worktree).isDirectory()) {
    throw new Error('The cockpit DSH adapter requires an existing worktree directory.');
  }
  if (!isLinkedWorktree(worktree)) {
    throw new Error('The cockpit DSH adapter requires a linked git worktree.');
  }

  const runtimeRoot = explicitPath(options.runtimeRoot, 'runtimeRoot');
  const stateRoot = explicitPath(options.stateRoot, 'stateRoot');
  const installRoot = explicitPath(fs.existsSync(path.join(__dirname, 'wayfarer_dsh')) ? __dirname : path.resolve(__dirname, '..', '..'), 'installRoot');
  if (overlaps(stateRoot, worktree) || overlaps(stateRoot, installRoot)) {
    throw new Error('The DSH stateRoot must be separate from installation and worktree.');
  }
  if (runtimeRoot === stateRoot || !contains(stateRoot, runtimeRoot)) {
    throw new Error('The DSH runtimeRoot must be strictly inside its explicit stateRoot.');
  }
  if (overlaps(runtimeRoot, worktree) || overlaps(runtimeRoot, installRoot)) {
    throw new Error('The DSH runtimeRoot must be separate from installation and worktree.');
  }
  if (options.protectedRoots !== undefined && !Array.isArray(options.protectedRoots)) {
    throw new TypeError('protectedRoots must be an array of absolute paths.');
  }
  const protectedRoots = [...new Set([
    installRoot, stateRoot,
    ...(options.protectedRoots || []).map(root => explicitPath(root, 'protectedRoots')),
  ])];
  if (protectedRoots.some(root => root.includes(path.delimiter))) {
    throw new TypeError('protectedRoots cannot contain the path-list delimiter.');
  }
  if (protectedRoots.some(root => overlaps(root, worktree))) {
    throw new Error('The DSH worktree overlaps a protected root.');
  }
  // Only our exact explicit state owner permits runtime writes beneath it.
  // It remains in the protected list supplied to the worker's project guard.
  if (protectedRoots.some(root => root !== stateRoot && overlaps(root, runtimeRoot))) {
    throw new Error('The DSH runtimeRoot overlaps a protected root.');
  }

  const runnerFile = path.resolve(String(options.runnerPath || RUNNER_FILE));
  const spawnProcess = typeof options.spawn === 'function' ? options.spawn : spawn;
  const killGraceMs = Number.isFinite(options.killGraceMs)
    ? Math.max(1, Number(options.killGraceMs)) : KILL_GRACE_MS;
  const baseEnv = Object.fromEntries(Object.entries({
    ...process.env, ...(options.env && typeof options.env === 'object' ? options.env : {}),
  }).filter(([key]) => !/^MAESTRA_DSH_/i.test(key) && !/^WAYFARER_DSH_CORE/i.test(key) && !/^GIT_/i.test(key)));
  baseEnv.GIT_TERMINAL_PROMPT = '0';
  baseEnv.GIT_OPTIONAL_LOCKS = '0';
  const python = String(options.python || baseEnv.WAYFARER_DSH_PYTHON || defaultPython());
  // Configuration belongs to this adapter's children, never process.env.
  baseEnv.WAYFARER_DSH_NODE = process.execPath;
  baseEnv.WAYFARER_DSH_WORKTREE = worktree;
  baseEnv.WAYFARER_DSH_RUNTIME_ROOT = runtimeRoot;
  baseEnv.WAYFARER_DSH_STATE_ROOT = stateRoot;
  baseEnv.WAYFARER_DSH_PROTECTED_ROOTS = protectedRoots.join(path.delimiter);
  baseEnv.PYTHONDONTWRITEBYTECODE = '1';

  const children = new Set();
  const teardowns = new Set();
  const inflight = new Set();
  // Owned children that were torn down but whose 'close' has not been observed. A kill grace
  // expiring is NOT evidence of exit, so an entry stays here until the real 'close' arrives and
  // keeps the adapter busy (and its write capability quarantined) for exactly as long as that
  // unconfirmed process may still be writing.
  const unconfirmed = new Set();
  let closed = false;
  let ready = null;
  let readyState = false;
  let writeOk = false;
  let lastCheck = null;

  // Take down exactly the tree this adapter started. Bounded, async, and
  // addressed by pid: it cannot touch another run's child.
  const killTree = child => {
    if (!child) return Promise.resolve();
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    unconfirmed.add(child);
    let grace = null;
    const teardown = new Promise(resolve => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(grace);
        teardowns.delete(teardown);
        resolve();
      };
      // Only an actual 'close' proves the child is gone; the grace only bounds the caller's wait.
      const onClose = () => { unconfirmed.delete(child); settle(); };
      grace = setTimeout(settle, killGraceMs);
      grace.unref?.();
      child.once('close', onClose);
    });
    teardowns.add(teardown);
    try {
      if (process.platform === 'win32' && child.pid) {
        const killer = spawnProcess('taskkill', ['/T', '/F', '/PID', String(child.pid)],
          { windowsHide: true, stdio: 'ignore' });
        killer.on?.('error', () => { /* the pid may already be gone */ });
        killer.unref?.();
      }
      child.kill('SIGKILL');
    } catch { /* already gone */ }
    return teardown;
  };

  const start = args => spawnProcess(python, [runnerFile, ...args], {
    cwd: worktree, env: baseEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
  });

  /** One bridge transaction: request in on stdin, one JSON record out. */
  const transact = (request, signal, model, extra = {}) => new Promise(resolve => {
    const payload = Buffer.from(JSON.stringify(request), 'utf8');
    if (payload.length > REQUEST_LIMIT_BYTES) {
      resolve(failed('request_too_large',
        `the request is larger than ${REQUEST_LIMIT_BYTES} bytes`, model));
      return;
    }
    let child;
    try {
      child = start(extra.args || []);
    } catch {
      resolve(failed('spawn', 'the DSH bridge could not start', model));
      return;
    }
    let stdout = '';
    let settled = false;
    const entry = { model, settle: null };
    const on = { abort: null, deadline: null };
    const cleanup = () => {
      clearTimeout(on.deadline);
      if (on.abort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', on.abort);
      }
      children.delete(child);
      inflight.delete(entry);
    };
    const settle = value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    entry.settle = settle;
    children.add(child);
    inflight.add(entry);

    // A pipe splits output at arbitrary bytes, so a multi-byte character can straddle two chunks.
    const decoder = new StringDecoder('utf8');
    child.stdout?.on('data', chunk => {
      if (stdout.length < STDOUT_CAP) stdout += decoder.write(chunk);
    });
    // Drained so the pipe cannot fill, never surfaced: a bridge traceback can
    // quote the prompt, and this module has no logging surface at all.
    child.stderr?.on('data', () => { /* deliberately dropped */ });
    child.on('error', () => settle(failed('spawn', 'the DSH bridge could not start', model)));
    // A torn-down child reports its own authoritative outcome (aborted/timeout) once the bounded
    // teardown settles, so a 'close' racing the teardown can never turn a cancel into a success.
    let torn = false;
    child.on('close', () => {
      if (!torn) settle(extra.interpret ? extra.interpret(stdout, model) : interpret(stdout, model));
    });

    // Kill the owned tree, then settle with the honest non-complete outcome. The wait is bounded by
    // the teardown's own grace; an unconfirmed child stays busy in `unconfirmed` regardless.
    const tearDown = value => {
      if (torn) return;
      torn = true;
      void killTree(child).then(() => settle(value));
    };
    on.abort = () => tearDown(failed('aborted', 'the turn was cancelled', model));
    if (signal) {
      if (signal.aborted) { on.abort(); return; }
      signal.addEventListener?.('abort', on.abort, { once: true });
    }
    const deadline = clampTimeout(request.timeoutMs) + killGraceMs;
    on.deadline = setTimeout(() => {
      tearDown(failed('timeout', 'the turn passed its deadline', model, 'timeout'));
    }, deadline);
    on.deadline.unref?.();

    try {
      child.stdin?.end(payload, 'utf8');
    } catch { /* stdin already closed */ }
  });

  /** Compose both overlays through dsh's own --dump-config. No provider contact. */
  const probe = () => transact({ mode: 'check', timeoutMs: CHECK_TIMEOUT_MS * 2 }, null, DEFAULT_MODEL, {
    args: [],
    interpret: raw => {
      let value;
      try {
        value = JSON.parse(String(raw || '').trim());
      } catch {
        return { ok: false, checks: [] };
      }
      const checks = Array.isArray(value?.checks) ? value.checks : [];
      const pass = name => checks.some(item => item && item.patch === name && item.ok === true);
      lastCheck = checks;
      // Readiness is the read-only overlay composing: an edit run is refused
      // separately through writeCapable, so a failed edit overlay must not
      // make the adapter look unready.
      return { ok: pass('readonly'), checks };
    },
  }).then(value => {
    const ok = value?.ok === true;
    readyState = ok;
    writeOk = ok && Array.isArray(value.checks)
      && value.checks.some(item => item && item.patch === 'edits' && item.ok === true);
    return ok;
  }).catch(() => {
    readyState = false;
    return false;
  });

  const ensureReady = () => {
    if (!ready) ready = probe();
    return ready;
  };

  // This adapter is an exact mount, never a launcher for a model-selected cwd.
  // Its containment is the git worktree, not an OS sandbox: the worker only
  // ever runs inside this linked worktree, refuses primary checkouts and
  // protected roots, and the parent validates the workspace against its own
  // roots through trustedProjectScope. Main queries preflight per
  // workspace/revision; Build additionally requires the worktree to sit inside
  // one of the parent's write roots. The boundary is reported as
  // `git-worktree` so the console never claims filesystem or network isolation.
  const preflight = input => {
    let scope;
    try { scope = trustedProjectScope(input); }
    catch { return {available:false, writeCapable:false, code:'DSH_INVALID_SCOPE',
      reason:'A valid explicit trusted-parent workspace policy and mode are required.'}; }
    if (scope.worktree !== worktree) return {available:false, writeCapable:false,
      code:'DSH_WORKTREE_MISMATCH', reason:'Create a separate DSH runner for the exact selected workspace.'};
    const base = {workspaceId:scope.workspaceId, revision:scope.revision, worktree, mode:scope.mode, boundary:'git-worktree'};
    if (scope.mode === 'build' && !scope.writeRoots.some(root => contains(root, worktree))) {
      return {...base, available:false, writeCapable:false, code:'DSH_WORKSPACE_NOT_WRITABLE',
        reason:'Build requires the selected workspace to lie inside a parent write root.'};
    }
    if (scope.mode === 'build' && run.writeCapable !== true) {
      return {...base, available:false, writeCapable:false, code:'DSH_NO_WRITE_CAPABILITY',
        reason:'The DSH worker has not yet observed a working edit overlay in this worktree.'};
    }
    return {...base, available:true, writeCapable: scope.mode === 'build' && run.writeCapable === true, code:null,
      reason:'DSH runs inside its linked git worktree only; this is git-level isolation, not filesystem or network containment.'};
  };

  const run = props => {
    const input = props && typeof props === 'object' ? props : {};
    const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : DEFAULT_MODEL;
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (input.executionPolicy !== undefined) {
      // A trusted-parent run is admitted only through preflight; its mode is
      // the policy's mode and can never be widened by allowEdits.
      const checked = preflight(input);
      if (checked.available !== true) return Promise.resolve({...failed(checked.code, checked.reason, model), started:false});
      if (checked.mode === 'plan' && input.allowEdits === true) {
        return Promise.resolve({...failed('invalid_mode', 'Plan cannot allow edits; mode must be plan or build.', model), started:false});
      }
    }
    if (input.mode !== undefined && (!['plan', 'build'].includes(input.mode) ||
        input.mode === 'plan' && input.allowEdits === true)) {
      return Promise.resolve({...failed('invalid_mode', 'Plan cannot allow edits; mode must be plan or build.', model), started:false});
    }
    const allowEdits = input.mode === 'build' || input.allowEdits === true;
    if (closed) return Promise.resolve(failed('closed', 'the DSH adapter is closed', model));
    if (!prompt.trim()) return Promise.resolve(failed('empty_prompt', 'the prompt is empty', model));
    if (input.worktree !== undefined) {
      try {
        if (explicitPath(input.worktree, 'worktree') !== worktree) throw new Error('different worktree');
      } catch {
        return Promise.resolve(failed('worktree_mismatch', 'the turn must use the configured worktree', model));
      }
    }
    if (allowEdits && run.writeCapable !== true) {
      return Promise.resolve(failed('no_write', 'the DSH adapter has no verified write capability', model));
    }
    const request = {
      prompt,
      model,
      allowEdits,
      worktree,
      timeoutMs: clampTimeout(input.timeoutMs),
    };
    return transact(request, input.signal, model);
  };

  const close = () => {
    closed = true;
    for (const child of children) void killTree(child);
    // A turn still in flight has no close event coming once its tree is torn
    // down, so it is settled here as an abort rather than left hanging.
    for (const entry of inflight) {
      entry.settle?.(failed('aborted', 'the DSH adapter is closed', entry.model));
    }
    return Promise.all([...teardowns]).then(() => undefined);
  };

  run.worktree = worktree;
  run.preflight = preflight;
  run.trustedProjectCapabilities = Object.freeze({exactMount:true, requiresPreflight:true,
    filesystemEnforced:false, generalBuild:false});
  run.capabilities = {};
  // Write capability is observed (a passing edit overlay) AND not quarantined: while any owned
  // child this adapter tore down has not yet actually closed, write capability reads false, so no
  // new writer (direct DSH or the owned Build tool) may start against a process that may still be
  // running. A real 'close' is the only thing that lifts the quarantine.
  Object.defineProperty(run, 'writeCapable', {
    get: () => writeOk && unconfirmed.size === 0, enumerable: true, configurable: true,
  });
  Object.defineProperty(run.capabilities, 'write', {
    get: () => run.writeCapable, enumerable: true, configurable: true,
  });
  // The dispatcher's synchronous busy guard: true while a transaction is in flight or a torn-down
  // child has not yet been observed to close. It never blocks a reader; it only gates a new writer.
  run.isBusy = () => children.size > 0 || unconfirmed.size > 0;
  // available() is the synchronous observed-readiness flag the dispatcher's
  // capability JSON reads; it is never a Promise. The probe is async, started
  // here, and its promise is exposed for a test or smoke to await.
  run.available = () => readyState === true;
  run.check = () => ensureReady();
  run.close = close;
  run.lastCheck = () => lastCheck;

  // Warm the capability flags. writeCapable stays false until the dump-config
  // check above actually passes.
  run.readyPromise = ensureReady();
  return run;
}

function defaultPython() {
  return process.platform === 'win32' ? 'python' : 'python3';
}


// Backend-owned pool for the primary's workspaceId resolver. Bounded capacity;
// never evict an active runner or silently substitute the installation cwd.
// forWorkspace receives the canonical selected path, never a model prompt.
// Call each runner.preflight with the current parent policy/revision before use.
function createDshRunnerFactory(options = {}) {
  const {maxWorkspaces = 8, ...runnerOptions} = options;
  if (!Number.isSafeInteger(maxWorkspaces) || maxWorkspaces < 1 || maxWorkspaces > 32)
    throw new Error('maxWorkspaces must be between 1 and 32');
  const runners = new Map();
  let closed = false;
  return Object.freeze({
    forWorkspace(selected) {
      if (closed) throw new Error('The DSH workspace factory is closed');
      const worktree = explicitPath(selected, 'worktree');
      if (runners.has(worktree)) return runners.get(worktree);
      if (runners.size >= maxWorkspaces) throw new Error('DSH workspace capacity reached; close the factory before remounting');
      // Separate per-workspace runtime homes; only the trusted backend chooses
      // their parent. Never use workspaceId or prompt text as a filesystem path.
      const key = require('node:crypto').createHash('sha256').update(worktree).digest('hex');
      const runtimeRoot = path.join(explicitPath(runnerOptions.runtimeRoot, 'runtimeRoot'), key);
      const runner = createDshRunner({...runnerOptions, worktree, runtimeRoot});
      runners.set(worktree, runner);
      return runner;
    },
    async close() {
      closed = true;
      await Promise.all([...runners.values()].map(runner => runner.close()));
    },
  });
}

module.exports = {
  createDshRunnerFactory,
  createDshRunner,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  REQUEST_LIMIT_BYTES,
};
