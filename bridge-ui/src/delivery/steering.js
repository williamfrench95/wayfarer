// What the running turn accepts, and the receipts for what was steered into it.

import { autosize } from '../composer/input.js';
import { config } from '../core/config.js';
import { node } from '../core/dom.js';
import { setDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { isObject, text } from '../core/format.js';
import { externalControl, turnWaiting } from '../core/session-view.js';
import { state } from '../core/state.js';
import { persistPending } from './pending-journal.js';

export function steeringInfo() {
  const turn = state.turn;
  if (!isObject(turn)) return { available: false, provider: '', reason: '' };
  const report = isObject(turn.steering) ? turn.steering : null;
  if (!report) return { available: false, provider: text(turn.provider), reason: '' };
  return {
    available: report.available === true,
    provider: text(report.provider || turn.provider),
    reason: text(report.reason)
  };
}

export function steerable() {
  /* A stale page token is NOT a bar here: pressing send is one of the ways
     the reader reconnects, and the transport owns the single refresh-and-
     replay for the explicit 401/403 refusal. Only a backend the page cannot
     reach at all, a page with no token, or a conversation handed to the
     provider blocks the control. */
  if (state.unavailable || !config.token || externalControl()) return false;
  if (!state.turn || state.pending.length || turnWaiting(state.turn)) return false;
  return steeringInfo().available === true;
}

/* A steering submission lives with its conversation; the record holds the
   idempotency id the retry of the same text must reuse. */
export function steeringDeliveryInfo(message) {
  const marker = isObject(message) && isObject(message.steering) ? message.steering : null;
  if (!marker) return null;
  const raw = text(marker.status).toLowerCase().trim();
  const status = raw === 'accepted' || raw === 'queued' || raw === 'failed' || raw === 'unknown' || raw === 'pending'
    ? raw : 'unknown';
  return {
    status: status,
    label: status === 'accepted' ? 'sent to running turn'
      : status === 'queued' ? 'queued'
        : status === 'failed' ? 'not sent'
          : 'delivery unconfirmed',
    reason: text(marker.reason).trim()
  };
}

export function steeringDeliveryNode(message) {
  const info = steeringDeliveryInfo(message);
  if (!info) return null;
  const delivery = node('span', 'wf-msg-when', info.label);
  delivery.setAttribute('data-steering-delivery', info.status);
  if (info.reason) delivery.setAttribute('title', info.label + ' · ' + info.reason);
  return delivery;
}

function steeringReceiptsFrom(payload, session) {
  const envelope = isObject(payload) ? payload : {};
  let raw = envelope.steeringReceipts;
  if (!Array.isArray(raw) && isObject(session)) raw = session.steeringReceipts;
  return (Array.isArray(raw) ? raw : []).filter(isObject);
}

/* A later detail poll can settle a submission whose HTTP outcome was lost.
   Only the matching durable receipt may update the local idempotency record;
   no code here resends, and a draft edited after submission is never cleared. */
export function reconcileSteeringReceipts(payload, session) {
  if (!isObject(session) || !session.id) return;
  const sessionId = text(session.id);
  const record = steeringRecord(sessionId);
  if (!record) return;
  const receipts = steeringReceiptsFrom(payload, session);
  let match = null;
  for (const receipt of receipts) {
    if (text(receipt.id) !== text(record.id)) continue;
    if (record.expectedTurnId && text(receipt.turnId) !== text(record.expectedTurnId)) continue;
    match = receipt;
  }
  if (!match) return;
  const raw = text(match.status).toLowerCase().trim();
  if (raw !== 'accepted' && raw !== 'queued' && raw !== 'failed' && raw !== 'unknown' && raw !== 'pending') return;
  record.status = raw === 'pending' ? 'waiting' : raw;
  record.error = text(match.reason).trim();
  persistPending();
  if (record.status !== 'accepted' && record.status !== 'queued') return;
  if (/^Steering not confirmed/.test(text(state.lastError))) state.lastError = '';
  if (state.activeId !== sessionId || record.draftEdited) return;
  const submitted = typeof record.draftValue === 'string' ? record.draftValue : record.text;
  if (el.input.value !== submitted) return;
  el.input.value = '';
  setDraft(sessionId, '');
  autosize();
}

export function steeringRecord(sessionId) {
  const id = text(sessionId || state.activeId);
  if (!id) return null;
  return state.steering[id] || null;
}

export function steerPending() {
  const record = steeringRecord();
  if (!record) return null;
  return record.status === 'sending' || record.status === 'waiting' || record.status === 'unknown' ? record : null;
}

/* A steer refusal that comes back as a missing/unsupported route is a
   steering problem, not a chat outage: it keeps the draft and the rest of the
   composer untouched instead of marking the whole surface unavailable. */
export function steerRouteMissing(error) {
  if (!error) return false;
  if (error.status === 404 || error.status === 405 || error.status === 501) return true;
  return ['unsupported_action', 'route_not_found', 'unknown_action', 'chat_not_found', 'not_implemented',
    'steer_unavailable', 'steering_unavailable'].indexOf(text(error.code)) >= 0;
}
