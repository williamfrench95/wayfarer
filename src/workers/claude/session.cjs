'use strict';
// Native Claude session identity: the resumable-UUID check and first-wins
// capture of the id the CLI reports.

const { ERROR_LIMIT } = require('./limits.cjs');
const { cleanText } = require('./text.cjs');

// A resumed session id must be a UUID; anything else is ignored rather than
// handed to the SDK's `resume` option.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_LIMIT = 64;

/**
 * Normalize a native Claude session id, or null when it cannot be reused.
 *
 * Only a UUID is accepted: the SDK's `resume`/`sessionId` options require one,
 * so a malformed caller value is dropped instead of failing the run. The CLI's
 * own `session_id` field is normalized the same way so a hostile/odd echo can
 * never leak an oversized or control-character string into a result.
 */
function normalizeSessionId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SESSION_ID_LIMIT) return null;
  return SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * First-wins native session capture. When the callback is configured it is
 * awaited with the id string before any text delivery that follows, so an
 * async backend can persist the handle inside the turn rather than racing it.
 * The optional second argument carries non-essential metadata. A callback
 * failure is deliberately not swallowed: `state.error` is set and the error
 * is rethrown so the turn fails loudly toward retry instead of reporting
 * success and dropping a usable session.
 */
async function captureSession(state, rawId, onSession) {
  const session = state.session;
  if (!session) return;
  const nativeSessionId = normalizeSessionId(rawId);
  if (!nativeSessionId) return;
  if (session.requested && nativeSessionId !== session.requested) {
    // A resume that comes back under a different id has forked the
    // conversation. The backend's stored handle would go stale, so this is a
    // hard failure rather than a silently accepted new session.
    const failure = new Error(
      `Claude resumed session ${session.requested} but reported a different session id ${nativeSessionId}.`,
    );
    failure.code = 'session_mismatch';
    state.error = failure.message;
    throw failure;
  }
  // Same id across init/result is expected; only notify once.
  if (session.notified) return;
  session.id = nativeSessionId;
  session.notified = true;
  if (!onSession) return;
  try {
    await onSession(nativeSessionId, { isNewSession: !session.requested });
  } catch (error) {
    const failure = new Error(cleanText(error?.message || error || 'The onSession callback failed.', ERROR_LIMIT));
    failure.code = 'session_callback_failed';
    state.error = failure.message;
    throw failure;
  }
}

module.exports = { SESSION_ID_LIMIT, captureSession, normalizeSessionId };
