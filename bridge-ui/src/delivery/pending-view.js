// Shows deliveries that have no confirmed outcome.

import { button, node, textNode } from '../core/dom.js';
import { render } from '../core/repaint.js';
import { state } from '../core/state.js';
import { renderRich } from '../markdown/blocks.js';
import { dropSendRecord, dropSteerRecord, pendingLive, sendRecord } from './records.js';
import { steeringRecord } from './steering.js';

/* A reader who knows a submission will never reconcile can forget it here;
   their text stays in the composer and nothing is sent by this press. */
function discardPending(sessionId, kind) {
  if (kind === 'steer') dropSteerRecord(sessionId);
  else dropSendRecord(sessionId, null);
  state.lastError = '';
  render();
}

function pendingLabel(kind, status) {
  if (status === 'sending') return kind === 'steer' ? 'Sending steering · to the running provider' : 'Sending';
  /* A steer acknowledgement is the provider taking the text into the running
     turn. A normal 202 is only the bridge accepting the message request, and
     a queued receipt proves queuing and nothing else. None of them is
     completion. */
  if (kind === 'steer' && (status === 'accepted' || status === 'queued')) return 'Accepted by provider';
  if (status === 'queued') return 'Queued';
  if (status === 'accepted') return 'Accepted by bridge';
  if (status === 'failed') return 'Not sent';
  return 'Delivery unconfirmed';
}

function pendingNote(kind, record) {
  if (record.status === 'sending') {
    return kind === 'steer'
      ? 'Sending to the running provider. Nothing new is started; this is acknowledgement pending.'
      : 'Sent to the bridge; the bridge has not acknowledged the write yet.';
  }
  if (kind === 'steer' && record.status === 'accepted') {
    return 'The provider took this text into the running turn. That is not proof it finished acting on it.';
  }
  if (kind === 'steer' && record.status === 'queued') {
    return 'The provider reported this steering submission as queued; the receipt proves queuing only.';
  }
  if (record.status === 'accepted') return 'The bridge accepted this message request; the server history has not carried it back yet.';
  if (record.status === 'queued') return 'The bridge reported this message request as queued; the receipt proves queuing only.';
  if (record.status === 'failed') return record.error || 'The bridge refused this request.';
  return 'No definite outcome yet' + (record.error ? ' · ' + record.error : '')
    + '. It is not retried automatically; the same id is reused on a retry.';
}

/* The immediate, non-intrusive readout shown in the transcript before the
   first await resolves: the reader's own text with its honest delivery state,
   so the first send is never invisible and a retry is never a second turn. */
function pendingDeliveryNode(record, kind, sessionId) {
  const wrapper = node('article', 'wf-msg wf-msg-user');
  wrapper.setAttribute('data-pending-delivery', kind + ':' + record.status);
  const head = node('div', 'wf-msg-head', 'You');
  head.appendChild(textNode(' · '));
  const chip = node('span', 'wf-msg-when', pendingLabel(kind, record.status));
  chip.setAttribute('title', pendingNote(kind, record));
  head.appendChild(chip);
  wrapper.appendChild(head);
  renderRich(wrapper, record.text);
  if (record.status === 'waiting' || record.status === 'unknown') {
    const tools = node('div', 'wf-msg-tools');
    const discard = button('wf-link', kind === 'steer' ? 'Discard this unconfirmed steer' : 'Discard this unconfirmed send');
    discard.setAttribute('title', 'Forget the unconfirmed record in this browser. Your text stays in the box; nothing is sent.');
    discard.onclick = function () { discardPending(sessionId, kind); };
    tools.appendChild(discard);
    wrapper.appendChild(tools);
  }
  return wrapper;
}

export function pendingDeliveryNodes() {
  const list = [];
  /* A brand-new conversation has no server id until its session is created,
     so its very first send is journaled under the same 'new' key the draft
     store uses and rendered from there. */
  const sessionId = state.activeId || 'new';
  const record = sendRecord(sessionId);
  if (pendingLive(record)) list.push(pendingDeliveryNode(record, 'send', sessionId));
  const steer = state.activeId ? steeringRecord(sessionId) : null;
  if (steer && (steer.status === 'sending' || steer.status === 'waiting' || steer.status === 'unknown')) {
    list.push(pendingDeliveryNode(steer, 'steer', sessionId));
  }
  return list;
}
