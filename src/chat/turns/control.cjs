'use strict';

const { ChatError } = require('../core/errors.cjs');
const { interactionAnswer } = require('../core/interactions.cjs');
const { publicInteraction } = require('../core/session-views.cjs');

class TurnControl {
  constructor({ sessions, live, presenter }) {
    this.sessions = sessions;
    this.live = live;
    this.presenter = presenter;
  }

  /**
   * Resolve one persisted request. A stale status, a foreign session, an unknown question, a
   * choice the provider never declared and a free-text approval are all refusals; the answer is
   * only handed to the waiting provider after the resolution itself is durable.
   */
  async resolveInteraction(session, interactionId, body) {
    const record = (session.interactions || []).find(candidate => candidate.id === interactionId);
    if (!record) {
      const foreign = this.sessions.state.sessions.some(candidate => candidate.id !== session.id
        && (candidate.interactions || []).some(entry => entry.id === interactionId));
      throw foreign ? new ChatError(409, 'interaction_cross_session', 'This request belongs to another session.')
        : new ChatError(404, 'interaction_not_found', 'Unknown interactive request.');
    }
    if (record.status !== 'pending') throw new ChatError(409, 'interaction_stale', `This request is already ${record.status}.`);
    const answer = interactionAnswer(record, body);
    const previous = { status: record.status, answer: record.answer, resolvedAt: record.resolvedAt };
    record.status = 'resolved';
    record.answer = answer;
    record.resolvedAt = Date.now();
    try {
      await this.sessions.save();
    } catch (error) {
      // A resolution that did not reach the store is not delivered to the provider either, so the
      // UI can retry the very same request instead of losing the answer.
      record.status = previous.status;
      record.answer = previous.answer;
      record.resolvedAt = previous.resolvedAt;
      throw error;
    }
    const waiter = this.live.waiters.get(record.id);
    if (waiter && waiter.sessionId === session.id && waiter.turnId === record.turnId) waiter.resolve(answer);
    return { interaction: publicInteraction(record), storeError: this.sessions.fault() };
  }

  /** Cancel aborts exactly the turn this session owns and clears its pending requests. */
  cancel(session) {
    const turn = session.activeTurn;
    if (!turn) throw new ChatError(409, 'chat_idle', 'This session has no active turn to cancel.');
    turn.cancelled = true;
    this.live.cancelInteractions(session, turn.id);
    const bound = this.live.turnAbort.get(turn.id);
    if (bound) {
      try { bound.controller.abort(); } catch { /* the turn already settled */ }
      if (typeof bound.stop === 'function') { try { bound.stop(); } catch { /* the child is already gone */ } }
    }
    return { cancelled: true, turnId: turn.id, session: this.presenter.session(session), storeError: this.sessions.fault() };
  }
}

module.exports = { TurnControl };
