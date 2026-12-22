'use strict';

// Which messages and which native handle the next prompt may use.

const { PROMPT_MESSAGE_LIMIT } = require('./limits.cjs');
const { invalidateNativeHandle, nativeHandleOf } = require('./native-handles.cjs');
const { STEERING_REPLAY_EXCLUDED } = require('./steering-records.cjs');

const sessionMessages = session => (Array.isArray(session.messages) ? session.messages : []);

/**
 * The messages a provider prompt may carry. A synthetic notice (the sanitized fallback content
 * stored for a failed turn) stays visible to the user but is never replayed into a provider's
 * conversation, so an error the provider never produced is never fed back to it.
 */
const historyMessages = session => sessionMessages(session)
  .filter(message => !(message
    // A synthetic error notice stays visible but is never replayed into a provider conversation.
    && (message.synthetic === true
      // A steering message is replayed only once its delivery genuinely succeeded: a pending or
      // failed/unknown attempt is visible to the user but never fed back to the provider as if it
      // had received it.
      || (message.steering && STEERING_REPLAY_EXCLUDED.has(message.steering.status)))));

/** The newest messages a fresh prompt may consider, before the character budget narrows it. */
const recentMessages = session => historyMessages(session).slice(-PROMPT_MESSAGE_LIMIT);

/** Every message after the watermark, exactly: no fallback, so a read previews only the unseen. */
const messagesAfterWatermark = (session, messageId) => {
  const list = historyMessages(session);
  const index = list.findIndex(message => message.id === messageId);
  return index < 0 ? [] : list.slice(index + 1);
};

/**
 * The delta a resumed native session has not seen yet: every message after the successful
 * watermark, so a provider switch that appended turns is delivered without replaying the whole
 * transcript. The caller drops any handle whose watermark left the retained history, so the
 * fallback branch here is only ever a defensive bound; a resume always carries the newest turn.
 */
const messagesAfter = (session, messageId) => {
  const list = historyMessages(session);
  const index = list.findIndex(message => message.id === messageId);
  const tail = index >= 0 ? list.slice(index + 1) : list.slice(-PROMPT_MESSAGE_LIMIT);
  return tail.length ? tail : list.slice(-1);
};

/**
 * The stored handle that may be resumed, read without touching the session. A handle is
 * resumable only when its governing-policy fingerprint is present and exactly the current one:
 * a legacy handle with no fingerprint, or one minted under a different policy scope, is not
 * resumable and this turn starts a fresh bounded checkpoint instead.
 */
const resumableHandle = (session, provider, policy) => {
  const handle = nativeHandleOf(session.nativeSessions && session.nativeSessions[provider]);
  if (!handle || !handle.lastMessageId) return null;
  if (!handle.policy || handle.policy !== policy) return null;
  return sessionMessages(session).some(message => message.id === handle.lastMessageId) ? handle : null;
};

/**
 * The handle a turn may resume: the same validated handle, with a stale one dropped so no later
 * turn can resume a thread whose watermark fell outside the retained history or whose governing
 * policy no longer matches. Only the cockpit's own link is dropped: the Wayfarer history and the
 * provider's own session are never touched, so the next turn starts a fresh bounded checkpoint
 * from exactly the same conversation.
 */
const resumableNative = (session, provider, policy) => {
  const handle = resumableHandle(session, provider, policy);
  if (!handle && session.nativeSessions && session.nativeSessions[provider]) {
    invalidateNativeHandle(session, provider);
  }
  return handle;
};

const lastProviderOf = session => {
  const list = sessionMessages(session);
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const provider = list[index].provider;
    if (typeof provider === 'string' && provider) return provider;
  }
  return null;
};

module.exports = {
  sessionMessages, historyMessages, recentMessages, messagesAfterWatermark, messagesAfter, resumableHandle,
  resumableNative, lastProviderOf,
};
