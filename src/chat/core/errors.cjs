'use strict';

// The one error type a route publishes, and the sanitized diagnostics a failed attempt may carry.

const { ChildChatError } = require('../cockpit-child-chats.cjs');

class ChatError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// --- Failure diagnostics ----------------------------------------------------------------------
// A failed attempt publishes one sanitized diagnostic: a code from a closed allowlist plus the
// fixed message that code owns. An adapter's raw error text can carry stderr, URLs, paths, prompts
// or credentials, so it is only ever read to choose a code and is never stored, published or
// replayed. Every read re-derives the record from `code` alone, so a hand-edited store cannot
// inject a code, a message or any prose the cockpit does not already own.
const DIAGNOSTIC_MESSAGES = Object.freeze({
  startup: 'The provider session could not be started.',
  native_sandbox_unavailable: 'This provider cannot enforce the configured project scope in its current runtime. No model work was started. Select Codex for this task, or configure and verify a supported Claude sandbox runtime.',
  auth: 'The provider rejected the credentials or the account is not authorized.',
  model: 'The requested provider model is not available.',
  quota: 'The provider reported a usage limit, so the turn stopped.',
  timeout: 'The provider turn timed out before it produced an answer.',
  cancelled: 'The turn was cancelled.',
  native_session_missing: 'The linked provider session is no longer available. Resend your message to start a fresh session.',
  generic: 'The provider turn failed before it produced an answer.',
});

const DIAGNOSTIC_CODES = new Set(Object.keys(DIAGNOSTIC_MESSAGES));

// The one honest git-trust notice this cockpit owns. A discovery failure is never a turn failure:
// the read-only chat continues without the process-scoped git environment, and the attempt
// publishes this fixed warning so the user knows git commands in the turn may report dubious
// ownership without being told to widen trust persistently.
const GIT_TRUST_MESSAGES = Object.freeze({
  git_trust_unavailable: 'Git trust for this workspace could not be established, so git commands in this turn may report dubious ownership. Do not add a wildcard safe.directory, persistent git config, or ownership/ACL changes.',
});

// The adapter's own code for a `thread/resume` the server disowned before any turn ran. It is the
// only failure the cockpit may recover from, and only once.
const NATIVE_SESSION_MISSING = 'native_session_missing';

/** The one diagnostic a code owns, or null for a code this cockpit does not know. */
function diagnosticOf(code) {
  return DIAGNOSTIC_CODES.has(code) ? { code, message: DIAGNOSTIC_MESSAGES[code] } : null;
}

/** Classify a raw adapter message into an allowlisted code; the text itself is never stored. */
function failureCodeOf(message) {
  const text = typeof message === 'string' ? message : '';
  if (/\b(401|403)\b|unauthori[sz]ed|authentication failed|invalid api key|api key|not logged in|login required|credentials?\b/i.test(text)) return 'auth';
  if (/\binvalid\s+model\b|\bmodel\b[^.\n]{0,40}(not found|unknown|unavailable|unsupported|invalid)|(not found|unknown|unsupported|unavailable)\b[^.\n]{0,20}\bmodel\b|\b404\b/i.test(text)) return 'model';
  if (/spawn|enoent|could not start|failed to start|exited early|app-server failed|app server failed/i.test(text)) return 'startup';
  if (/usage limit|rate limit|quota|budget exceeded|\b429\b/i.test(text)) return 'quota';
  return 'generic';
}

/** The sanitized diagnostic one failed outcome publishes; null when the cockpit owns no code. */
function diagnosticForOutcome(outcome) {
  const value = outcome && typeof outcome === 'object' ? outcome : {};
  const kind = typeof value.kind === 'string' ? value.kind.trim().toLowerCase() : '';
  const status = typeof value.status === 'string' ? value.status.trim().toLowerCase() : '';
  if (value.errorCode === NATIVE_SESSION_MISSING) return diagnosticOf(NATIVE_SESSION_MISSING);
  if (value.errorCode === 'native_sandbox_unavailable') return diagnosticOf('native_sandbox_unavailable');
  if (kind === 'cancelled' || status === 'cancelled') return diagnosticOf('cancelled');
  if (kind === 'timeout' || status === 'timeout') return diagnosticOf('timeout');
  if (kind === 'quota') return diagnosticOf('quota');
  if (kind === 'unavailable') return diagnosticOf('startup');
  // `rawError` is read for classification only and is never copied onto an attempt or the store.
  return diagnosticOf(failureCodeOf(value.rawError !== undefined ? value.rawError : value.error));
}

// The child-chat planner refuses with its own coded error so the planner stays free of
// cockpit imports. The route publishes it as the cockpit's own ChatError instead, so one
// error shape reaches the browser and the status the planner chose (always 400) is kept.
const asChatError = error => (error instanceof ChildChatError
  ? new ChatError(Number(error.status) || 400, error.code, error.message) : error);

module.exports = {
  ChatError, GIT_TRUST_MESSAGES, NATIVE_SESSION_MISSING, diagnosticOf, diagnosticForOutcome, asChatError,
};
