'use strict';
// One owner for "this run was cancelled": the SDK AbortController, the
// caller's abort signal and the hooks that must fire when the run is cancelled
// (pending interactions). `abort()` is idempotent and always flips the flag
// first, then aborts the SDK controller, then runs the hooks in registration
// order, so anything the hooks or the SDK observe already sees a cancelled run.

class RunCancellation {
  #controller = new AbortController();
  #externalSignal;
  #cancelled = false;
  #hooks = [];
  #onExternalAbort = () => this.abort();

  constructor({ externalSignal }) {
    this.#externalSignal = externalSignal;
  }

  get controller() { return this.#controller; }

  get cancelled() { return this.#cancelled; }

  /** True when the caller's own signal has already aborted. */
  get externalAborted() { return this.#externalSignal?.aborted === true; }

  onCancel(hook) {
    this.#hooks.push(hook);
  }

  abort() {
    if (this.#cancelled) return;
    this.#cancelled = true;
    try { this.#controller.abort(); } catch { /* already aborted */ }
    for (const hook of this.#hooks) hook();
  }

  /** Start following the caller's signal. */
  attach() {
    if (this.#externalSignal) this.#externalSignal.addEventListener('abort', this.#onExternalAbort, { once: true });
  }

  /** Stop following the caller's signal; safe to call on every exit path. */
  detach() {
    this.#externalSignal?.removeEventListener('abort', this.#onExternalAbort);
  }
}

module.exports = { RunCancellation };
