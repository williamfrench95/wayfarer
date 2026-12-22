'use strict';
// Round trips to the cockpit's `onInteraction` handler (approvals and
// questions). The broker tracks every pending request so a cancelled run
// settles them all, publishes the waiting/running trajectory phases around a
// human answer, and remembers the one failure that must reject the turn. The
// trajectory events never carry the question text or the answer.

const { cleanText } = require('./text.cjs');

/** The SDK's own id for a request, in any of the spellings it has used. */
function nativeIdFor(context) {
  const value = context?.requestId ?? context?.request_id
    ?? context?.toolUseId ?? context?.toolUseID ?? context?.tool_use_id ?? context?.id;
  return typeof value === 'string' && value ? value : null;
}

class InteractionBroker {
  #onInteraction;
  #cancellation;
  #state;
  #pending = new Set();
  #failure = null;

  constructor({ onInteraction, cancellation, state }) {
    this.#onInteraction = onInteraction;
    this.#cancellation = cancellation;
    this.#state = state;
    cancellation.onCancel(() => this.#cancelPending());
  }

  /** The error that will reject the turn, or null. */
  get failure() { return this.#failure; }

  recordFailure(error) {
    this.#failure = error;
  }

  /**
   * Ask the human. The run is blocked on the answer, so publish the wait and
   * then the resumption. Resolves `{ cancel }`, `{ error }` or `{ value }`.
   */
  ask(payload, signal) {
    const state = this.#state;
    state.trajectory.event('waiting', { model: state.model });
    return this.#request(payload, signal).then(interaction => {
      state.trajectory.event('running', { model: state.model });
      return interaction;
    });
  }

  #cancelPending() {
    for (const entry of [...this.#pending]) entry.cancel();
  }

  #request(payload, signal) {
    return new Promise(resolve => {
      if (this.#cancellation.cancelled || signal?.aborted) {
        resolve({ cancel: true });
        return;
      }
      if (!this.#onInteraction) {
        resolve({ error: { code: 'interaction_unavailable', message: 'No cockpit interaction handler is configured.' } });
        return;
      }
      let settled = false;
      const dispose = () => signal?.removeEventListener('abort', entry.cancel);
      const settle = result => {
        settled = true;
        this.#pending.delete(entry);
        dispose();
        resolve(result);
      };
      const entry = {
        cancel: () => {
          if (settled) return;
          settle({ cancel: true });
        },
      };
      this.#pending.add(entry);
      signal?.addEventListener('abort', entry.cancel, { once: true });
      if (signal?.aborted) { entry.cancel(); return; }
      Promise.resolve()
        .then(() => settled ? undefined : this.#onInteraction(payload))
        .then(
          value => { if (!settled) settle({ value }); },
          error => {
            if (settled) return;
            settle({ error: { code: 'interaction_failed', message: cleanText(error?.message || error || 'Cockpit interaction failed.') } });
          },
        );
    });
  }
}

module.exports = { InteractionBroker, nativeIdFor };
