'use strict';
// Live streaming input for active-run steering: the SDK prompt iterable that
// starts with the original prompt and admits further user messages mid-run.

/** A bounded, code-carrying rejection for the steering control. */
function steerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * A live SDK streaming-input iterable with mid-run admission.
 *
 * The SDK accepts `AsyncIterable<SDKUserMessage>` as its prompt. This stream
 * starts with the caller's original prompt and stays open while the run is
 * active so `control.steer` can add one more user message to the *same* session
 * on the *same* native stream — no interrupt, no restart and no second
 * `query()`. Messages are never dropped on the adapter side: a message is only
 * ever in this queue (visible as `pendingCount`, which blocks the drain) or in
 * the SDK's own native queue after `next()` took it.
 *
 * `admit()` is deliberately synchronous so the turn's drain decision and a
 * concurrent steer can never interleave: a steer either lands in the queue
 * before the drain check reads it, or it is refused because the input is closed.
 * It answers `'queued'` for both an already-pending pull and a held message:
 * resolving this iterable's `next()` is not a CLI acknowledgment, so the
 * adapter never upgrades the status. It could not honestly answer `'accepted'`
 * without a native user-message replay/UUID ack. `null` means the stream is
 * closed; the caller must refuse the steer.
 *
 * `close()` is idempotent and resolves a parked pull with `done: true` so the
 * SDK's input pump finishes instead of parking the turn forever.
 */
function steeringInput(initialText, getSessionId) {
  const queue = [];
  let pendingPull = null;
  let closed = false;
  let admitted = 0;
  let steeredPending = 0;
  const userMessage = text => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: typeof getSessionId === 'function' ? (getSessionId() || '') : '',
  });
  const iterable = {
    [Symbol.asyncIterator]() { return iterable; },
    next() {
      if (closed) return Promise.resolve({ done: true, value: undefined });
      if (queue.length) {
        const entry = queue.shift();
        if (entry.steered) steeredPending -= 1;
        admitted += 1;
        return Promise.resolve({ done: false, value: entry.message });
      }
      return new Promise(resolve => { pendingPull = resolve; });
    },
    return() {
      closed = true;
      const settle = pendingPull;
      pendingPull = null;
      if (settle) settle({ done: true, value: undefined });
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  queue.push({ message: userMessage(initialText), steered: false });
  return {
    iterable,
    /** Messages the native pump has pulled (a real admission on the SDK side). */
    get admitted() { return admitted; },
    /** Messages admitted here that the native pump has not pulled yet. */
    get pendingCount() { return queue.length; },
    /**
     * Steered messages the adapter still holds because the SDK input pump never
     * pulled them. A non-zero value at the end of the run means a mid-run
     * message was admitted but the stream ended before the SDK read it; the turn
     * reports that instead of pretending the message landed.
     */
    get steeredPending() { return steeredPending; },
    isClosed: () => closed,
    admit(text) {
      if (closed) return null;
      const message = userMessage(text);
      if (pendingPull) {
        const settle = pendingPull;
        pendingPull = null;
        admitted += 1;
        settle({ done: false, value: message });
        // Handing the message to a pending pull is not an acknowledgment: the
        // SDK may not have written it to the CLI's stdin yet. Stay honest.
        return 'queued';
      }
      queue.push({ message, steered: true });
      steeredPending += 1;
      return 'queued';
    },
    close() { return iterable.return(); },
  };
}

module.exports = { steerError, steeringInput };
