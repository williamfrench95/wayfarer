// Validates and restores the unconfirmed deliveries kept in this browser.

import {
  DRAFT_LIMIT, EFFORTS, KEY_PENDING, MODES, PENDING_SEND_STATUS, PENDING_STEER_STATUS
} from '../core/constants.js';
import { isNumber, isObject, text } from '../core/format.js';
import { recall } from '../core/storage.js';

/* One submission with no definite outcome yet is kept per conversation, in
   this browser only. The record names the exact idempotency id the retry must
   reuse, the exact text and the FROZEN request it was submitted with, the
   turn a steer targets, and its own status; a reload restores it so the same
   write is never re-issued under a fresh id or with a changed route. Nothing
   secret is stored: no dashboard token, no provider payload, no transcript
   beyond the exact text the reader themselves typed. */
export function freezeRequest(raw) {
  if (!isObject(raw)) return null;
  const mode = text(raw.mode).trim().toLowerCase();
  if (MODES.indexOf(mode) < 0) return null;
  const provider = text(raw.provider).trim().slice(0, 60) || 'auto';
  const model = raw.model === null || raw.model === undefined || raw.model === ''
    ? null : text(raw.model).trim().slice(0, 120);
  const effort = text(raw.effort).trim().toLowerCase();
  const worktree = raw.worktree === null || raw.worktree === undefined || raw.worktree === ''
    ? null : text(raw.worktree).trim().slice(0, 4096);
  return {
    provider: provider,
    model: model || null,
    mode: mode,
    effort: EFFORTS.indexOf(effort) >= 0 ? effort : null,
    allowEdits: raw.allowEdits === true,
    worktree: provider === 'dsh' ? (worktree || null) : null
  };
}

function pendingRecord(raw, allowed) {
  if (!isObject(raw)) return null;
  const id = text(raw.id).trim();
  const body = typeof raw.text === 'string' ? raw.text.slice(0, DRAFT_LIMIT) : '';
  const status = text(raw.status).toLowerCase().trim();
  if (!id || id.length > 80 || !body || allowed.indexOf(status) < 0) return null;
  const record = { id: id, text: body, status: status, at: isNumber(raw.at) ? raw.at : Date.now() };
  /* A record restored from a previous page load can never still be in flight:
     the request that owned it is gone, so its outcome is unknown rather than
     sending. The id is kept so a retry reuses it. */
  if (record.status === 'sending') record.status = 'waiting';
  const turnId = text(raw.expectedTurnId).trim();
  if (turnId) record.expectedTurnId = turnId;
  const error = text(raw.error).trim().slice(0, 400);
  if (error) record.error = error;
  /* The request is frozen with the id: a reloaded record is retried with the
     exact provider/model/mode/effort/allowEdits it was first sent with, never
     with whatever the controls happen to read later. */
  record.request = freezeRequest(raw.request);
  if (!record.request) record.status = 'waiting';
  /* The exact endpoint the first attempt used, so a retry after a reload can
     never be re-pointed at a different route by a changed advertisement. */
  const route = text(raw.route).trim().toLowerCase();
  if (route === 'messages' || route === 'turns') record.route = route;
  return record;
}

function restorePending(raw, allowed) {
  const out = {};
  if (!isObject(raw)) return out;
  for (const key of Object.keys(raw)) {
    const sessionId = text(key).trim();
    if (!sessionId || sessionId.length > 128 || sessionId.indexOf('__') === 0) continue;
    const record = pendingRecord(raw[key], allowed);
    if (record) out[sessionId] = record;
  }
  return out;
}

export const pendingJournal = (function () {
  let value = { steering: {}, sends: {} };
  try {
    const parsed = JSON.parse(recall(KEY_PENDING) || 'null');
    if (isObject(parsed)) {
      value.steering = restorePending(parsed.steering, PENDING_STEER_STATUS);
      value.sends = restorePending(parsed.sends, PENDING_SEND_STATUS);
    }
  } catch (error) { value = { steering: {}, sends: {} }; }
  return value;
})();
