// Decides what pressing send means: retry, steer or a new message.

import { currentRoute, editsOptIn, effortValue } from '../composer/route.js';
import { config } from '../core/config.js';
import { el } from '../core/elements.js';
import { renderComposer } from '../core/repaint.js';
import { turnWaiting } from '../core/session-view.js';
import { state } from '../core/state.js';
import { deliverTurn } from './deliver-turn.js';
import { journalFullText, journalHasRoom, persistPending } from './pending-journal.js';
import { freezeRequest } from './pending-records.js';
import { captureView, sendRecord, sendUncertain, stableUuid } from './records.js';
import { refuseSend } from './refusal.js';
import { steerTurn } from './steer-turn.js';
import { steerPending, steerable, steeringInfo } from './steering.js';

/* The same text retries the exact frozen request at the exact route and id it
   was first submitted with; a changed text waits for reconciliation or a
   discard. */
function retryUncertainSend(record, value, targetId) {
  if (record.text !== value)
    return refuseSend('A previous send is still unconfirmed · it is never re-sent as a new message. Discard it, or press send with the same text.');
  if (!record.request)
    return refuseSend('This unconfirmed send has no recorded request, so it cannot be retried safely · discard it and send again.');
  return deliverTurn(record, targetId, captureView());
}

/* A running turn owns the one send control: steer it when the bridge says it
   accepts steering, keep answer-first when a question is pending, and otherwise
   refuse with the bridge's own reason. Neither branch starts a second turn or
   cancels the running one. */
function sendDuringTurn(value) {
  if (steerable()) return steerTurn(value);
  if (state.pending.length) return refuseSend('This conversation is waiting for your answer · answer the question before steering.');
  if (turnWaiting(state.turn)) return refuseSend('This turn is waiting for you · answer before steering.');
  const info = steeringInfo();
  return refuseSend(info.reason
    ? 'Steering unavailable for this running turn · ' + info.reason
    : 'A turn is already running in this conversation · stop it first.');
}

/* A brand-new normal message. Its request is frozen with its id here, before
   anything is awaited, so a later retry can never be escalated onto a different
   provider, mode or edit opt-in even if the controls moved. */
function sendNewMessage(value, targetId) {
  const route = currentRoute();
  const request = freezeRequest({
    provider: route.provider,
    model: route.model,
    mode: route.mode,
    effort: effortValue(),
    allowEdits: editsOptIn(),
    worktree: route.worktree
  });
  if (!request) return refuseSend('This composer route could not be recorded for a safe retry, so nothing was sent.');
  if (!journalHasRoom()) return refuseSend(journalFullText());
  const record = { id: stableUuid(), text: value, status: 'sending', error: '', at: Date.now(),
    request: request, route: config.messageRoute };
  state.pendingSend[targetId] = record;
  if (!persistPending()) {
    /* A write whose id this browser cannot remember is never started: the
       draft stays exactly where the reader typed it. */
    delete state.pendingSend[targetId];
    return refuseSend('This browser could not save the pending-delivery record, so nothing was sent. Your message is kept in the box.');
  }
  return deliverTurn(record, targetId, captureView());
}

export async function send() {
  if (state.handoffBusy || state.reclaimBusy) return;
  /* The composer is hidden while a native transcript is open, and a hidden
     composer must never submit a turn. */
  if (state.view === 'native') return;
  const value = el.input.value.trim();
  if (!value || state.sending) return;
  /* An expired page token does not block a send: pressing send is one of the
     ways the reader reconnects, and the transport owns the single
     refresh-and-replay for the explicit 401/403 refusal. Only a page with no
     token at all, or an unavailable backend, refuses here. */
  if (state.unavailable || !config.token) { renderComposer(); return; }
  /* 1. An unresolved NORMAL send is answered first, before steering is even
     considered: a poll that has since discovered a running turn can never turn
     this into a steer. */
  const targetId = state.activeId || 'new';
  const priorSend = sendRecord(targetId);
  if (sendUncertain(priorSend)) return retryUncertainSend(priorSend, value, targetId);
  /* 2. An unresolved steering submission keeps that unknown state: the
     composer never answers it by quietly starting a fresh turn, even when
     the running turn has since ended. The same text retries the same steer
     id against the same expected turn; changed text waits for
     reconciliation (or a discard). */
  const steerRecord = steerPending();
  if (steerRecord) {
    if (steerRecord.text === value) return steerTurn(value, steerRecord);
    return refuseSend('A steering submission is still unconfirmed · it is never re-sent as a new turn. Discard it, or press send with the same text.');
  }
  /* 3. Only now is this a new instruction, for the running turn or as a new one. */
  return state.turn ? sendDuringTurn(value) : sendNewMessage(value, targetId);
}
