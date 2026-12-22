// Steers the running turn. It never starts or cancels one.

import { autosize } from '../composer/input.js';
import { api } from '../core/api.js';
import { setDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { isObject, text } from '../core/format.js';
import { renderComposer, renderThread } from '../core/repaint.js';
import { state } from '../core/state.js';
import { markAuthStale, markUnavailable, noteError, renderStatus, setStatus } from '../core/status.js';
import { scheduleList, scheduleSessionPoll } from '../session/load.js';
import { journalFullText, journalHasRoom, persistPending } from './pending-journal.js';
import { stableUuid } from './records.js';
import { refuseSend, refusedOutright } from './refusal.js';
import { steerRouteMissing, steeringRecord } from './steering.js';

/* The record this submission is written under, journaled and ready to send, or
   null when nothing may be sent. A retry of an unconfirmed steer keeps the
   exact turn it was first aimed at, even when the running turn has since ended
   or a different one has started: the receipt lookup is keyed by that same id +
   expectedTurnId, so a new turn is never substituted. */
function claimSteerRecord(sessionId, value, retryRecord) {
  const retried = retryRecord && retryRecord.sessionId === sessionId ? retryRecord : null;
  if (!retried && !state.turn) return null;
  const expectedTurnId = retried ? text(retried.expectedTurnId) : text(state.turn && state.turn.id);
  const existing = retried || steeringRecord(sessionId);
  /* Edited text is a new request, never a retry: the id follows the exact
     text + turn pair, so a changed box gets a fresh idempotency id. */
  if (existing && existing.text === value && text(existing.expectedTurnId) === expectedTurnId) {
    existing.draftValue = el.input.value;
    existing.draftEdited = false;
    return existing;
  }
  if (!journalHasRoom()) {
    refuseSend(journalFullText());
    return null;
  }
  const record = { id: stableUuid(), text: value, expectedTurnId: expectedTurnId, sessionId: sessionId,
    status: 'sending', error: '', at: Date.now(), draftValue: el.input.value, draftEdited: false };
  state.steering[sessionId] = record;
  if (persistPending()) return record;
  /* Not durable: a steering write whose id this browser cannot remember is
     never started, and the draft stays exactly where the reader typed it. */
  delete state.steering[sessionId];
  refuseSend('This browser could not save the pending-steering record, so nothing was sent. Your message is kept in the box.');
  return null;
}

function settleSteer(record, sessionId, out) {
  const result = isObject(out) && isObject(out.steering) ? out.steering : {};
  const status = text(result.status).toLowerCase();
  record.id = text(result.id) || record.id;
  record.status = status === 'accepted' || status === 'queued' || status === 'failed' || status === 'unknown' ? status : 'unknown';
  record.error = text(result.reason || result.message || result.error);
  persistPending();
  /* Only this conversation owns the composer. A switch while the request was
     in flight leaves the newer conversation exactly as the reader typed it. */
  if (state.activeId !== sessionId) return;
  if (record.status === 'accepted' || record.status === 'queued') {
    if (el.input.value.trim() === record.text) { el.input.value = ''; setDraft(sessionId, ''); autosize(); }
    else setDraft(sessionId, el.input.value);
    setStatus('busy', record.status === 'queued'
      ? 'Steering queued by the provider · the receipt proves queuing only'
      : 'Steering accepted by the provider · the running turn takes it');
  } else if (record.status === 'failed') {
    setDraft(sessionId, el.input.value);
    noteError('Steering failed · ' + (record.error || 'the bridge refused it') + ' Your message is kept in the box.');
  } else {
    setDraft(sessionId, el.input.value);
    setStatus('waiting', 'Steering status unknown · waiting for the bridge · not retried automatically');
  }
}

/* An unconfirmed network/unknown result keeps the submission and its id: it is
   shown as waiting and never retried with a new id automatically. */
function failSteer(record, sessionId, error) {
  record.status = refusedOutright(error) ? 'failed' : 'waiting';
  record.error = errorText(error);
  persistPending();
  if (state.activeId === sessionId) {
    setDraft(sessionId, el.input.value);
    if (isAuthError(error)) { markAuthStale(); return; }
    if (steerRouteMissing(error)) {
      noteError('Steering is not available on this bridge build · ' + errorText(error) + ' Your message is kept in the box.');
    } else if (isUnavailable(error)) {
      markUnavailable('This bridge build does not expose the conversation API yet.');
      return;
    } else {
      /* A stale expected turn is reported as such; this never answers it by
         silently starting a new turn. */
      noteError('Steering not confirmed · ' + errorText(error) + ' Your message is kept; press send to retry the same request.');
    }
    renderStatus();
  }
  scheduleSessionPoll();
}

/* One steering submission. It never creates or cancels a turn, reuses the
   exact id when the same text is retried against the same turn, and only
   clears the box when the text there is still the text that was submitted. */
export async function steerTurn(value, retryRecord) {
  const sessionId = state.activeId;
  if (!sessionId) return;
  const record = claimSteerRecord(sessionId, value, retryRecord);
  if (!record) return;
  record.status = 'sending';
  record.error = '';
  record.at = Date.now();
  state.sending = true;
  state.lastError = '';
  persistPending();
  /* The inline readout is painted before the first await, so a steer is
     visible the moment it is submitted rather than after the bridge answers. */
  renderThread();
  renderComposer();
  renderStatus();
  setDraft(sessionId, el.input.value);
  try {
    const out = await api('/sessions/' + encodeURIComponent(sessionId) + '/steer', {
      method: 'POST',
      body: { text: value, id: record.id, expectedTurnId: text(record.expectedTurnId) }
    });
    settleSteer(record, sessionId, out);
    scheduleSessionPoll();
    scheduleList();
  } catch (error) {
    failSteer(record, sessionId, error);
  } finally {
    state.sending = false;
    renderComposer();
  }
}
