// Reads pending requests and partial text from either shape of session payload.

import { INTERACTION_LIMIT } from './constants.js';
import { isObject } from './format.js';

/* The detail payload carries pendingInteractions and partialText beside session.
   Both are read from the envelope first and only then from a nested legacy
   shape, so a poll never loses the cards or the streaming text. */
export function pendingFrom(payload, session) {
  const envelope = isObject(payload) ? payload : {};
  let raw = envelope.pendingInteractions;
  if (!Array.isArray(raw) && isObject(session)) raw = session.pendingInteractions;
  if (!Array.isArray(raw) && isObject(session) && isObject(session.turn) && Array.isArray(session.turn.pendingInteractions)) {
    raw = session.turn.pendingInteractions;
  }
  if (!Array.isArray(raw) && Array.isArray(envelope.interactions)) {
    raw = envelope.interactions.filter(function (entry) { return isObject(entry) && entry.status === 'pending'; });
  }
  return (Array.isArray(raw) ? raw : []).filter(isObject).slice(0, INTERACTION_LIMIT);
}

export function partialFrom(payload, session, turn) {
  const envelope = isObject(payload) ? payload : {};
  if (typeof envelope.partialText === 'string') return envelope.partialText;
  if (isObject(session)) {
    if (typeof session.partial === 'string') return session.partial;
    if (typeof session.streamText === 'string') return session.streamText;
    if (typeof session.partialText === 'string') return session.partialText;
  }
  if (isObject(turn)) {
    if (typeof turn.partialText === 'string') return turn.partialText;
    if (typeof turn.partial === 'string') return turn.partial;
  }
  return '';
}
