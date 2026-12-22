// The line under the composer that says what pressing send will do.

import { el } from '../core/elements.js';
import { turnWaiting } from '../core/session-view.js';
import { state } from '../core/state.js';
import { sendRecord, sendUncertain } from '../delivery/records.js';
import { steeringInfo, steeringRecord } from '../delivery/steering.js';
import { modeHint } from './route.js';

function steeringNote(record) {
  if (!record) return '';
  if (record.status === 'sending') return 'Steering · sending to the running provider';
  if (record.status === 'waiting') return 'Steering not confirmed · waiting for the bridge · press send to retry the same request';
  if (record.status === 'unknown') return 'Steering delivery unconfirmed · not retried automatically · press send to retry the same request';
  if (record.status === 'failed') return 'Steering failed · ' + (record.error || 'the bridge refused it') + ' · your message is kept';
  /* An accepted receipt is the provider taking the text into the running
     turn; a queued receipt proves queuing and nothing more. Neither is proof
     the provider finished acting on it, and the wording never claims so. */
  if (record.status === 'accepted') return 'Steering accepted by the provider · the running turn takes it';
  if (record.status === 'queued') return 'Steering queued by the provider · the receipt proves queuing only';
  return '';
}

export function syncHint(steer, waiting) {
  if (!el.hint) return;
  const record = steeringRecord();
  const note = steeringNote(record);
  if (el.hint.classList) {
    el.hint.classList.remove('wf-steer-note', 'wf-steer-error');
  } else {
    el.hint.className = 'wf-hint';
  }
  /* A steering submission owns the hint while it is unresolved, refused, or
     just acknowledged: the running-turn status line stays the server's turn
     state, so the steer feedback has to live here where it is always read. */
  if (note && (waiting || record.status === 'failed' || record.status === 'accepted' || record.status === 'queued')) {
    if (el.hint.classList) el.hint.classList.add(record.status === 'failed' ? 'wf-steer-error' : 'wf-steer-note');
    el.hint.textContent = note;
    return;
  }
  /* A normal message with no definite outcome owns the hint the same way: the
     reader is told, before anything else, that the same request is retried
     under the same id and that nothing starts a second turn behind it. */
  const turnRecord = sendRecord();
  if (sendUncertain(turnRecord)) {
    if (el.hint.classList) el.hint.classList.add('wf-steer-note');
    el.hint.textContent = 'Delivery unconfirmed · not retried automatically · press send to retry the same request, or discard it';
    return;
  }
  if (turnRecord && turnRecord.status === 'accepted' && !state.turn) {
    if (el.hint.classList) el.hint.classList.add('wf-steer-note');
    el.hint.textContent = 'Accepted by bridge · waiting for the server history to carry this message';
    return;
  }
  if (steer) {
    const info = steeringInfo();
    if (el.hint.classList) el.hint.classList.add('wf-steer-note');
    el.hint.textContent = 'Sends to the running provider' + (info.provider ? ' · ' + info.provider : '')
      + ' · steers the current turn, no new turn';
    return;
  }
  if (state.turn && !state.pending.length && !turnWaiting(state.turn) && !steeringInfo().available) {
    const reason = steeringInfo().reason;
    if (el.hint.classList) el.hint.classList.add('wf-steer-note');
    el.hint.textContent = reason
      ? 'Steering unavailable for this running turn · ' + reason
      : 'This running provider does not accept steering here · stop it or wait for the turn to finish';
    return;
  }
  el.hint.textContent = modeHint();
}
