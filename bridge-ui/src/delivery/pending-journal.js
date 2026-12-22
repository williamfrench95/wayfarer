// The bounded journal of unconfirmed deliveries.

import { KEY_PENDING, PENDING_LIMIT } from '../core/constants.js';
import { state } from '../core/state.js';

/* The journal is bounded by refusal, never by eviction: an unresolved record
   is the only copy of its idempotency id, so it is never silently dropped.
   Settled records (a definite outcome that history has already reconciled)
   may be retired to make room, and a full journal refuses a new submission
   with a named reason instead of discarding an old id. */
function pendingCount() {
  return Object.keys(state.steering).length + Object.keys(state.pendingSend).length;
}

function recordSettled(record) {
  return !!record && record.status !== 'sending' && record.status !== 'waiting' && record.status !== 'unknown';
}

function retireSettled() {
  const candidates = [];
  for (const key of Object.keys(state.steering)) if (recordSettled(state.steering[key])) candidates.push({ map: state.steering, key: key, at: state.steering[key].at || 0 });
  for (const sendKey of Object.keys(state.pendingSend)) if (recordSettled(state.pendingSend[sendKey])) candidates.push({ map: state.pendingSend, key: sendKey, at: state.pendingSend[sendKey].at || 0 });
  candidates.sort(function (a, b) { return a.at - b.at; });
  let retired = 0;
  for (const entry of candidates) { delete entry.map[entry.key]; retired += 1; }
  return retired;
}

/* A full journal is not a silently dropping one: settled records are retired
   first, and if that still leaves no room the caller refuses the new write. */
export function journalHasRoom() {
  if (pendingCount() < PENDING_LIMIT) return true;
  return retireSettled() > 0 && pendingCount() < PENDING_LIMIT;
}

export function journalFullText() {
  return 'This browser is holding ' + pendingCount() + ' unconfirmed deliveries (limit ' + PENDING_LIMIT
    + '). Resolve or discard one of them before sending again; your text is kept.';
}

/* Durability is verified, not assumed: the write must read back byte-for-byte
   or the caller is told the record is not reload-safe. */
export function persistPending() {
  let payload;
  try { payload = JSON.stringify({ steering: state.steering, sends: state.pendingSend }); }
  catch (error) { return false; }
  try {
    window.localStorage.setItem(KEY_PENDING, payload);
    return window.localStorage.getItem(KEY_PENDING) === payload;
  } catch (error) { return false; }
}
