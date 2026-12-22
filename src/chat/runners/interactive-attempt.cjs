'use strict';

const { activityEventOf, recordActivity } = require('../core/activity.cjs');
const { ChatError, NATIVE_SESSION_MISSING } = require('../core/errors.cjs');
const { buildInteraction, trimInteractions } = require('../core/interactions.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { tokensOf } = require('../core/provider-output.cjs');
const { validateSteeringPositions } = require('../core/steering-records.cjs');
const { NativeLink } = require('./native-link.cjs');

const RULE_KINDS = ['prefix', 'directory', 'tool'];

/**
 * The lifecycle of one interactive attempt: its settled flag, the child controller handed to the
 * adapter, the hard deadline, the callbacks the adapter drives, and the single place the outcome
 * is produced. `done` is idempotent, so whichever of result, cancel or timeout lands first wins.
 */
class InteractiveAttempt {
  constructor({ provider, plan, session, turn, entry, signal, nativeSessionId, nativePolicy, sessions, live, timers,
    timeoutMs, resolve }) {
    this.provider = provider;
    this.plan = plan;
    this.session = session;
    this.turn = turn;
    this.entry = entry;
    this.signal = signal;
    this.sessions = sessions;
    this.live = live;
    this.timers = timers;
    this.timeoutMs = timeoutMs;
    this.resolve = resolve;
    this.startedAt = Date.now();
    this.adapter = new AbortController();
    this.settled = false;
    this.deadline = null;
    this.native = new NativeLink({ session, provider, nativePolicy, resumeSessionId: nativeSessionId, sessions,
      isSettled: () => this.settled, isStale: () => this.isStale() });
    for (const name of ['relay', 'done', 'onText', 'onTrajectory', 'onControl', 'onInteraction', 'onSession',
      'reportNative', 'settleResult']) this[name] = this[name].bind(this);
  }

  isStale() { return this.settled || this.adapter.signal.aborted; }

  done(outcome) {
    if (this.settled) return;
    this.settled = true;
    this.timers.clearTimeout(this.deadline);
    this.signal.removeEventListener('abort', this.relay);
    // The adapter's control is bound to this attempt: once the turn settles it can no longer
    // deliver anything, so the registration is dropped rather than left steerable.
    this.live.controls.delete(this.turn.id);
    this.resolve({ ...outcome, nativeSessionId: this.native.current });
  }

  // A streamed partial answer is never replayable: a failed outcome keeps the flag even when the
  // adapter's final text is empty, so the policy can never fall back after any partial output.
  partial() { return !!(this.turn.partialText || this.entry.partial); }

  failed(kind, status = 'error') {
    return { startedAt: this.startedAt, durationMs: Date.now() - this.startedAt, model: this.plan.model,
      responseId: null, usage: null, text: '', partial: this.partial(), status, kind };
  }

  // The child controller is the adapter's only abort source: a cancel settles the turn here too,
  // so an adapter that never observes its signal still cannot hold the session open.
  relay() { this.adapter.abort(); this.done(this.failed('cancelled')); }

  /** Arm the deadline and the cancel relay. Returns false when the turn was already cancelled. */
  begin() {
    // The 30-minute configured minimum is a hard deadline: it aborts the real adapter and settles
    // the turn as a timeout, clearing every pending request instead of leaving one looking alive.
    this.deadline = this.timers.setTimeout(() => {
      this.adapter.abort();
      this.live.cancelInteractions(this.session, this.turn.id);
      this.done(this.failed('timeout', 'timeout'));
    }, this.timeoutMs);
    this.signal.addEventListener('abort', this.relay, { once: true });
    if (this.signal.aborted) this.relay();
    return !this.settled;
  }

  /** The seams the adapter drives; every callback is bound to this attempt. */
  callbacks() {
    return { signal: this.adapter.signal, onText: this.onText, onInteraction: this.onInteraction,
      nativeSessionId: this.native.current || undefined, onSession: this.onSession,
      onTrajectory: this.onTrajectory, onControl: this.onControl };
  }

  /** A rejected adapter and a refused native id both settle the turn as a failure. */
  follow(pending) {
    const failure = () => this.done(this.failed(this.signal.aborted ? 'cancelled' : 'error'));
    Promise.resolve(pending).then(this.settleResult, failure).catch(failure);
  }

  // The adapter's onSession(id) seam. Adapters are told this may be awaited: the id is written to
  // the store before the turn's completed state can rely on it.
  onSession(id) { return this.native.persist(id, { strict: true }); }

  // A result-only id (no onSession call) is recorded the same way and awaited by the caller, so
  // the handle exists only once the store owns it.
  reportNative(id) { return this.native.persist(id, { strict: false }); }

  onText(chunk) {
    if (this.isStale() || typeof chunk !== 'string' || !chunk) return;
    const { turn, entry, session } = this;
    const combined = (turn.partialText || '') + chunk;
    if (combined.length > TEXT_LIMIT) validateSteeringPositions(session, turn.id, null);
    turn.partialText = combined.slice(-TEXT_LIMIT);
    entry.partial = true;
    this.sessions.checkpointProgress();
  }

  /**
   * The adapter's optional `onTrajectory(event)` seam. The adapter already normalizes its own
   * stream, but the cockpit allows nothing through on trust: every event is validated and
   * re-derived from an allowlist before it touches the attempt, and a callback that throws (or
   * is handed a getter that throws) is swallowed here, so observing a turn can never fail it.
   * A late event is ignored exactly like late streamed text: by then the turn has settled and
   * its attempt is already part of the transcript.
   */
  onTrajectory(raw) {
    if (this.isStale()) return;
    try {
      const event = activityEventOf(raw);
      if (event) { recordActivity(this.entry, event); this.sessions.checkpointProgress(); }
    } catch { /* telemetry never fails a turn */ }
  }

  /**
   * The adapter's optional `onControl(control)` seam. A running adapter hands the cockpit a live
   * control object whose `steer({text,id})` delivers one bounded mid-turn message; only a callable
   * steer is stored, and a registration that arrives after the turn settled is refused so a late
   * adapter can never steer a finished turn. The control is held per running turn and dropped when
   * the turn settles.
   */
  onControl(control) {
    if (this.isStale()) return false;
    const steer = control && typeof control.steer === 'function' ? control.steer.bind(control)
      : typeof control === 'function' ? control : null;
    if (typeof steer !== 'function') return false;
    this.live.controls.set(this.turn.id, { steer });
    return true;
  }

  setStatus(status) {
    this.turn.status = status === 'waiting' ? 'waiting_for_user' : 'running';
    this.entry.status = status;
  }

  async onInteraction(request) {
    if (this.adapter.signal.aborted) throw new ChatError(409, 'interaction_cancelled', 'The turn was cancelled.');
    const { session, turn } = this;
    const record = buildInteraction(session.id, turn.id, this.provider, request);
    session.interactions.push(record);
    trimInteractions(session);
    // Persist before publishing: the request stays unreadable until the store owns it, so a
    // detail read can never observe a pending request the disk has not accepted yet.
    this.live.publishing.add(record.id);
    // The waiting state is visible while the turn is genuinely blocked on the user, and the
    // active turn (with a held writer lease) stays exactly as it is.
    this.setStatus('waiting');
    try {
      await this.sessions.save();
    } catch (error) {
      this.live.publishing.delete(record.id);
      session.interactions = session.interactions.filter(candidate => candidate !== record);
      this.setStatus('running');
      throw new ChatError(500, this.sessions.fault() || 'store_unavailable', 'The interactive request could not be persisted.');
    }
    this.live.publishing.delete(record.id);
    try {
      return await this.awaitAnswer(record);
    } finally {
      this.setStatus('running');
    }
  }

  awaitAnswer(record) {
    const { live, session, turn } = this;
    const adapterSignal = this.adapter.signal;
    return new Promise(settleInteraction => {
      const abort = () => { live.waiters.delete(record.id); settleInteraction({ decision: 'cancel' }); };
      const finish = value => { live.waiters.delete(record.id); adapterSignal.removeEventListener('abort', abort); settleInteraction(value); };
      live.waiters.set(record.id, { sessionId: session.id, turnId: turn.id, resolve: finish });
      if (adapterSignal.aborted) abort();
      else adapterSignal.addEventListener('abort', abort, { once: true });
    });
  }

  // Session permission rules the adapter now holds. Bounded, shape-checked and kept on the chat
  // session only (never on native settings), so the next turn hands them back.
  async recordSessionState(output) {
    const { session, provider } = this;
    if (this.settled || !(Array.isArray(output.sessionRules) || typeof output.boundary === 'string')) return;
    if (Array.isArray(output.sessionRules)) {
      const rules = output.sessionRules.filter(rule => rule && typeof rule === 'object'
        && RULE_KINDS.includes(rule.kind)
        && typeof rule.tool === 'string' && rule.tool.length <= 80
        && typeof rule.value === 'string' && rule.value.length <= 400)
        .slice(0, 64).map(rule => ({ tool: rule.tool, kind: rule.kind, value: rule.value }));
      session.permissionRules = { ...(session.permissionRules || {}), [provider]: rules };
    }
    if (typeof output.boundary === 'string') {
      session.boundary = { ...(session.boundary || {}), [provider]: output.boundary.slice(0, 40) };
    }
    try { await this.sessions.save(); } catch { /* advisory; a failed write only forgets them */ }
  }

  outcomeOf(output) {
    const text = typeof output.text === 'string' ? output.text.trim().slice(0, TEXT_LIMIT) : '';
    // Only the adapter's own missing-native code is recognized here; every other value is dropped
    // rather than trusted, so a provider result can never invent a recoverable failure.
    const errorCode = output.errorCode === NATIVE_SESSION_MISSING ? NATIVE_SESSION_MISSING
      : output.error?.code === 'native_sandbox_unavailable' ? 'native_sandbox_unavailable' : null;
    // The raw adapter error rides along for classification only; it is never written to an attempt
    // or the store, so stderr, URLs, paths, prompts and credentials cannot leak through it.
    const rawError = output.error;
    return { startedAt: this.startedAt, durationMs: Date.now() - this.startedAt,
      model: typeof output.model === 'string' && output.model ? output.model : this.plan.model,
      responseId: null, usage: tokensOf(output.usage), text, partial: text.length > 0 || this.partial(),
      ...(typeof output.retryAfterMs === 'number' && Number.isFinite(output.retryAfterMs)
        ? { retryAfterMs: output.retryAfterMs } : {}),
      ...(rawError !== undefined ? { rawError } : {}), ...(errorCode ? { errorCode } : {}) };
  }

  async settleResult(raw) {
    const output = raw && typeof raw === 'object' ? raw : {};
    // The adapter may report the native id only on its result; it is validated and persisted
    // before the completed state can rely on it (a settled turn ignores this, so a late report
    // never reattaches a handle), and an unusable or unpersistable id fails the turn.
    const reported = output.nativeSessionId;
    if (reported !== undefined && reported !== null && !(typeof reported === 'string' && !reported.trim())) {
      await this.reportNative(reported);
    }
    await this.recordSessionState(output);
    const kind = typeof output.kind === 'string' ? output.kind.trim().toLowerCase() : 'ok';
    const outcome = this.outcomeOf(output);
    if (kind === 'quota') return this.done({ ...outcome, status: 'error', kind: 'quota' });
    if (kind === 'rejected') return this.done({ ...outcome, status: 'error', kind: 'rejected' });
    if (kind === 'error') return this.done({ ...outcome, status: 'error', kind: 'error' });
    if (!outcome.text) return this.done({ ...outcome, status: 'error', kind: 'empty' });
    return this.done({ ...outcome, status: 'completed', kind: null });
  }
}

module.exports = { InteractiveAttempt };
