'use strict';
/**
 * Native AGY worker. OAuth is read by the CLI in place; no keys or permission bypasses.
 * available() means the CLI passed --help and has not since denied a task.
 * check() does not spend model quota or inspect permissions. writeCapable requires
 * backend-only writeVerified:true, an exact canonical selected worktree in
 * verifiedWriteRoots, successful CLI readiness, and no observed permission denial.
 * The backend must attest a passed native acceptance canary plus applicable local
 * grants. verifiedAt is an optional backend-supplied epoch-ms timestamp; it is never
 * synthesized. Configuration is a snapshot, not a live permission check.
 * Per-run/HTTP options cannot enable the factory's write attestation.
 * Build execution enforces that attestation and revocation internally before readiness
 * probes and again after readiness waits. Plan does not require a write attestation.
 * started reports whether the task process launched (not whether it edited files);
 * a help-only readiness check never marks a task result started.
 * nativeSandbox defaults to 'inherit': omit --sandbox and preserve native settings.
 * 'enabled' forces --sandbox; disabling a configured sandbox is not supported.
 * The supplied selected worktree is trusted caller authorization, NOT an OS sandbox.
 *
 * Confirmed final JSON: {status:'SUCCESS',response,conversation_id,usage,denied_actions}.
 * Native event/step_update/result envelopes follow the official headless documentation:
 * https://www.antigravity.google/docs/cli/headless/
 * Runtime acceptance still needs a native canary. Unknown events are never success.
 * Permissions: https://www.antigravity.google/docs/cli/permissions/
 * File edits use write_file(path), not edit_file. Command rules match command text,
 * not cwd. No per-process permission override is verified; never mutate settings here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const crypto = require('node:crypto');
const { trustedProjectScope } = require('./cockpit-agy-task-executor.cjs');
const { spawn: nativeSpawn } = require('node:child_process');
const { AGY_MODEL: DEFAULT_MODEL, AGY_MODELS } = require('../chat/cockpit-models.cjs');
const { isObject } = require('../shared/validate.cjs');
const MAX_TIMEOUT_MS = 1800000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const PROMPT_LIMIT = 100000;
const count = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const safeName = x => typeof x === 'string' && /^[a-zA-Z0-9_.:/-]{1,160}$/.test(x) ? x : null;
const denied = x => Array.isArray(x) ? x.length > 0 : isObject(x) ? Object.keys(x).length > 0
  : typeof x === 'string' ? !!x.trim() : x === true;
function usageOf(value) {
  if (!isObject(value)) return null;
  const fields = { input: 'input_tokens', output: 'output_tokens', thinking: 'thinking_tokens',
    cached: 'cache_read_tokens', total: 'total_tokens' };
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, count(value[field])]));
}
// Fixed messages only: never echo stderr, argv values, paths, tokens or auth URLs.
function diagnosticOf(outcome, nativeError = '', phase = 'startup') {
  const raw = outcome.stderr + '\n' + (typeof nativeError === 'string' ? nativeError : '');
  let code = null, message = null;
  if (/--print took/.test(raw)) {
    code = 'AGY_PRINT_ARGUMENT'; message = 'AGY parsed a CLI option as the print prompt; use stream-json stdin input.';
  } else if (/flag needs an argument|requires an argument|expected (?:an? )?argument/i.test(raw)) {
    code = 'AGY_MISSING_FLAG_VALUE'; message = 'An AGY command-line option is missing its required value.';
  } else if (/flag provided but not defined|unknown (?:flag|option)|unrecognized (?:flag|option)/i.test(raw)) {
    code = 'AGY_UNSUPPORTED_FLAG'; message = 'The installed AGY CLI rejected a command-line option.';
  } else if (/sandbox.{0,100}(?:not supported|unsupported|not available)|(?:not supported|unsupported).{0,100}sandbox/i.test(raw)) {
    code = 'AGY_SANDBOX_UNSUPPORTED'; message = 'AGY cannot enable the requested terminal sandbox on this platform.';
  } else if (outcome.osCode === 'ENOENT') {
    code = 'AGY_EXECUTABLE_NOT_FOUND'; message = 'The configured AGY executable could not be found.';
  } else if (['EACCES', 'EPERM'].includes(outcome.osCode)) {
    code = 'AGY_EXECUTABLE_DENIED'; message = 'The operating system refused to launch the AGY executable.';
  } else if (['ENOEXEC', 'EINVAL'].includes(outcome.osCode)) {
    code = 'AGY_EXECUTABLE_INVALID'; message = 'The configured AGY executable could not be launched as a native program.';
  } else if (/authentication required|not authenticated|login required|sign.?in required/i.test(raw)) {
    code = 'AGY_AUTH_REQUIRED'; message = 'AGY requires an existing native sign-in before headless execution.';
  } else if (/GenerateContent/i.test(raw)) {
    code = 'AGY_GENERATE_CONTENT_FAILED'; message = 'AGY reported a GenerateContent failure.';
  } else if (outcome.reason === 'spawn_error') {
    code = 'AGY_SPAWN_FAILED'; message = 'The AGY child process could not be started.';
  }
  if (!code) {
    code = 'AGY_NATIVE_ERROR'; message = 'AGY exited without a successful result.';
  }
  return { code, message, phase, exitCode: Number.isInteger(outcome.code) ? outcome.code : null };
}
function runtimeEnv(source = process.env) {
  const env = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATH', 'Path',
    'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME',
    'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}
function directory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('An absolute selected directory is required');
  const real = fs.realpathSync(value);
  if (!fs.statSync(real).isDirectory()) throw Error('Selected path is not a directory');
  return real;
}
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function executablePath(value) {
  if (value !== undefined) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('Executable must be an absolute native CLI path');
    if (process.platform === 'win32' && path.extname(value).toLowerCase() !== '.exe') throw Error('A native .exe is required');
    return value;
  }
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const folders = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.env.LOCALAPPDATA) folders.unshift(path.join(process.env.LOCALAPPDATA, 'agy', 'bin'));
  for (const folder of folders) {
    const candidate = path.resolve(folder, name);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}
const POLICY_LIMIT = 16 * 1024;
const POLICY_FIELDS = new Set(['writeVerified', 'verifiedWriteRoots', 'verifiedAt',
  'executableSha256', 'settingsSha256']);

// Read at most limit+1 bytes, even if the file grows after fstat. Never log contents.
function boundedPolicyText(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > POLICY_LIMIT) throw Error('Invalid policy size');
    const bytes = Buffer.alloc(POLICY_LIMIT + 1);
    let used = 0, got;
    while (used < bytes.length && (got = fs.readSync(fd, bytes, used, bytes.length - used, null)) > 0) used += got;
    if (used > POLICY_LIMIT) throw Error('Invalid policy size');
    return bytes.subarray(0, used).toString('utf8').replace(/^\uFEFF/, '');
  } finally { fs.closeSync(fd); }
}
function fileSha256(file, limit) {
  const fd = fs.openSync(file, 'r');
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > limit) throw Error('Invalid hash input');
    const hash = crypto.createHash('sha256'), bytes = Buffer.alloc(1024 * 1024);
    let used = 0, got;
    while ((got = fs.readSync(fd, bytes, 0, bytes.length, null)) > 0) {
      used += got;
      if (used > limit) throw Error('Hash input grew');
      hash.update(bytes.subarray(0, got));
    }
    const after = fs.fstatSync(fd), current = fs.statSync(file);
    if (used !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || current.ino !== after.ino || current.size !== after.size ||
        current.mtimeMs !== after.mtimeMs) throw Error('Hash input changed');
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
/**
 * Backend-only durable attestation loader; no HTTP/request data should select its file.
 * loadAgyWorkerPolicy(file?, worktree?, executable?) -> options for createAgyWorker,
 * plus policyStatus booleans. Default file: ~/.codex/wayfarer/agy-worker-policy.json.
 * Strict schema: writeVerified:boolean, verifiedWriteRoots:absolute existing dirs[],
 * verifiedAt:epoch-ms|null; optional executableSha256/settingsSha256 are 64 hex chars.
 * Enabling requires true + timestamp + an exact canonical worktree entry. No ancestor
 * inheritance. The returned options contain only this selected scope, never hash values.
 * settingsSha256 covers raw bytes of ~/.gemini/antigravity-cli/settings.json; contents
 * are hashed internally, never parsed, copied, returned or logged. No settings are changed.
 * Hash checks are a load-time snapshot; recreate/reload after changes. This loader does
 * not run a CLI/canary or turn a help check into proof of write permission.
 */
