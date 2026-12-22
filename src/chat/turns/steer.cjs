'use strict';

const crypto = require('node:crypto');
const { ChatError } = require('../core/errors.cjs');
const { MESSAGE_LIMIT, STEER_QUEUE_LIMIT, STEER_TEXT_LIMIT } = require('../core/limits.cjs');
const { publicSteering } = require('../core/session-views.cjs');
const {
  STEER_ID_RE, STEER_REFUSAL_CODES, steeringAnchorOf, steeringPrefixHash, trimSteerings,
} = require('../core/steering-records.cjs');
const { isUuid, textOf } = require('../core/values.cjs');

function parseRequest(body) {
  const unknown = Object.keys(body).find(field => field !== 'text' && field !== 'id' && field !== 'expectedTurnId');
  if (unknown) throw new ChatError(400, 'fields_invalid', `Unsupported steering field: ${unknown.slice(0, 40)}.`);
  const rawText = typeof body.text === 'string' ? body.text : '';
  if (rawText.trim().length > STEER_TEXT_LIMIT) {
    throw new ChatError(413, 'steer_text_too_large', `Steering text exceeds ${STEER_TEXT_LIMIT} characters.`);
  }
  const text = textOf(body.text, STEER_TEXT_LIMIT);
  if (!text) throw new ChatError(400, 'steer_text_required', 'A non-empty text field is required.');
  if (typeof body.id !== 'string' || !STEER_ID_RE.test(body.id)) {
    throw new ChatError(400, 'steer_id_invalid', 'A bounded id of 1 to 128 token characters is required.');
  }
  if (!isUuid(body.expectedTurnId)) throw new ChatError(400, 'steer_turn_invalid', 'expectedTurnId must be a turn UUID.');
  return { text, id: body.id, expectedTurnId: body.expectedTurnId };
}

// Idempotency is checked before the live-turn checks: a duplicate of a steering that already
// happened returns the durable receipt even after its turn settled.
function replayReceipt(session, receipts, { id, text, expectedTurnId }) {
  const existing = receipts.find(record => record.id === id);
  if (!existing) return null;
  if (existing.text !== text) throw new ChatError(409, 'steer_conflict', 'This steering id already carries different text.');
  if (existing.turnId !== expectedTurnId) throw new ChatError(409, 'steer_conflict', 'This steering id belongs to a different turn.');
  return { status: 200, body: { sessionId: session.id, turnId: existing.turnId, steering: publicSteering(existing) } };
}

/** Throws unless the named turn is the live, unparked, steer-capable turn with queue room left. */
function assertSteerable(session, receipts, controls, expectedTurnId) {
  // A handed-off chat has no dashboard-owned turn to steer, whatever the caller claims.
  if (session.nativeControl === 'external') {
    throw new ChatError(409, 'native_external', 'This chat is handed off for external use; reclaim it before steering.');
  }
  const turn = session.activeTurn;
  if (!turn) throw new ChatError(409, 'chat_idle', 'This session has no active turn to steer.');
  if (turn.id !== expectedTurnId) {
    throw new ChatError(409, 'steer_turn_mismatch', 'The active turn is not the turn this request names.');
  }
  // A turn parked on a structured question or approval is never steered: the provider is waiting
  // for an answer, and a mid-turn message could deadlock the request it is blocked on.
  const waiting = turn.status === 'waiting_for_user'
    || (session.interactions || []).some(entry => entry.turnId === turn.id && entry.status === 'pending');
  if (waiting) throw new ChatError(409, 'steer_waiting_user', 'Answer the pending question or approval before steering this turn.');
  const control = controls.get(turn.id);
  if (!control || typeof control.steer !== 'function') {
    throw new ChatError(409, 'steer_unavailable', 'This turn cannot be steered.');
  }
  const inFlight = receipts.filter(record => record.turnId === turn.id
    && (record.status === 'pending' || record.status === 'queued')).length;
  if (inFlight >= STEER_QUEUE_LIMIT) {
    throw new ChatError(409, 'steer_full', `At most ${STEER_QUEUE_LIMIT} steering messages may be in flight for one turn.`);
  }
  return { turn, control };
}

function buildPending(turn, id, text, now) {
  const message = { id: crypto.randomUUID(), role: 'user', content: text, createdAt: now,
    provider: null, model: null, trajectory: [],
    steering: { id, turnId: turn.id, status: 'pending', provider: turn.provider || null,
      assistantOffset: (turn.partialText || '').length,
      assistantPrefixHash: steeringPrefixHash(turn.partialText || '') } };
  const record = { id, turnId: turn.id, provider: turn.provider || null, text, status: 'pending',
    createdAt: now, deliveredAt: null, reason: null };
  return { message, record };
}

