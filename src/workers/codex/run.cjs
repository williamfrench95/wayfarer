'use strict';
const { SEAM_PATH, SEAM_TOKEN_LIMIT, isSeamToken, parseSeamUrl } = require('../../shared/planning-tools.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { validPlanningTools } = require('./config-args.cjs');
const { nativePolicyError } = require('./execution-policy.cjs');
const { PROMPT_CAP } = require('./limits.cjs');
const { CodexInteractiveSession } = require('./session.cjs');

// A durable id is the app-server's own UUIDv7 text (lowercase hex, hyphens). The
// bound is the canonical 36-character form, and a value longer than that is
// rejected rather than trimmed: a mangled id must never be coerced into one that
// happens to look valid.
const NATIVE_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NATIVE_SESSION_ID_CAP = 36;

const isAbsent = value => value === undefined || value === null;

function requiredFieldsError(opts) {
  if (typeof opts.executable !== 'string' || !opts.executable.trim()) {
    return 'runCodexInteractive requires an executable path';
  }
  if (typeof opts.prompt !== 'string' || !opts.prompt.trim()) {
    return 'runCodexInteractive requires a non-empty prompt';
  }
  if (Buffer.byteLength(opts.prompt, 'utf8') > PROMPT_CAP) {
    return `prompt exceeds the ${PROMPT_CAP} byte bound`;
  }
  if (typeof opts.model !== 'string' || !opts.model.trim()) {
    return 'runCodexInteractive requires a model id';
  }
  if (opts.mode !== undefined && opts.mode !== 'plan' && opts.mode !== 'build') {
    return 'mode must be "plan" or "build"';
  }
  if (opts.worktree !== undefined && typeof opts.worktree !== 'string') {
    return 'worktree must be a path string when provided';
  }
  return null;
}

function executionPolicyError(opts) {
  if (opts.executionPolicy === undefined) return null;
  return nativePolicyError(opts.executionPolicy, opts.worktree, opts.mode, opts.planningTools);
}

function nativeSessionIdError(opts) {
  if (opts.nativeSessionId !== undefined && opts.nativeSessionId !== null
    && (typeof opts.nativeSessionId !== 'string' || !opts.nativeSessionId.trim())) {
    return 'nativeSessionId must be a non-empty string when provided';
  }
  // Reject a malformed id before any process starts. A resume must never be
  // attempted with a value that cannot name a persisted thread, and the id is
  // never truncated, padded or case-folded into a "close enough" one.
  if (typeof opts.nativeSessionId === 'string' && opts.nativeSessionId) {
    const id = opts.nativeSessionId;
    if (id.length > NATIVE_SESSION_ID_CAP || !NATIVE_SESSION_RE.test(id)) {
      return 'nativeSessionId must be a canonical UUID (8-4-4-4-12 lowercase hex)';
    }
  }
  return null;
}

function callbackAndEnvError(opts) {
  if (!isAbsent(opts.onSession) && typeof opts.onSession !== 'function') {
    return 'onSession must be a function when provided';
  }
  if (!isAbsent(opts.onControl) && typeof opts.onControl !== 'function') {
    return 'onControl must be a function when provided';
  }
  if (!isAbsent(opts.gitEnv) && !isObject(opts.gitEnv)) {
    return 'gitEnv must be a plain object when provided';
  }
  return null;
}

function planningToolsError(opts) {
  if (isAbsent(opts.planningTools)) return null;
  // A value that is not even an object is a caller bug worth reporting.
  if (!isObject(opts.planningTools)) return 'planningTools must be a plain object when provided';
  // A shape-valid but out-of-policy value silently disables the seam (the caller's previous
  // behavior); only a malformed url or token is reported.
  if (validPlanningTools(opts.planningTools)) return null;
  if (!parseSeamUrl(opts.planningTools.url)) {
    return `planningTools.url must be a loopback http URL at ${SEAM_PATH}`;
  }
  if (!isSeamToken(opts.planningTools.token)) {
    return `planningTools.token must be a bounded opaque string (<= ${SEAM_TOKEN_LIMIT} chars)`;
  }
  return null;
}

const OPTION_CHECKS = [
  requiredFieldsError, executionPolicyError, nativeSessionIdError, callbackAndEnvError, planningToolsError,
];

/**
 * Run one interactive Codex turn and resolve once the turn reaches a terminal
 * state. Never rejects: transport and protocol failures come back as
 * `kind: "error"` so the dashboard can render them.
 */
async function runCodexInteractive(options) {
  const opts = isObject(options) ? options : {};
  // A resume never allocates a new id, so an argument failure reports the id the
  // caller already held (or null) rather than inventing one.
  const fail = error => ({
    text: '',
    model: opts.model || null,
    usage: null,
    nativeSessionId: typeof opts.nativeSessionId === 'string' && opts.nativeSessionId ? opts.nativeSessionId : null,
    kind: 'error',
    error,
  });
  for (const check of OPTION_CHECKS) {
    const error = check(opts);
    if (error) return fail(error);
  }
  const session = new CodexInteractiveSession({
    ...opts,
    worktree: typeof opts.worktree === 'string' && opts.worktree ? opts.worktree : process.cwd(),
  });
  return session.run();
}

module.exports = {
  runCodexInteractive,
};
