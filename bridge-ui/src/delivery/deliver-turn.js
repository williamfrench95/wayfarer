// Writes one normal message and settles its pending record.

import { autosize, firstLine } from '../composer/input.js';
import { api } from '../core/api.js';
import { config } from '../core/config.js';
import { KEY_SESSION } from '../core/constants.js';
import { getDraft, setDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { ApiError, errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { text } from '../core/format.js';
import { render, renderComposer, renderThread } from '../core/repaint.js';
import { state } from '../core/state.js';
import { markAuthStale, markUnavailable, noteError, renderStatus, setStatus } from '../core/status.js';
import { store } from '../core/storage.js';
import { createSession } from '../session/actions.js';
import { scheduleList, scheduleSessionPoll } from '../session/load.js';
import { persistPending } from './pending-journal.js';
import { captureView, dropSendRecord, viewOwned, viewStillMine } from './records.js';
import { refuseSend, refusedOutright } from './refusal.js';

/* A delivery is one write in flight: its journal record, the conversation it
   goes to, the draft it came from, and the token of the view it was started
   from. sessionId and draftId stay 'new' until the bridge has created the
   conversation. */

/* The real session id could not be journaled: never post the turn under an id
   this browser cannot remember. The recoverable state is restored under the New
   key and the send is refused rather than claimed durable. */
function refuseUnjournaled(delivery) {
  const record = delivery.record;
  delete state.pendingSend[delivery.sessionId];
  state.pendingSend['new'] = record;
  record.status = 'failed';
  record.error = 'the created conversation could not be journaled';
  persistPending();
  state.sending = false;
  if (!viewStillMine(delivery.token)) return;
  /* Drop the pre-await Sending row: this write is refused, not pending. */
  renderThread();
  refuseSend('The conversation was created, but this browser could not save the pending record, so it was not sent. Your message is kept in the box.');
}

function showCreatedSession(delivery, created, ownedDraft) {
  const sessionId = delivery.sessionId;
  const carried = getDraft('new');
  if (carried && carried === ownedDraft && viewStillMine(delivery.token)) {
    setDraft(sessionId, carried);
    setDraft('new', '');
  }
  if (!viewStillMine(delivery.token) || state.activeId) return;
  state.session = created;
  state.activeId = sessionId;
  state.viewGen += 1;
  delivery.token = captureView();
  store(KEY_SESSION, sessionId);
  /* Only restore the submitted text; a newer draft the reader typed here is
     left exactly as typed instead of being overwritten. */
  if (el.input.value === ownedDraft || el.input.value === '') {
    el.input.value = getDraft(sessionId);
    autosize();
  }
  render();
}

/* Creates the conversation a first message goes to. Resolves to false when the
   message must not be sent to it. */
async function createConversation(delivery) {
  const record = delivery.record;
  /* The exact New draft this write took ownership of: only this text may be
     moved to the created conversation or cleared from the New composer. A newer
     draft typed after the reader left New belongs to the reader, never to this
     in-flight create. */
  const ownedDraft = getDraft('new');
  const created = await createSession({ title: firstLine(record.text), projectId: state.activeProject || null });
  if (!created || !created.id) throw ApiError('The bridge created no session id.', 0, 'create_failed');
  delivery.sessionId = delivery.draftId = text(created.id);
  /* The pending record follows the session that was actually created, whether
     or not the reader is still looking at it. */
  if (state.pendingSend['new'] === record) delete state.pendingSend['new'];
  state.pendingSend[delivery.sessionId] = record;
  if (!persistPending()) {
    refuseUnjournaled(delivery);
    return false;
  }
  showCreatedSession(delivery, created, ownedDraft);
  return true;
}

function turnBody(record) {
  const request = record.request;
  const body = { text: record.text, provider: request.provider, model: request.model, mode: request.mode };
  if (request.allowEdits) body.allowEdits = true;
  if (request.effort) body.effort = request.effort;
  if (request.worktree) body.worktree = request.worktree;
  body.clientRequestId = record.id;
  return body;
}

function settleAccepted(delivery, sent) {
  const record = delivery.record;
  state.sending = false;
  record.status = 'accepted';
  record.error = '';
  persistPending();
  if (!viewOwned(delivery.token, delivery.sessionId)) return;
  if (sent && sent.sessionId && text(sent.sessionId) !== state.activeId) {
    state.activeId = text(sent.sessionId);
    state.viewGen += 1;
    delivery.token = captureView();
  }
  state.turn = { id: text(sent && sent.turnId), status: 'accepted', trajectory: [], startedAt: Date.now() };
  state.partial = '';
  state.lastEffective = null;
  /* Clear only the exact text that was submitted. Typing that changed while the
     write was in flight stays in the composer and draft store. */
  if (el.input.value.trim() === record.text) {
    el.input.value = '';
    setDraft(delivery.sessionId, '');
    autosize();
  } else {
    setDraft(delivery.sessionId, el.input.value);
  }
  render();
  setStatus('busy', 'Turn accepted');
}

function settleFailed(delivery, error) {
  const record = delivery.record;
  state.sending = false;
  const definite = refusedOutright(error);
  if (definite) {
    /* The bridge read the request and refused it before applying anything:
       no uncertain record is kept, and the draft stays in the box. */
    dropSendRecord(delivery.draftId, record);
    dropSendRecord('new', record);
  } else {
    /* Timeout, network loss or 5xx: the write may have been applied. The
       record and its id are kept so a retry reuses them and history can
       reconcile it; nothing here resends. */
    record.status = error.code === 'timeout' ? 'waiting' : 'unknown';
    record.error = errorText(error);
    persistPending();
  }
  if (isAuthError(error)) { markAuthStale(); return; }
  if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
  /* Only the view the write started from is told about it. A reader who moved on
     sees neither the error nor a status change in the chat they are now
     reading. */
  if (viewStillMine(delivery.token)) {
    setDraft(delivery.draftId, el.input.value);
    renderThread();
    noteError(definite
      ? 'Turn not sent · ' + errorText(error) + ' Your message is kept in the box and in this browser draft.'
      : 'Send delivery unconfirmed · ' + errorText(error) + ' Not retried automatically; press send to retry the same request.');
  }
  scheduleSessionPoll();
}

/* One normal message write. The record carries the frozen request and the
   stable clientRequestId, so a retry of the same text reuses the exact
   payload and id; the bridge keeps its own server message id separate. Only
   the conversation the write started from is painted, and only while the
   reader is still there. */
export async function deliverTurn(record, targetId, token) {
  const delivery = { record: record, sessionId: targetId, draftId: targetId, token: token };
  state.sending = true;
  state.lastError = '';
  record.status = 'sending';
  record.error = '';
  record.at = Date.now();
  setDraft(targetId, el.input.value);
  /* Painted before the first await: the message the reader just sent is
     immediately visible in the transcript with its honest delivery state. */
  renderThread();
  renderComposer();
  renderStatus();
  try {
    if (targetId === 'new' && !await createConversation(delivery)) return;
    const sent = await api('/sessions/' + encodeURIComponent(delivery.sessionId) + '/' + (record.route || config.messageRoute), {
      method: 'POST',
      body: turnBody(record)
    });
    settleAccepted(delivery, sent);
    scheduleSessionPoll();
    scheduleList();
  } catch (error) {
    settleFailed(delivery, error);
  } finally {
    state.sending = false;
    renderComposer();
  }
}
