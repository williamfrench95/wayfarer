'use strict';
const { NATIVE_SESSION_MISSING_CODE } = require('./protocol.cjs');
const { errorMessageOf, isQuotaError, isQuotaMessage } = require('./usage-errors.cjs');

/** A genuine transport/protocol throw keeps its own message, quota tag and the missing-native code. */
function thrownResult(base, thrown) {
  const message = thrown.message || String(thrown);
  // The missing-native code travels only with the one thrown error that owns it; any other
  // thrown error (and every lifecycle/session failure) reports no machine-readable code.
  const errorCode = thrown.errorCode === NATIVE_SESSION_MISSING_CODE ? NATIVE_SESSION_MISSING_CODE : null;
  return { ...base, kind: isQuotaMessage(message) ? 'quota' : 'error',
    ...(errorCode ? { errorCode } : {}), error: message };
}

function failedTurnResult(base, outcome, facts) {
  const info = (outcome.error && outcome.error.codexErrorInfo) || null;
  const message = errorMessageOf(outcome.error) || facts.lastError?.message || facts.childFailed || 'codex turn failed';
  const quota = isQuotaError(info, message)
    || (!info && facts.lastError && isQuotaError(facts.lastError.info, facts.lastError.message));
  return { ...base, kind: quota ? 'quota' : 'error', error: message };
}

/**
 * Map how the session ended onto the adapter's result shape. The durable native handle travels
 * with every outcome shape, so the caller can keep or drop it without a second protocol read.
 *
 * @param {?object} outcome the terminal outcome from `finish`, or `{thrown}` for a throw
 * @param {object} facts the session's own observations at settlement time
 */
function buildResult(outcome, facts) {
  const base = { text: facts.text, model: facts.model, usage: facts.usage,
    nativeSessionId: facts.nativeSessionId, kind: 'ok' };
  const thrown = outcome && outcome.thrown ? outcome.thrown : null;
  // A lifecycle rejection instead falls through to the session-level reason
  // below, which is the more specific and more actionable report.
  if (thrown && thrown.lifecycle !== true) return thrownResult(base, thrown);
  if (facts.childFailed) return { ...base, kind: 'error', error: facts.childFailed };
  if (facts.timedOut) {
    return { ...base, kind: 'error', error: `codex app-server timed out after ${facts.timeoutMs} ms` };
  }
  if (facts.cancelled || (outcome && outcome.cancelled) || (outcome && outcome.status === 'interrupted')) {
    return { ...base, kind: 'rejected', error: facts.cancelReason || 'cancelled' };
  }
  if (outcome && outcome.status === 'failed') return failedTurnResult(base, outcome, facts);
  // A lifecycle abort that no flag explains is still a structured error.
  if (thrown) return { ...base, kind: 'error', error: thrown.message || String(thrown) };
  if (facts.truncated) return { ...base, kind: 'ok', error: 'text truncated at the bounded buffer size' };
  return base;
}

module.exports = {
  buildResult,
};