/** Maps what the adapter did, and whether the turn survived it, to one recorded outcome. */
async function deliverSteering(session, turn, control, { id, text }) {
  // Re-check under the lock: a race that settled the turn before delivery must not hand the
  // message to an adapter the turn no longer owns.
  if (session.activeTurn !== turn || turn.status === 'waiting_for_user') {
    return { status: 'failed', reason: 'turn_ended', provider: null };
  }
  let result;
  try {
    result = await control.steer({ text, id });
  } catch (error) {
    if (error && STEER_REFUSAL_CODES.has(error.code)) {
      return { status: 'failed', reason: 'delivery_error', provider: null };
    }
    return { status: 'unknown', reason: 'delivery_unconfirmed', provider: null };
  }
  const provider = result && typeof result.provider === 'string' && result.provider ? result.provider : null;
  // A turn that settled while the adapter was answering may have consumed the message before its
  // terminal state was written, so the ambiguous outcome is recorded honestly.
  if (session.activeTurn !== turn || turn.status === 'waiting_for_user') {
    return { status: 'unknown', reason: 'turn_ended', provider };
  }
  if (result && result.status === 'accepted') return { status: 'accepted', reason: null, provider };
  if (result && result.status === 'queued') return { status: 'queued', reason: null, provider };
  return { status: 'unknown', reason: 'unknown_result', provider };
}

function responseFor(session, record, outcome) {
  const shape = { sessionId: session.id, turnId: record.turnId, steering: publicSteering(record) };
  if (outcome.status === 'accepted' || outcome.status === 'queued') return { status: 202, body: shape };
  return { status: 409, body: { ...shape,
    error: { code: outcome.status === 'unknown' ? 'steer_unknown' : 'steer_failed',
      message: outcome.status === 'unknown'
        ? 'The steering outcome is unknown; it was recorded and not retried.'
        : 'The steering message was not delivered.' } } };
}

class TurnSteering {
  constructor({ live, sessions }) {
    this.live = live;
    this.sessions = sessions;
  }

  /**
   * One inbound steering request for the exact running turn the caller names. The user's text is
   * written to the canonical transcript before the adapter is asked to deliver it, so a delivery
   * that never happens is still visible and is never replayed; delivery is attempted at most once,
   * an ambiguous outcome is recorded as such, and a settled turn is never steered.
   */
  async steer(session, body) {
    const request = parseRequest(body);
    const receipts = Array.isArray(session.steerings) ? session.steerings : (session.steerings = []);
    const replay = replayReceipt(session, receipts, request);
    if (replay) return replay;
    const { turn, control } = assertSteerable(session, receipts, this.live.controls, request.expectedTurnId);
    const { message, record } = await this.#admit(session, receipts, turn, request);
    const outcome = await this.live.withSteerLock(turn.id, () => deliverSteering(session, turn, control, request));
    await this.#recordOutcome(session, turn, message, record, outcome);
    return responseFor(session, record, outcome);
  }

  // Persist before delivering: a store that cannot own the steering must never reach the
  // provider, so nothing is sent and the caller sees an honest persistence fault.
  async #admit(session, receipts, turn, { id, text }) {
    const now = Date.now();
    const { message, record } = buildPending(turn, id, text, now);
    if (session.messages.length + 2 > MESSAGE_LIMIT) throw new ChatError(409, 'history_limit',
      'This chat history is full. Wait for the current answer, then start a new chat; existing history is preserved.');
    const messagesBefore = session.messages.slice();
    const receiptsBefore = receipts.slice();
    const contextBefore = session.contextMessageCount;
    session.messages.push(message);

    receipts.push(record);
    trimSteerings(session, turn.id);
    session.updatedAt = now;
    try {
      await this.sessions.save();
    } catch (error) {
      session.messages = messagesBefore;
      session.steerings = receiptsBefore;
      if (contextBefore === undefined) delete session.contextMessageCount;
      else session.contextMessageCount = contextBefore;
      throw new ChatError(500, this.sessions.fault() || 'store_unavailable', 'The steering message could not be persisted.');
    }
    return { message, record };
  }

  async #recordOutcome(session, turn, message, record, outcome) {
    record.status = outcome.status;
    record.reason = outcome.reason;
    record.deliveredAt = Date.now();
    if (outcome.provider) record.provider = outcome.provider;
    message.steering = { ...steeringAnchorOf(message.steering), id: record.id, turnId: record.turnId, status: outcome.status,
      provider: record.provider || turn.provider || null, ...(outcome.reason ? { reason: outcome.reason } : {}) };
    session.updatedAt = Date.now();
    try {
      await this.sessions.save();
    } catch (error) {
      this.sessions.lastError = error;
      throw new ChatError(500, this.sessions.fault() || 'store_unavailable', 'The steering outcome could not be persisted.');
    }
  }
}

module.exports = { TurnSteering };
