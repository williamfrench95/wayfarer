'use strict';

const { createChildSpec } = require('../cockpit-child-chats.cjs');
const { ChatError, asChatError } = require('../core/errors.cjs');

const ok = body => ({ status: 200, body });
const accepted = body => ({ status: 202, body });

/** Starting, steering and stopping turns, and who controls the chat they run in. */
class TurnHandlers {
  constructor({ sessions, presenter, starter, steering, control, nativeControl, relay }) {
    this.sessions = sessions;
    this.presenter = presenter;
    this.starter = starter;
    this.steering = steering;
    this.control = control;
    this.nativeControl = nativeControl;
    this.relayService = relay;
  }

  async start({ params, json, planningPort }) {
    const session = this.sessions.requireSession(params.sessionId);
    return accepted(await this.starter.start(session, await json(), { planningPort }));
  }

  /** A child chat is a real subagent chat: the pure planner validates it, this route admits it. */
  async startChild({ params, json, planningPort }) {
    const parent = this.sessions.requireSession(params.sessionId);
    const body = await json();
    // A child turn runs through this session's own turn path, so the parent must be idle and
    // dashboard-owned before a record exists. A nested child is refused by the planner itself.
    if (parent.activeTurn) throw new ChatError(409, 'chat_busy', 'Finish the active turn before starting a child chat.');
    if (parent.nativeControl === 'external') {
      throw new ChatError(409, 'native_external',
        'This chat is handed off for external use; reclaim it before starting a child chat.');
    }
    let spec;
    try { spec = createChildSpec(parent, body); } catch (error) { throw asChatError(error); }
    if (body.requiresTools === true) spec.turn.requiresTools = true;
    const child = spec.session;
    child.updatedAt = Date.now();
    // How much of the parent transcript the child was given, so the UI never has to count it.
    child.contextMessageCount = child.messages.length;
    // Capacity is a refusal, never an eviction of another chat.
    this.sessions.admit(child);
    try {
      const started = await this.starter.start(child, spec.turn, { planningPort });
      return accepted({ session: this.presenter.session(child), turnId: started.turnId });
    } catch (error) {
      // The turn was never accepted, so the child it belongs to is dropped again.
      this.sessions.remove(child);
      await this.sessions.save().catch(() => {});
      throw error;
    }
  }

  async steer({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    return await this.steering.steer(session, await json());
  }

  async cancel({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    await json();
    return ok(this.control.cancel(session));
  }

  async answerInteraction({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    return ok(await this.control.resolveInteraction(session, params.interactionId, await json()));
  }

  async handoff({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    return ok(await this.nativeControl.handoff(session, await json()));
  }

  async reclaim({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    return ok(await this.nativeControl.reclaim(session, await json()));
  }

  async relay({ params, json, planningPort }) {
    const session = this.sessions.requireSession(params.sessionId);
    return accepted(await this.relayService.send(session.id, await json(), { planningPort }));
  }

  inbox({ params }) { return ok(this.relayService.inbox(this.sessions.requireSession(params.sessionId).id)); }
}

module.exports = { TurnHandlers };
