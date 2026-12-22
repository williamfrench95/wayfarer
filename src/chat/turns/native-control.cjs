'use strict';

const { ChatError } = require('../core/errors.cjs');
const { NATIVE_PROVIDERS, nativeHandlesOf } = require('../core/native-handles.cjs');
const { NATIVE_HANDOFF_NOTE, NATIVE_RECLAIM_NOTE } = require('../core/prompts.cjs');

/**
 * A handoff names the provider whose native session is being handed off: a chat may hold a
 * validated handle for more than one provider, so guessing the first would pause a thread the
 * caller never named. Only that one bounded field is accepted, so a client can never name a raw
 * provider id, and the value is re-checked against the same set the handles are stored under.
 */
const handoffProvider = body => {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (Object.keys(raw).some(key => key !== 'provider')) {
    throw new ChatError(400, 'native_control_invalid', 'Handoff accepts only a provider field.');
  }
  const claimed = typeof raw.provider === 'string' ? raw.provider.trim().toLowerCase() : '';
  if (!claimed) throw new ChatError(400, 'native_provider_required', 'Handoff must name the provider whose native session is handed off.');
  if (!NATIVE_PROVIDERS.includes(claimed)) {
    throw new ChatError(400, 'native_provider_invalid', 'Handoff provider must be codex or claude.');
  }
  return claimed;
};

/**
 * Reclaim takes no fields at all: it drops the chat's own links to the provider-native
 * sessions, never one named provider's link and never any of the provider's own files.
 */
const reclaimBody = body => {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (Object.keys(raw).length) {
    throw new ChatError(400, 'native_control_invalid', 'Reclaim takes no request fields.');
  }
};

class NativeControl {
  constructor({ sessions, presenter }) {
    this.sessions = sessions;
    this.presenter = presenter;
  }

  /**
   * Pause dashboard sending for a chat that owns a provider-native session. The cockpit only pauses
   * itself: it never opens, launches or locks the provider app, and it claims no cross-process lock.
   */
  async handoff(session, body) {
    const provider = handoffProvider(body);
    if (session.activeTurn) throw new ChatError(409, 'chat_busy', 'Finish the active turn before handing the chat off.');
    const handles = nativeHandlesOf(session.nativeSessions);
    if (!handles[provider]) throw new ChatError(409, 'native_absent', 'This chat has no ' + provider + ' native session to hand off.');
    session.nativeControl = 'external';
    session.updatedAt = Date.now();
    await this.sessions.save();
    return { session: this.presenter.session(session), nativeControl: 'external', nativeProvider: provider,
      nativeNote: NATIVE_HANDOFF_NOTE, storeError: this.sessions.fault() };
  }

  /**
   * The deliberate way back. Reclaim drops only the cockpit's own link to the native session (the
   * provider keeps its own transcript and its own files) and resumes dashboard sending; nothing is
   * imported from the provider side, so the next turn starts a new native checkpoint.
   */
  async reclaim(session, body) {
    reclaimBody(body);
    if (session.activeTurn) throw new ChatError(409, 'chat_busy', 'Finish the active turn before reclaiming the chat.');
    const reclaimed = session.nativeControl === 'external';
    session.nativeSessions = {};
    session.nativeControl = 'dashboard';
    session.updatedAt = Date.now();
    await this.sessions.save();
    return { session: this.presenter.session(session), nativeControl: 'dashboard', reclaimed,
      nativeNote: NATIVE_RECLAIM_NOTE, storeError: this.sessions.fault() };
  }
}

module.exports = { NativeControl };
