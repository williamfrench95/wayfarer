'use strict';
const { isObject } = require('../../shared/validate.cjs');

/**
 * The native thread and turn this session owns. Both start unknown; the session fills in the
 * thread id once the app-server opens it and the turn id once the turn is acknowledged. Anything
 * that arrives for another thread or another turn is never attributed to this session.
 */
class ThreadIdentity {
  threadId = null;
  turnId = null;

  /** True when the params name no thread, or exactly the owned one. */
  sameThread(params) {
    return !(this.threadId && params.threadId && params.threadId !== this.threadId);
  }

  /** True when a turn id is absent, or this session has not adopted a turn, or it is the owned one. */
  sameTurn(turnId) {
    return !(this.turnId && turnId && turnId !== this.turnId);
  }

  belongsToCurrentTurn(params) {
    const p = isObject(params) ? params : {};
    return this.sameThread(p) && this.sameTurn(p.turnId);
  }

  /** Whether both ids exist, i.e. there is a live turn to interrupt or steer. */
  get ownsTurn() {
    return !!(this.threadId && this.turnId);
  }
}

module.exports = {
  ThreadIdentity,
};
