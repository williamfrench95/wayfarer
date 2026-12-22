'use strict';
// STEERING. `onControl(control)` is an opt-in seam published at most once per run, the moment the
// native turn is known started and owns an id: the `turn/started` notification or the `turn/start`
// acknowledgement, whichever the server sends first, so the seam is ready before any item data.
// `control.steer({text,id})` sends one `turn/steer` for that exact live turn (`{threadId,
// input:[{type:"text",text}], expectedTurnId}`) and resolves `{status:"accepted",id,provider:
// "codex",turnId}` only when the acknowledgement names exactly that turn id. It never starts a turn
// or session, never interrupts and never falls back to `turn/start`; a steer after settlement,
// before the id exists, refused by the server (the documented "no active turn"), or acknowledged
// for a missing/other turn rejects explicitly. A session that ends after the steer frame was
// written, or an acknowledgement that is missing or names another turn, is indeterminate because
// delivery may have happened and must never render as accepted. The steer text is never logged or
// echoed.
const { isObject } = require('../../shared/validate.cjs');
const { STEER_ID_CAP, STEER_TEXT_CAP } = require('./limits.cjs');
const { errorMessageOf } = require('./usage-errors.cjs');

function steerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function unavailable(message) {
  return steerError('cockpit_steer_unavailable', message);
}

// The acknowledgement was absent or named another turn: the steer may or may not have landed,
// so this is reported as indeterminate rather than as accepted or as a refusal.
function indeterminate(message) {
  return steerError('cockpit_steer_indeterminate', message);
}

/**
 * Check a steer request against the live thread/turn before anything is written. Returns the
 * trimmed text and optional correlation id, or the refusal to reject with.
 */
function validateSteer(request, identity) {
  // The control seam is only published once an id exists; a steer that still has none is a race
  // against `turn/start` and is refused rather than retried.
  if (!identity.threadId || !identity.turnId) return { error: unavailable('codex turn has not started') };
  const p = isObject(request) ? request : {};
  const text = typeof p.text === 'string' ? p.text.trim() : '';
  if (!text) return { error: unavailable('steer requires non-empty text') };
  if (Buffer.byteLength(text, 'utf8') > STEER_TEXT_CAP) {
    return { error: unavailable(`steer text exceeds the ${STEER_TEXT_CAP} byte bound`) };
  }
  if (p.threadId !== undefined && p.threadId !== null && p.threadId !== identity.threadId) {
    return { error: unavailable('steer targets a thread this session does not own') };
  }
  if (p.expectedTurnId !== undefined && p.expectedTurnId !== null && p.expectedTurnId !== identity.turnId) {
    return { error: unavailable('steer targets a turn this session does not own') };
  }
  // A caller-supplied correlation id is echoed back verbatim, never interpreted, and bounded.
  let id = null;
  if (p.id !== undefined && p.id !== null) {
    if (typeof p.id !== 'string' || p.id.length < 1 || p.id.length > STEER_ID_CAP) {
      return { error: unavailable(`steer id must be a string of at most ${STEER_ID_CAP} characters`) };
    }
    id = p.id;
  }
  return { text, id };
}

/**
 * Publishes the steering seam once per run and serves `turn/steer` for the one live turn.
 */
class SteeringSeam {
  #published = false;

  /**
   * @param {{rpc: object, identity: object, onControl: ?function, isOver: function(): boolean}} deps
   *   `isOver` is true once the session finished, was cancelled or is being torn down.
   */
  constructor({ rpc, identity, onControl, isOver }) {
    this.rpc = rpc;
    this.identity = identity;
    this.onControl = onControl;
    this.isOver = isOver;
  }

  /**
   * Hand the steering seam to the caller exactly once, the moment the native turn owns an id. A
   * throwing or rejecting handler is swallowed: like the telemetry seam, a broken control sink must
   * never fail the turn it was only offered the chance to steer.
   */
  publish() {
    if (this.#published) return;
    this.#published = true;
    if (!this.onControl) return;
    try {
      const value = this.onControl({ steer: request => this.steer(request) });
      if (value && typeof value.then === 'function') value.catch(() => { /* control is opt-in */ });
    } catch { /* control is opt-in */ }
  }

  /**
   * Steer the one turn this session owns: `turn/steer` with the live thread id and the live
   * expected turn id. It never starts a turn, resumes a session, interrupts or replays a failed
   * request; a steer that cannot reach the acknowledged active turn rejects explicitly, and the
   * steer text is never logged, published or echoed into an error.
   */
  steer(request) {
    return new Promise((resolve, reject) => {
      // Settlement first: a turn that finished, was cancelled or is being torn down has no active
      // turn to steer, so a late caller is refused instead of writing an orphan frame.
      if (this.isOver()) {
        reject(unavailable('codex turn is no longer active'));
        return;
      }
      const checked = validateSteer(request, this.identity);
      if (checked.error) {
        reject(checked.error);
        return;
      }
      // Capture the live turn id synchronously: the acknowledgement is only accepted when it names
      // exactly this turn, so a late reply can never be attributed to a different one.
      const expectedTurnId = this.identity.turnId;
      this.rpc.request('turn/steer', {
        threadId: this.identity.threadId,
        input: [{ type: 'text', text: checked.text }],
        expectedTurnId,
      }).then(
        result => settleAcknowledgement(result, expectedTurnId, checked.id, resolve, reject),
        error => reject(steerFailure(error)),
      );
    });
  }
}

/**
 * The documented acknowledgement is the accepted turn id, and it must name exactly the turn
 * the steer targeted. A missing or different id is indeterminate: nothing is claimed either
 * way, so the caller can never render it as accepted.
 */
function settleAcknowledgement(result, expectedTurnId, id, resolve, reject) {
  const acknowledged = isObject(result) && typeof result.turnId === 'string' ? result.turnId : null;
  if (acknowledged !== expectedTurnId) {
    reject(indeterminate(acknowledged === null
      ? 'codex app-server returned no turn id for the steer'
      : `codex app-server acknowledged a different turn (${acknowledged}) than the steer targeted`));
    return;
  }
  resolve({ status: 'accepted', id, provider: 'codex', turnId: acknowledged });
}

/**
 * A lifecycle rejection means the session ended after the steer frame was written; the
 * native side may already have delivered it, so this is indeterminate. A native refusal (for
 * example the documented "no active turn") is an explicit pre-delivery refusal and keeps
 * the unavailable code. Either way this is a plain rejection with no retry, no interrupt and
 * no automatic `turn/start` fallback.
 */
function steerFailure(error) {
  if (error && error.lifecycle === true) {
    return indeterminate('codex steer outcome is indeterminate: the session ended after the steer was written');
  }
  return unavailable(`codex app-server refused the steer: ${errorMessageOf(error)}`);
}

module.exports = {
  SteeringSeam,
};
