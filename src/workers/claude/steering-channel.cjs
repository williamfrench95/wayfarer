'use strict';
// Active-run steering. Without `onControl` the prompt stays the plain string
// the SDK has always received. With it the prompt becomes a live streaming
// input: one initial user message, then whatever `control.steer` admits while
// the run is live. The channel retires the control as soon as the run stops
// owning the stream, so a caller can never steer a finished run.
//
// The turn still settles on the SDK's own `result` and end-of-stream messages,
// never on a write. `steer` resolves `{status:'queued', id, provider:'claude'}`:
// `queued` means the adapter admitted the message into the live stream, which
// is all it can prove. `accepted` needs a native user-message replay/UUID
// acknowledgment this adapter has no source for, so it is never returned.

const { isObject } = require('../../shared/validate.cjs');
const { STEER_ID_LIMIT, STEER_TEXT_LIMIT } = require('./limits.cjs');
const { steerError, steeringInput } = require('./steering-input.cjs');
const NOT_ACTIVE = 'The Claude run is no longer accepting steering messages.';

/** Validate a steer request; resolves its normalized text and id, or throws a coded error. */
function validatedSteer(request) {
  const text = typeof request?.text === 'string' ? request.text : null;
  const id = typeof request?.id === 'string' ? request.id.trim() : '';
  if (text === null || !text.trim()) {
    throw steerError('invalid_steer_text', 'A steering message requires a non-empty string text.');
  }
  if (text.length > STEER_TEXT_LIMIT) {
    throw steerError('steer_text_too_large', `The steering text exceeds ${STEER_TEXT_LIMIT} characters.`);
  }
  if (!id) throw steerError('invalid_steer_id', 'A steering message requires a non-empty string id.');
  if (id.length > STEER_ID_LIMIT) {
    throw steerError('invalid_steer_id', `The steering id exceeds ${STEER_ID_LIMIT} characters.`);
  }
  return { text, id };
}

class SteeringChannel {
  #stream;
  #active = true;

  constructor({ prompt, session }) {
    this.#stream = steeringInput(prompt, () => session?.id || session?.requested || '');
    this.control = Object.freeze({
      provider: 'claude',
      steer: request => this.#steer(request),
    });
  }

  /** The prompt iterable handed to the SDK in place of the string prompt. */
  get input() { return this.#stream.iterable; }

  /** Steered messages the SDK input pump never pulled; non-zero means one was lost. */
  get undeliveredCount() { return this.#stream.steeredPending; }

  #steer(request) {
    let steer;
    try {
      steer = validatedSteer(request);
    } catch (error) {
      return Promise.reject(error);
    }
    // Retired run: the native stream may already be closed, in which case a
    // message would park forever behind a pump that will never pull again.
    if (!this.#active || this.#stream.isClosed()) return Promise.reject(steerError('run_not_active', NOT_ACTIVE));
    const status = this.#stream.admit(steer.text);
    if (!status) return Promise.reject(steerError('run_not_active', NOT_ACTIVE));
    return Promise.resolve({ status, id: steer.id, provider: 'claude' });
  }

  /**
   * Bounded logical drain, driven only by the SDK's own messages.
   *
   * The SDK is free to merge several queued user messages into a single
   * `result`, so requiring one result per admitted message would hang on a
   * merged round. It is equally free to open a separate round for a message
   * admitted while another round was in flight, so closing on the first
   * result would strand it. The rule that survives both is: once a result
   * has been observed and nothing is left waiting for the native input pump,
   * stop admitting new messages. Messages already handed to the pump stay in
   * the SDK's own native queue and still produce their own stream messages,
   * which the run keeps reading until the SDK ends the stream.
   */
  async closeAfterResult(message) {
    const stream = this.#stream;
    if (!stream.isClosed() && isObject(message) && message.type === 'result' && stream.pendingCount === 0) {
      await stream.close();
    }
  }

  /** Retire the control: a later `steer` is refused rather than parked behind a closed pump. */
  retire() {
    this.#active = false;
  }

  async close() {
    await this.#stream.close();
  }
}

module.exports = { SteeringChannel };
