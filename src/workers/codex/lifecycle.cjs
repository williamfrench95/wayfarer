'use strict';
// LIFECYCLE. The default deadline is 30 minutes (hard cap 120). Cancellation
// sends `turn/interrupt` for the owned thread/turn, waits a short grace, then
// tears down exactly the process tree this adapter started (`taskkill /pid` on
// Windows) - never a name-based or global kill. stdout/stderr are drained and
// bounded; nothing is logged and the prompt is never echoed.
//
// SETTLEMENT. Every in-flight RPC is settled by the same event that ends the
// session: a spawn error, an early exit, the deadline, a cancellation and
// teardown all reject the pending `initialize` / `thread/start` / `turn/start`
// promises. Without that, a startup failure would leave `await request(...)`
// unresolved forever; with nothing else left on the event loop the process then
// exited with no result at all (exit 0, no output), which is exactly the
// failure this settlement exists to prevent. The deadline and interrupt-grace
// timers are cleared by `finish`, so both stay ref'd instead of unref'd: they
// are the only completions for a silent server. Lifecycle rejections are tagged
// (`error.lifecycle`), so `result()` reports the session-level reason (spawn
// failure, early exit, timeout, cancel) instead of the transport wording.
const { INTERRUPT_GRACE_MS } = require('./limits.cjs');

/**
 * Owns how one session ends: the deadline, cancellation, the single `finish` that publishes the
 * terminal outcome, and the teardown that follows. Flags are public for the result builder and the
 * collaborators that must refuse work once the session is over.
 */
class SessionLifecycle {
  finished = false;
  cancelled = false;
  cancelReason = null;
  timedOut = false;
  closed = false;
  // The most specific transport failure (spawn error, early exit, oversized frame), if any.
  childFailed = null;
  // Resolves once with the terminal outcome handed to `finish`.
  outcome;
  #resolveOutcome;
  #deadlineTimer = null;
  #interruptTimer = null;
  #removeAbort = null;
  #interruptSent = false;

  /**
   * @param {{signal: ?AbortSignal, timeoutMs: number, identity: object, settlePending: function(): void,
   *   sendInterrupt: function(object): void, terminateProcess: function(): Promise<void>}} deps
   *   `settlePending` rejects every in-flight RPC; `sendInterrupt` posts `turn/interrupt`.
   */
  constructor({ signal, timeoutMs, identity, settlePending, sendInterrupt, terminateProcess }) {
    this.signal = signal;
    this.timeoutMs = timeoutMs;
    this.identity = identity;
    this.settlePending = settlePending;
    this.sendInterrupt = sendInterrupt;
    this.terminateProcess = terminateProcess;
    this.outcome = new Promise(resolve => { this.#resolveOutcome = resolve; });
  }

  /** A finished or cancelled session can never answer a new request. */
  get isOver() {
    return this.finished || this.cancelled;
  }

  /**
   * The most specific session-level reason known right now. Used for the
   * lifecycle rejections, which `result()` then maps onto its own vocabulary.
   */
  failureReason() {
    if (this.childFailed) return this.childFailed;
    if (this.timedOut) return `codex app-server timed out after ${this.timeoutMs} ms`;
    if (this.cancelled) return this.cancelReason || 'cancelled';
    return 'codex app-server session ended before the request completed';
  }

  /**
   * The deadline stays ref'd on purpose: it is the only thing that settles a
   * silent server, and `finish`/`teardown` always clear it. An unref'd
   * deadline can be skipped entirely by a process that has nothing else on
   * the event loop, which is how a startup failure used to exit with no
   * result at all (exit 0, no output).
   */
  startDeadline() {
    this.#deadlineTimer = setTimeout(() => {
      this.timedOut = true;
      this.finish({ status: 'failed', error: null });
    }, this.timeoutMs);
  }

  /** The abort hook is installed before the process exists, so an already-aborted signal settles the session. */
  bindAbort() {
    const signal = this.signal;
    if (!signal || typeof signal.addEventListener !== 'function') return;
    if (signal.aborted) {
      this.cancel('aborted');
      return;
    }
    const onAbort = () => this.cancel('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
    this.#removeAbort = () => signal.removeEventListener('abort', onAbort);
  }

  /** Record a transport failure and end the session with it. */
  fail(reason) {
    this.childFailed = reason;
    this.finish({ status: 'failed', error: null });
  }

  finish(outcome) {
    if (this.finished) return;
    this.finished = true;
    this.#clearTimers();
    // The session cannot answer anything after this point, so the in-flight RPCs
    // are settled before the terminal outcome is published.
    this.settlePending();
    this.#resolveOutcome(outcome);
  }

  cancel(reason) {
    if (this.cancelled || this.finished) return;
    this.cancelled = true;
    this.cancelReason = reason;
    // Only a session that already owns a thread *and* a turn has something to
    // interrupt. Before that nothing can report back, so the startup RPCs are
    // settled and the session finishes now instead of parking the caller on an
    // unref'd grace timer that would never get the chance to fire.
    const owned = this.identity.ownsTurn;
    this.interrupt();
    if (!owned) {
      this.finish({ status: 'interrupted', error: null, cancelled: true });
      return;
    }
    this.settlePending();
    // Also ref'd: this grace timer is the only completion path for a cancelled
    // turn whose server never reports back. `finish` clears it.
    this.#interruptTimer = setTimeout(() => {
      this.finish({ status: 'interrupted', error: null, cancelled: true });
    }, INTERRUPT_GRACE_MS);
  }

  /** Send `turn/interrupt` at most once, and only for a thread/turn this session owns. */
  interrupt() {
    if (this.#interruptSent || !this.identity.ownsTurn) return;
    this.#interruptSent = true;
    this.sendInterrupt({ threadId: this.identity.threadId, turnId: this.identity.turnId });
  }

  async teardown() {
    if (this.closed) return;
    this.closed = true;
    this.#clearTimers();
    if (this.#removeAbort) this.#removeAbort();
    this.settlePending();
    await this.terminateProcess();
  }

  #clearTimers() {
    if (this.#deadlineTimer) clearTimeout(this.#deadlineTimer);
    if (this.#interruptTimer) clearTimeout(this.#interruptTimer);
  }
}

module.exports = {
  SessionLifecycle,
};
