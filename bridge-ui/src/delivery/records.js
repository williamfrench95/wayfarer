// Looks up, owns and settles pending messages.

import { autosize } from '../composer/input.js';
import { setDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { isNumber, isObject, text } from '../core/format.js';
import { state } from '../core/state.js';
import { persistPending } from './pending-journal.js';

/* A normal turn is written with a stable clientRequestId. Until the server
   history carries that exact id back (or, on a bridge that does not echo it,
   until an acknowledged turn's own user message appears), the submission is
   unconfirmed: the row below the transcript says so and a later press reuses
   the same id instead of starting a second, duplicate turn. */
export function sendRecord(sessionId) {
  const id = text(sessionId === undefined ? state.activeId : sessionId);
  if (!id) return null;
  return state.pendingSend[id] || null;
}

export function sendUncertain(record) {
  return !!record && (record.status === 'waiting' || record.status === 'unknown');
}

/* The immutable ownership token for one conversation view. A submission in
   flight only paints the conversation, draft store and status line it was
   started from, and only while the reader is still on that view. */
export function captureView() {
  return { gen: state.viewGen, id: state.activeId, view: state.view };
}

export function viewOwned(token, sessionId) {
  return !!token && state.viewGen === token.gen && state.view === token.view && state.activeId === sessionId;
}

export function viewStillMine(token) {
  return !!token && state.viewGen === token.gen && state.view === token.view;
}

export function pendingLive(record) {
  return !!record && (record.status === 'sending' || record.status === 'accepted'
    || record.status === 'waiting' || record.status === 'unknown');
}

export function dropSendRecord(sessionId, record) {
  const id = text(sessionId);
  if (!id) return;
  if (record && state.pendingSend[id] !== record) return;
  delete state.pendingSend[id];
  persistPending();
}

export function dropSteerRecord(sessionId) {
  const id = text(sessionId);
  if (!id) return;
  delete state.steering[id];
  persistPending();
}

/* Reconciliation by the server's own contract: the detail payload carries the
   clientRequestId on the message (and on the active turn). Only an exact id
   match, or the acknowledged turn's own newest user message, settles the
   record; nothing else clears it, and nothing here resends. */
export function reconcilePendingSends(session) {
  if (!isObject(session) || !session.id) return;
  const sessionId = text(session.id);
  const record = state.pendingSend[sessionId];
  if (!record) return;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  function carriesId(entry) {
    if (!isObject(entry) || entry.role !== 'user') return false;
    return text(entry.clientRequestId).trim() === text(record.id)
      || text(isObject(entry.steering) ? entry.steering.id : '').trim() === text(record.id);
  }
  let matched = messages.some(carriesId);
  if (!matched) {
    const turn = isObject(session.activeTurn) ? session.activeTurn : isObject(session.turn) ? session.turn : null;
    if (turn && text(turn.clientRequestId).trim() === text(record.id)) {
      /* The active turn carries the id: the submission is genuinely running,
         so the row's own text is now the server's. */
      matched = messages.some(function (entry) {
        return isObject(entry) && entry.role === 'user' && text(entry.content).trim() === record.text.trim();
      });
    }
  }
  if (!matched && (record.status === 'accepted' || record.status === 'queued')) {
    let newest = '';
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index];
      if (!isObject(entry) || entry.role !== 'user') continue;
      newest = entry;
      break;
    }
    if (isObject(newest) && text(newest.content).trim() === record.text.trim()
      && (!isNumber(newest.createdAt) || !isNumber(record.at) || newest.createdAt >= record.at - 2000)) {
      matched = true;
    }
  }
  if (!matched) return;
  delete state.pendingSend[sessionId];
  persistPending();
  /* The delivered text settles the composer only when it is still exactly
     what was submitted; typing that changed while the write was in flight
     is never erased by a reconciliation. */
  if (state.activeId === sessionId && el.input.value.trim() === record.text.trim()) {
    el.input.value = '';
    setDraft(sessionId, '');
    autosize();
  }
}

/* A stable UUID for the steer id: crypto.randomUUID when the page has it,
   otherwise a v4-shaped value from the same platform RNG. */
export function stableUuid() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  } catch (error) { /* fall through to the manual builder */ }
  const bytes = new Uint8Array(16);
  try {
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') window.crypto.getRandomValues(bytes);
    else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  } catch (error) { for (let fallback = 0; fallback < 16; fallback += 1) bytes[fallback] = Math.floor(Math.random() * 256); }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [];
  for (const byte of bytes) hex.push(('0' + byte.toString(16)).slice(-2));
  const joined = hex.join('');
  return joined.slice(0, 8) + '-' + joined.slice(8, 12) + '-' + joined.slice(12, 16) + '-' + joined.slice(16, 20) + '-' + joined.slice(20);
}
