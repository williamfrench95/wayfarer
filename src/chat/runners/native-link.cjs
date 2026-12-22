'use strict';

const { ChatError } = require('../core/errors.cjs');
const { NATIVE_POLICY_RE, nativeHandleOf, nativeIdOf } = require('../core/native-handles.cjs');

/**
 * The provider-native handle one interactive attempt owns: the resumed id (if any) plus whatever
 * the adapter announces. Every outcome carries `current`, so the caller can advance the watermark
 * after a genuine success or drop the handle after any other outcome.
 */
class NativeLink {
  constructor({ session, provider, nativePolicy, resumeSessionId, sessions, isSettled, isStale }) {
    this.session = session;
    this.provider = provider;
    this.nativePolicy = nativePolicy;
    this.sessions = sessions;
    this.isSettled = isSettled;
    // Settled, or the adapter's controller already aborted.
    this.isStale = isStale;
    // The id this attempt asked to resume: a resumed attempt must stay on it, so a different id
    // reported by the adapter is refused instead of being persisted as a silent fork.
    this.resumeId = nativeIdOf(resumeSessionId);
    this.current = this.resumeId;
  }

  // Plan a handle change without touching the session yet, so a failed store write (or a turn
  // that settles under the callback) can be rolled back exactly.
  plan(id) {
    const bounded = nativeIdOf(id);
    // A reported id that is present but unusable, and a resume that comes back under a different
    // id, are contract violations: an unusable or silently forked handle is never persisted.
    if (!bounded) throw new ChatError(502, 'native_id_invalid', 'The adapter reported an invalid native session id.');
    if (this.resumeId && bounded !== this.resumeId) {
      throw new ChatError(502, 'native_session_mismatch',
        'The adapter reported a different native session than the one this turn resumed.');
    }
    const { session, provider, nativePolicy } = this;
    const current = session.nativeSessions && typeof session.nativeSessions === 'object' ? session.nativeSessions : {};
    const previous = nativeHandleOf(current[provider]);
    if (previous && previous.id === bounded) return { record: current[provider], previous, changed: false };
    return { record: { id: bounded, lastMessageId: previous ? previous.lastMessageId : null, updatedAt: Date.now(),
      ...(typeof nativePolicy === 'string' && NATIVE_POLICY_RE.test(nativePolicy) ? { policy: nativePolicy } : {}) },
      previous, changed: true };
  }

  install(planned) {
    const { session, provider } = this;
    session.nativeSessions = session.nativeSessions && typeof session.nativeSessions === 'object' ? session.nativeSessions : {};
    session.nativeSessions[provider] = planned.record;
    this.current = planned.record.id;
  }

  /**
   * Undo a planned change before the attempt could run: exactly the handle the session had is
   * restored, so a store fault that stopped the run leaves nothing behind. The caller invalidates
   * the handle itself if the turn ultimately fails.
   */
  rollback(planned) {
    const { session, provider } = this;
    if (session.nativeSessions && session.nativeSessions[provider] === planned.record) {
      if (planned.previous) session.nativeSessions[provider] = planned.previous;
      else delete session.nativeSessions[provider];
    }
    if (this.current === planned.record.id) this.current = planned.previous ? planned.previous.id : null;
  }

  /**
   * Drop a handle this attempt just installed after the turn already settled. The pre-attempt
   * handle is never restored here: a settled turn leaves the provider's thread in an unknown
   * position, and reattaching an older link would resume a thread no controller is driving.
   */
  drop(planned) {
    const { session, provider } = this;
    if (session.nativeSessions && session.nativeSessions[provider] === planned.record
      && planned.changed === true) delete session.nativeSessions[provider];
    if (this.current === planned.record.id) this.current = null;
  }

  /**
   * Record an id the adapter reported, and return it once the store owns it. A write that fails
   * rolls the handle back and throws, so the turn fails instead of spending a run whose native
   * link would be lost. A write that resolves after the turn settled drops the new handle (never
   * swapping back to an older one) and persists the drop, so memory and disk still agree.
   *
   * `strict` is the onSession seam: a settled turn throws native_id_stale rather than reattaching a
   * handle, because the provider's thread state is unknown by then. The result-only report
   * (not strict) just returns null for a settled turn.
   */
  async persist(id, { strict }) {
    if (strict) {
      if (this.isStale()) {
        throw new ChatError(409, 'native_id_stale', 'The turn settled before its native session id could be recorded.');
      }
    } else if (this.isSettled()) return null;
    const planned = this.plan(id);
    if (!planned.changed) { this.current = planned.record.id; return planned.record.id; }
    this.install(planned);
    try {
      await this.sessions.save();
    } catch (error) {
      this.rollback(planned);
      this.sessions.lastError = error;
      throw new ChatError(500, this.sessions.fault() || 'store_unavailable', 'The native session id could not be persisted.');
    }
    if (this.isStale()) {
      this.drop(planned);
      try { await this.sessions.save(); } catch (error) { this.sessions.lastError = error; }
      if (!strict) return null;
      throw new ChatError(409, 'native_id_stale', 'The turn settled while its native session id was being recorded.');
    }
    return planned.record.id;
  }
}

module.exports = { NativeLink };