function loadAgyWorkerPolicy(file, worktree, executable, userHome = os.homedir()) {
  const policyStatus = { recordValid: false, scopeMatched: false, hashesChecked: false,
    hashesMatch: false, accepted: false };
  const disabled = () => ({ writeVerified: false, verifiedWriteRoots: [], verifiedAt: null,
    policyStatus: { ...policyStatus } });
  try {
    const policyPath = file === undefined
      ? path.join(userHome, '.codex', 'wayfarer', 'agy-worker-policy.json') : file;
    if (typeof policyPath !== 'string' || !path.isAbsolute(policyPath)) return disabled();
    const record = JSON.parse(boundedPolicyText(policyPath));
    if (!isObject(record) || Object.keys(record).some(key => !POLICY_FIELDS.has(key)) ||
        !Object.hasOwn(record, 'writeVerified') || typeof record.writeVerified !== 'boolean' ||
        !Object.hasOwn(record, 'verifiedAt') ||
        !(record.verifiedAt === null || Number.isSafeInteger(record.verifiedAt) && record.verifiedAt >= 0) ||
        !Array.isArray(record.verifiedWriteRoots) || record.verifiedWriteRoots.length > 32 ||
        record.verifiedWriteRoots.some(root => typeof root !== 'string' || root.length > 4096 || !path.isAbsolute(root))) {
      return disabled();
    }
    for (const key of ['executableSha256', 'settingsSha256']) {
      if (Object.hasOwn(record, key) && (typeof record[key] !== 'string' || !/^[a-f0-9]{64}$/i.test(record[key]))) return disabled();
    }
    const canonicalRoots = record.verifiedWriteRoots.map(directory);
    if (new Set(canonicalRoots).size !== canonicalRoots.length) return disabled();
    policyStatus.recordValid = true;
    if (!record.writeVerified || record.verifiedAt === null || !canonicalRoots.length) return disabled();
    const selected = directory(worktree);
    policyStatus.scopeMatched = canonicalRoots.some(root => path.relative(root, selected) === '');
    if (!policyStatus.scopeMatched) return disabled();
    let hashesMatch = true;
    if (record.executableSha256 !== undefined) {
      policyStatus.hashesChecked = true;
      const currentExe = executablePath(executable);
      if (!currentExe) return disabled();
      hashesMatch = fileSha256(currentExe, 512 * 1024 * 1024) === record.executableSha256.toLowerCase();
    }
    if (record.settingsSha256 !== undefined) {
      policyStatus.hashesChecked = true;
      const settings = path.join(userHome, '.gemini', 'antigravity-cli', 'settings.json');
      hashesMatch = (fileSha256(settings, 1024 * 1024) === record.settingsSha256.toLowerCase()) && hashesMatch;
    }
    // hashesMatch is vacuously true when no hashes were supplied; hashesChecked makes
    // the distinction explicit. No executable or settings digest crosses this API.
    policyStatus.hashesMatch = hashesMatch;
    if (!hashesMatch) return disabled();
    policyStatus.accepted = true;
    return { writeVerified: true, verifiedWriteRoots: [selected], verifiedAt: record.verifiedAt,
      policyStatus: { ...policyStatus } };
  } catch { return disabled(); }
}

