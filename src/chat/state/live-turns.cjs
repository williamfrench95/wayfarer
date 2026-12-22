'use strict';

/**
 * Everything that exists only while turns run: the turns themselves, the processes and controllers
 * they own, the requests they wait on, and the chains that serialize competing requests. None of it
 * is persisted, and all of it is empty again once the chat is closed.
 */
class LiveTurns {
  running = new Set();      // turns
  children = new Set();     // provider processes
  owned = new Set();        // the subset this process spawned itself, killed as a whole tree
  aborts = new Set();       // AbortControllers of running adapters
  turnAbort = new Map();    // turnId -> { controller, stop }
  waiters = new Map();      // interactionId -> { sessionId, turnId, resolve }
  publishing = new Set();   // interactionIds the store has not accepted yet
  // Live control objects registered by running interactive adapters (turnId -> {steer}), and the
  // per-turn delivery chain that serializes concurrent steering requests for one turn.
  controls = new Map();
  steerChains = new Map();
  // Serializes the sends that share one clientRequestId, so a duplicate waits for the first
  // receipt to persist instead of racing it into a second provider turn.
  requestLock = new Map();
  closing = false;

  /** Clear a turn's pending requests honestly: the provider is told the user cancelled. */
  cancelInteractions(session, turnId) {
    let changed = false;
    for (const interaction of session.interactions || []) {
      if (interaction.turnId !== turnId || interaction.status !== 'pending') continue;
      interaction.status = 'cancelled';
      interaction.answer = { decision: 'cancel' };
      interaction.resolvedAt = Date.now();
      const waiter = this.waiters.get(interaction.id);
      if (waiter) waiter.resolve({ decision: 'cancel' });
      changed = true;
    }
    return changed;
  }

  /**
   * Serialize the sends that share one clientRequestId: a duplicate waits for the first send to
   * persist its receipt (or fail) instead of racing it into a second, phantom-accepted turn.
   * Distinct ids never share a lock, so different sends still run concurrently under the busy gate.
   */
  withRequestLock(key, task) {
    const previous = this.requestLock.get(key) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => {}, () => {});
    this.requestLock.set(key, tail);
    tail.then(() => { if (this.requestLock.get(key) === tail) this.requestLock.delete(key); });
    return run;
  }

  /** Serialize steering requests per turn so a later request never overtakes an in-flight one. */
  withSteerLock(turnId, task) {
    const previous = this.steerChains.get(turnId) || Promise.resolve();
    const next = previous.then(task, task);
    this.steerChains.set(turnId, next.then(() => {}, () => {}));
    return next;
  }

  /** Stop every process and adapter, and release every waiter: nothing can answer after shutdown. */
  stopAll(teardown) {
    for (const child of [...this.children]) teardown.kill(child, this.owned.has(child));
    this.children.clear();
    this.owned.clear();
    for (const controller of [...this.aborts]) {
      try { controller.abort(); } catch { /* the adapter already settled */ }
    }
    this.aborts.clear();
    for (const waiter of [...this.waiters.values()]) waiter.resolve({ decision: 'cancel' });
    this.waiters.clear();
    this.turnAbort.clear();
  }
}

module.exports = { LiveTurns };