// A local preflight may be async, but cannot consume the task deadline forever.
function awaitPreflight(promise, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const abort = () => finish(Error('cancelled'));
    const timer = setTimeout(() => finish(Object.assign(Error('timeout'), {code:'AGY_PREFLIGHT_TIMEOUT'})), Math.max(1, timeoutMs));
    function finish(error, value) {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    }
    signal?.addEventListener('abort', abort, {once:true});
    if (signal?.aborted) abort();
    Promise.resolve(promise).then(value => finish(null, value), error => finish(error));
  });
}
function notify(fn, value) {
  try { Promise.resolve(fn?.(value)).catch(() => {}); } catch { /* consumers cannot break cleanup */ }
}

function createAgyWorker({ executable, spawn = nativeSpawn, worktree, researchRoots = [], now = Date.now,
  writeVerified = false, verifiedWriteRoots = [], verifiedAt = null, nativeSandbox = 'inherit', env = process.env, taskExecutor = null } = {}) {
  if (taskExecutor !== null && (typeof taskExecutor.preflight !== 'function' || typeof taskExecutor.prepare !== 'function'))
    throw Error('taskExecutor requires backend preflight and prepare methods');
  const selected = worktree === undefined ? null : directory(worktree);
  if (!Array.isArray(researchRoots)) throw Error('researchRoots must be an array');
  const roots = researchRoots.map(directory);
  if (!['inherit', 'enabled'].includes(nativeSandbox)) {
    throw Error('nativeSandbox must be inherit or enabled; disabling native settings is not supported');
  }
  if (typeof writeVerified !== 'boolean') throw Error('writeVerified must be a backend boolean');
  if (!Array.isArray(verifiedWriteRoots)) throw Error('verifiedWriteRoots must be an array');
  if (verifiedAt !== null && (!Number.isSafeInteger(verifiedAt) || verifiedAt < 0)) {
    throw Error('verifiedAt must be an epoch-millisecond timestamp or null');
  }
  // Exact worktree identity: a parent directory or sibling canary cannot attest this worktree.
  const writeScopes = [...new Set(verifiedWriteRoots.map(directory))];
  const scopeAttested = writeVerified && !!selected &&
    writeScopes.some(root => path.relative(root, selected) === '') &&
    !roots.some(root => inside(root, selected));
  const exe = executablePath(executable);
  let cliReady = false, permissionDenied = false;
  let readinessReason = 'CLI has not been checked', readinessDiagnostic = null;
  const canWrite = () => cliReady && !permissionDenied && scopeAttested;
  const readiness = () => ({ available: cliReady && !permissionDenied, cliReady, writeCapable: canWrite(),
    permissionStatus: permissionDenied ? 'denied' : scopeAttested ? 'backend_attested' : 'unverified',
    writeVerification: { source: writeVerified ? 'backend_attestation' : 'none',
      verifiedWriteRoots: [...writeScopes], verifiedAt, selectedScope: scopeAttested ? selected : null,
      permissionsRechecked: false, revoked: permissionDenied },
    reason: readinessReason,
    executable: exe, nativeSandbox, diagnostic: readinessDiagnostic, streamSchema: 'official-event-schema; native-canary-pending' });

  function terminate(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode) return Promise.resolve(null);
    return new Promise(resolve => {
      let timer, killer, settled = false;
      const end = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        try { killer?.kill('SIGKILL'); } catch {}
        end({ status: 'unconfirmed' });
      }, 1500);
      if (process.platform === 'win32') {
        try {
          killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true,
              stdio: 'ignore', env: runtimeEnv(env) });
          killer.once('error', () => { try { child.kill('SIGKILL'); } catch {} end({ status: 'unconfirmed' }); });
          killer.once('close', code => end({ status: code === 0 ? 'terminated' : 'unconfirmed' }));
        } catch { try { child.kill('SIGKILL'); } catch {} end({ status: 'unconfirmed' }); }
      } else {
        try {
          if (spawn === nativeSpawn) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
          end({ status: 'terminated' });
        } catch { end({ status: 'unconfirmed' }); }
      }
    });
  }

  // Bounded pipes are always drained; stderr is used only for classification, never returned.
  function execute(args, { cwd, prompt = '', signal, timeoutMs, receive, executable: command = exe } = {}) {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve({ reason: 'cancelled', code: null, stdout: '', stderr: '', started: false }); return; }
      let child, timer, done = false, started = false, size = 0, stdout = '', stderr = '', osCode = null;
      const decoder = new StringDecoder('utf8');
      const abort = () => finish('cancelled', null, true);
      const finish = async (reason, code = null, kill = false) => {
        if (done) return;
        done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        const cleanup = kill ? await terminate(child) : null;
        resolve({ reason, code, stdout, stderr, started, cleanup, osCode });
      };
      try {
        child = spawn(command, args, { cwd, env: runtimeEnv(env), shell: false, windowsHide: true,
          detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        started = Number.isInteger(child.pid) && child.pid > 0;
        child.once('spawn', () => { started = true; });
        timer = setTimeout(() => finish('timeout', null, true), timeoutMs);
        child.once('error', error => { osCode = error.code; finish('spawn_error', null, true); });
        child.stdout.on('data', data => {
          if (done) return;
          started = true;
          size += Buffer.byteLength(data);
          if (size > OUTPUT_LIMIT) { finish('output_limit', null, true); return; }
          const text = decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(data));
          stdout += text;
          try { receive?.(text); } catch { finish('protocol_error', null, true); }
        });
        child.stderr.on('data', data => {
          if (done) return;
          started = true;
          size += Buffer.byteLength(data);
          if (size > OUTPUT_LIMIT) { finish('output_limit', null, true); return; }
          stderr = (stderr + data.toString()).slice(-65536);
        });
        for (const stream of [child.stdin, child.stdout, child.stderr]) {
          stream.on('error', () => finish('stream_error', null, true));
        }
        child.once('close', code => {
          if (!done) {
            const tail = decoder.end(); stdout += tail;
            try { if (tail) receive?.(tail); } catch { finish('protocol_error'); return; }
            finish(null, code);
          }
        });
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        else child.stdin.end(prompt);
      } catch (error) { osCode = error.code; finish('spawn_error', null, true); }
    });
  }

  const check = async ({ signal, timeoutMs = 5000 } = {}) => {
      if (!exe) {
        readinessReason = 'Native AGY CLI not found';
        readinessDiagnostic = diagnosticOf({ stderr: '', osCode: 'ENOENT', code: null });
        return readiness();
      }
      const result = await execute(['--help'], { cwd: selected || roots[0] || os.tmpdir(), timeoutMs: Math.min(5000, timeoutMs), signal });
      cliReady = !result.reason && result.code === 0 &&
        ['--mode', 'accept-edits', '--model', '--effort', '--input-format',
          '--output-format', 'stream-json', '--print-timeout', '--disable-slash-commands',
          ...(nativeSandbox === 'enabled' ? ['--sandbox'] : [])]
          .every(flag => (result.stdout + result.stderr).includes(flag));
      readinessDiagnostic = cliReady ? null : result.reason || result.code !== 0 ? diagnosticOf(result)
        : { code: 'AGY_REQUIRED_FLAGS_MISSING', message: 'The installed AGY CLI lacks required worker options.',
          phase: 'startup', exitCode: result.code };
      readinessReason = permissionDenied ? 'A native task denied required actions; permissions need review'
        : cliReady ? (scopeAttested ? 'CLI ready; backend-attested selected write scope, permissions not rechecked'
          : 'CLI flags verified; OAuth and headless write permissions are unverified')
        : 'Native CLI help or required flags unavailable';
      return {...readiness(), probeStatus:result.reason};
  };

  const runner = async (options = {}) => {
    const startedAt = now();
    let model = DEFAULT_MODEL, mode, cwd, timeoutMs, projectScope = null;
    const base = (status, kind, extra = {}) => ({ status, kind, text: '', model, usage: null, id: null,
      partial: false, started: false, startedAt, durationMs: Math.max(0, now() - startedAt), ...extra });
    try {
      if (!isObject(options)) throw Error('Options must be an object');
      if (typeof options.prompt !== 'string' || !options.prompt.trim() ||
          Buffer.byteLength(options.prompt, 'utf8') > PROMPT_LIMIT) throw Error('Prompt must be nonempty and at most 100000 bytes');
      mode = options.mode ?? 'plan';
      if (!['plan', 'build'].includes(mode)) throw Error('Mode must be plan or build');
      if (options.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(options.effort)) throw Error('Unsupported effort');
      model = options.model === undefined ? DEFAULT_MODEL.replace(/medium$/, options.effort ?? 'medium') : options.model;
      if (typeof model !== 'string' || !AGY_MODELS.includes(model)) throw Error('Unsupported native AGY model');
      if (options.model !== undefined && options.effort !== undefined && !model.endsWith('-' + options.effort)) {
        const error = Error('The explicit AGY model suffix conflicts with the requested effort.');
        error.code = 'AGY_MODEL_EFFORT_CONFLICT';
        throw error;
      }
      if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw Error('Invalid timeout');
      timeoutMs = Math.min(MAX_TIMEOUT_MS, options.timeoutMs ?? MAX_TIMEOUT_MS);
      if (options.signal && (typeof options.signal.addEventListener !== 'function' ||
          typeof options.signal.removeEventListener !== 'function')) throw Error('Invalid abort signal');
      if (options.executionPolicy !== undefined) {
        projectScope = trustedProjectScope(options);
        timeoutMs = Math.min(timeoutMs, 120000);
        if (mode === 'plan' && options.allowEdits === true) throw Error('Plan cannot allow edits');
      }
      const research = options.task === 'research' || options.task?.kind === 'research';
      cwd = projectScope?.worktree ?? directory(options.worktree ?? (research ? (roots.length === 1 ? roots[0] : undefined) : selected));
      if (research) {
        if (mode !== 'plan' || !roots.some(root => inside(root, cwd))) throw Error('Research requires plan mode in a configured research root');
      } else if (!projectScope && selected && cwd !== selected) throw Error('Worktree differs from the authorized selected worktree');
      if (mode === 'build' && roots.some(root => inside(root, cwd))) throw Error('Research roots cannot be used for builds');
    } catch (error) {
      return base('error', 'invalid_request', { error: error.message,
        ...(error.code === 'AGY_MODEL_EFFORT_CONFLICT' ? {
          diagnostic: { code: error.code, message: error.message, phase: 'preflight', exitCode: null },
          // Deterministic local rejection: no child, provider input or billed invocation.
          usage: { input: 0, output: 0, thinking: 0, cached: 0, total: 0 }, usageSource: 'not_invoked',
        } : {}) });
    }
    if (options.signal?.aborted) return base('cancelled', 'cancelled');
    const rejectBuild = () => {
      const diagnostic = {
        code: permissionDenied ? 'AGY_WRITE_REVOKED' : 'AGY_WRITE_NOT_VERIFIED',
        message: permissionDenied ? 'AGY write permission was revoked by a denied action.'
          : 'Build requires backend-verified write permission for this exact selected worktree.',
        phase: 'preflight', exitCode: null,
      };
      return base('permission_denied', 'permission_denied', { diagnostic, error: diagnostic.message });
    };
    // CLI installation/readiness is not authorization. Reject before even --help.
    if (!projectScope && mode === 'build' && (!scopeAttested || permissionDenied)) return rejectBuild();
    const deadline = Date.now() + timeoutMs;
    if (projectScope && (!taskExecutor || permissionDenied)) {
      const code = permissionDenied ? 'AGY_WRITE_REVOKED' : 'AGY_TASK_EXECUTOR_UNAVAILABLE';
      return base('error', 'unavailable', {diagnostic: {code, phase:'preflight', exitCode:null,
        message:'Trusted project scope requires an available verified task executor; the legacy launcher cannot enforce it.'}});
    }
    if (!projectScope && !cliReady) {
      const checked = await check({ signal: options.signal, timeoutMs });
      if (checked.probeStatus === 'timeout') return base('timeout', 'timeout');
    }
    if (options.signal?.aborted) return base('cancelled', 'cancelled');
    const remaining = deadline - Date.now();
    if (remaining <= 0) return base('timeout', 'timeout');
    if (!projectScope && !cliReady) return base('error', 'unavailable', { diagnostic: readinessDiagnostic, error: readinessDiagnostic?.message });
    // Another task can revoke permission while this invocation awaits readiness.
    if (!projectScope && mode === 'build' && !canWrite()) return rejectBuild();

    let parsedEvents = 0, line = '', final = null, text = '', hadActivity = false, hasDenial = false, hasError = false, quota = false;
    const activity = (phase, fields = {}) => notify(options.onActivity, { provider: 'agy', phase, at: now(), ...fields });
    const emitText = fragment => { text += fragment; notify(options.onText, fragment); };
    let observedId = null;
    const stepDiagnostic = error => {
      if (!error) return;
      hasError = true;
      const diagnostic = typeof error === 'string' ? error : String(error.type || '') + ' ' + String(error.message || '');
      hasDenial ||= /permission.?denied|not permitted|denied action|auto-denied|headless mode cannot prompt/i.test(diagnostic);
      quota ||= /quota|rate.?limit|resource_exhausted|429/i.test(diagnostic);
    };
    const scan = input => {
      if (!isObject(input)) return;
      ++parsedEvents;
      hasDenial ||= denied(input.denied_actions);
      if (input.event === 'init') {
        observedId = safeName(input.conversation_id) || observedId;
        activity('running', { model: safeName(input.init?.model) || model,
          requestedMode: mode === 'build' ? 'accept-edits' : 'plan',
          permissionMode: safeName(input.init?.permission_mode), nativeSandbox });
        return;
      }
      if (input.event === 'step_update' && isObject(input.step_update)) {
        const step = input.step_update;
        observedId = safeName(step.conversation_id) || observedId;
        hasDenial ||= denied(step.denied_actions);
        if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' &&
            !step.thought && !step.thinking && !step.reasoning) emitText(step.text_delta);
        if (step.step_type === 'tool') {
          hadActivity = true;
          stepDiagnostic(step.tool_info?.error);
          activity('tool', { tool: safeName(step.tool_name || step.tool_info?.name),
            status: step.tool_info?.error ? 'error' : step.state === 'DONE' ? 'finished' : 'started' });
        }
        if (isObject(step.usage)) activity('usage', { scope: 'step',
          stepIndex: count(step.step_index), usage: usageOf(step.usage) });
        return;
      }
      const value = (input.event === 'result' || input.type === 'result') && isObject(input.result) ? input.result : input;
      hasDenial ||= denied(value.denied_actions);
      const type = value.type;
      if (type === 'error' || value.is_error === true || (typeof value.status === 'string' && /ERROR|FAILED|FAILURE|QUOTA|DENIED/.test(value.status))) {
        hasError = true;
        const diagnostic = String(value.error?.message || value.error || value.message || value.status);
        quota ||= /quota|rate.?limit|resource_exhausted|429/i.test(diagnostic);
        hasDenial ||= /permission.?denied|not permitted|denied action|auto-denied|headless mode cannot prompt/i.test(diagnostic);
      }
      if (typeof value.status === 'string' && ('response' in value || 'conversation_id' in value ||
          ['SUCCESS', 'ERROR', 'FAILED', 'FAILURE', 'QUOTA', 'PERMISSION_DENIED'].includes(value.status))) {
        final = value;
      } else if (type === 'message' && value.role === 'assistant' && typeof value.content === 'string') {
        // Never forward thought/reasoning blocks, tool arguments, or user messages.
        if (value.thought === true || value.thinking === true || value.reasoning === true) return;
        if (value.delta === true) emitText(value.content);
        else if (!text) emitText(value.content);
      } else if (type === 'tool_use' || type === 'tool_result') {
        hadActivity = true;
        activity('tool', { tool: safeName(value.tool_name || value.name),
          status: type === 'tool_use' ? 'started' : 'finished' });
        hasDenial ||= value.status === 'denied' || value.status === 'permission_denied';
        hasError ||= value.status === 'error' || value.status === 'failed';
      }
    };
    const receive = chunk => {
      line += chunk; let index;
      while ((index = line.indexOf('\n')) >= 0) {
        const raw = line.slice(0, index); line = line.slice(index + 1);
        try { scan(JSON.parse(raw)); } catch { /* possibly formatted final JSON */ }
      }
    };
    // --print is a string-valued flag, not a switch. Send exactly one NDJSON user
    // message and close stdin; no prompt text or ambiguous bare --print goes in argv.
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
      '--mode', mode === 'build' ? 'accept-edits' : 'plan', '--model', model,
      '--print-timeout', Math.max(1, Math.ceil(remaining / 1000)) + 's', '--disable-slash-commands'];
    if (nativeSandbox === 'enabled') args.push('--sandbox');
    if (options.effort) args.push('--effort', options.effort);
    let prefix = 'You are a bounded leaf worker. Do not delegate to other agents, change permissions, deploy, or read credentials. ' +
      (mode === 'plan' ? 'Read-only work: do not edit files or run mutating commands. ' :
        'Change and test only the files explicitly authorized by the task in the selected worktree. ') +
      'Do not retry denied actions or circumvent headless approval. Report completed work and denials honestly.\n\n';
    let command = exe, launchArgs = args, runRemaining = remaining;
    if (projectScope) {
      // Factory-owned executor only. No prompt, task text or per-run executor can
      // grant authority. Freeze the parent snapshot before the first await.
      const request = Object.freeze({worktree:cwd, mode, executionPolicy:projectScope});
      let prepared;
      try { prepared = await awaitPreflight(taskExecutor.prepare(request, Object.freeze([...args])),
        options.signal, deadline - Date.now()); }
      catch (error) {
        if (options.signal?.aborted) return base('cancelled', 'cancelled');
        if (error?.code === 'AGY_PREFLIGHT_TIMEOUT' || Date.now() >= deadline) return base('timeout', 'timeout');
        return base('error', 'unavailable', {error:'Task executor preflight failed.'});
      }
      if (options.signal?.aborted) return base('cancelled', 'cancelled');
      runRemaining = deadline - Date.now();
      if (runRemaining <= 0) return base('timeout', 'timeout');
      if (prepared?.available !== true || mode === 'build' && prepared.writeCapable !== true ||
          typeof prepared.executable !== 'string' || !path.isAbsolute(prepared.executable) ||
          !Array.isArray(prepared.args) || prepared.args.some(arg => typeof arg !== 'string')) {
        return base('error', 'unavailable', {diagnostic: {
          code: prepared?.code || 'AGY_TASK_EXECUTOR_UNAVAILABLE', phase:'preflight', exitCode:null,
          message: prepared?.reason || 'Task executor cannot enforce the requested scope and mode.'}});
      }
      if (permissionDenied) return rejectBuild();
      if (prepared.commandApproval === 'native-exact') {
        prefix += 'Native command capability is limited to these exact pre-approved commands: ' +
          JSON.stringify(prepared.allowedCommands || []) + '. Use the selected worktree as command Cwd. ' +
          'Do not install dependencies or run other commands. If more permissions are needed, stop and report the missing capability.\n\n';
      }
      command = prepared.executable; launchArgs = prepared.args;
    }
    activity('starting', { model, mode, nativeSandbox });
    const outcome = await execute(launchArgs, { executable:command, cwd, prompt: JSON.stringify({ event: 'user', message: { content: prefix + options.prompt } }) + '\n',
      signal: options.signal, timeoutMs: runRemaining, receive });
    if (line.trim()) { try { scan(JSON.parse(line)); } catch {} }
    if (!parsedEvents) { try { scan(JSON.parse(outcome.stdout)); } catch {} }
    const finalText = final && [final.response, final.result, final.text].find(x => typeof x === 'string');
    if (typeof finalText === 'string') {
      if (finalText.startsWith(text)) notify(options.onText, finalText.slice(text.length));
      text = finalText;
    }
    hasDenial ||= /permission.?denied|denied action|auto-denied|headless mode cannot prompt|not permitted|requires? (?:user )?approval/i.test(outcome.stderr);
    quota ||= /quota|rate.?limit|resource_exhausted|429/i.test(outcome.stderr);
    const incomplete = final?.partial === true || /max_tokens|length|timeout|cancel/i.test(String(final?.stop_reason || ''));
    let status = 'completed', kind = null;
    if (outcome.reason === 'cancelled' || outcome.reason === 'timeout') status = kind = outcome.reason;
    else if (['CANCELED', 'INTERRUPTED'].includes(final?.status)) status = kind = 'cancelled';
    else if (hasDenial) status = kind = 'permission_denied';
    else if (quota) status = kind = 'quota';
    else if (outcome.reason) { status = 'error'; kind = outcome.reason; }
    else if (outcome.code !== 0 || hasError) { status = 'error'; kind = 'native_error'; }
    else if (!final || final.status !== 'SUCCESS') { status = 'error'; kind = 'missing_success_result'; }
    else if (incomplete) { status = 'error'; kind = 'partial_result'; }
    else if (!text.trim()) { status = 'error'; kind = 'empty_output'; }
    if (hasDenial) {
      permissionDenied = true;
      readinessReason = 'A native task denied required actions; permissions need review';
    }
    const adminDenied = Array.isArray(final?.denied_actions) &&
      final.denied_actions.some(action => action?.action === 'escalate_admin');
    const diagnostic = status === 'error' ? diagnosticOf(outcome, final?.error,
      parsedEvents || observedId ? 'run' : 'startup') : status === 'permission_denied' ? {
        code: adminDenied ? 'AGY_ADMIN_APPROVAL_REQUIRED' : 'AGY_PERMISSION_DENIED',
        message: adminDenied ? 'AGY requested administrator approval; no elevation was granted.'
          : 'AGY denied an action required by this task.',
        phase: 'run', exitCode: outcome.code,
      } : null;
    const startupRejected = diagnostic?.phase === 'startup' &&
      ['AGY_PRINT_ARGUMENT', 'AGY_MISSING_FLAG_VALUE', 'AGY_UNSUPPORTED_FLAG', 'AGY_SANDBOX_UNSUPPORTED',
        'AGY_EXECUTABLE_NOT_FOUND', 'AGY_EXECUTABLE_DENIED', 'AGY_EXECUTABLE_INVALID',
        'AGY_SPAWN_FAILED', 'AGY_AUTH_REQUIRED'].includes(diagnostic.code);
    activity('finished', { status, ...(diagnostic ? { diagnostic } : {}) });
    return base(status, kind, { text, started: outcome.started === true, model: safeName(final?.model) || model, usage: usageOf(final?.usage),
      id: safeName(final?.conversation_id) || observedId, partial: !startupRejected && (incomplete || (status !== 'completed' && (!!text || hadActivity || mode === 'build' && outcome.started))),
      ...(diagnostic ? { diagnostic, error: diagnostic.message } : {}),
      ...(outcome.cleanup ? { cleanup: outcome.cleanup } : {}) });
  };
  // Main must use this per-run preflight for trusted projects, not the legacy
  // factory-scoped writeCapable flag. No readiness probe launches a model.
  runner.preflight = async input => {
    try {
      const scope = trustedProjectScope(input);
      if (scope.mode === 'plan' && input.allowEdits === true) throw Error('Plan cannot allow edits');
      if (!taskExecutor || permissionDenied) return {available:false, writeCapable:false,
        code:'AGY_TASK_EXECUTOR_UNAVAILABLE', reason:'No verified trusted-project executor is available.'};
      const checked = await taskExecutor.preflight(Object.freeze({worktree:scope.worktree, mode:scope.mode, executionPolicy:scope}));
      if (permissionDenied) return {available:false, writeCapable:false,
        code:'AGY_PERMISSION_REVOKED', reason:'A concurrent native task revoked permission during preflight.'};
      const available = checked?.available === true && (scope.mode !== 'build' || checked.writeCapable === true);
      return {...checked, available, writeCapable:available && scope.mode === 'build' && checked.writeCapable === true};
    } catch { return {available:false, writeCapable:false, code:'AGY_SCOPE_UNAVAILABLE',
      reason:'Invalid parent scope or failed executor preflight.'}; }
  };
  runner.trustedProjectCapabilities = Object.freeze({requiresPreflight:true, executorConfigured:!!taskExecutor});
  runner.available = () => cliReady && !permissionDenied;
  runner.check = check;
  Object.defineProperty(runner, 'writeCapable', { enumerable: true, get: canWrite });
  return runner;
}
module.exports = { createAgyWorker, loadAgyWorkerPolicy, DEFAULT_MODEL, MAX_TIMEOUT_MS };
