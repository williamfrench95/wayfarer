'use strict';

// Mid-turn steering receipts and their anchors inside the assistant answer.

const crypto = require('node:crypto');
const { STEER_RECEIPT_LIMIT, TEXT_LIMIT } = require('./limits.cjs');
const { isUuid } = require('./values.cjs');

const STEER_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;

// A delivery state is always explicit: pending before the adapter was asked, accepted when the
// provider acknowledged the running turn, queued when the adapter scheduled it, and failed/unknown
// when the outcome is not a clean delivery. Only the two delivered states may ever be replayed.
const STEERING_STATUSES = Object.freeze(['pending', 'accepted', 'queued', 'failed', 'unknown']);

const STEERING_REPLAY_EXCLUDED = new Set(['pending', 'failed', 'unknown']);

// A thrown steering refusal is a definite failure only when the adapter says delivery never happened.
// Codex uses `cockpit_steer_unavailable` for that; Claude's preflight steer refusals are explicit too.
// Any other throw, including `cockpit_steer_indeterminate`, may follow a written frame.
const STEER_REFUSAL_CODES = new Set([
  'cockpit_steer_unavailable', 'invalid_steer_text', 'steer_text_too_large', 'invalid_steer_id', 'run_not_active',
]);

// JavaScript UTF-16 offsets and a content-free proof of the admission prefix.
// Replaced or truncated text must never inherit an unverified chronology position.
const steeringPrefixHash = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function steeringAnchorOf(marker) {
  const hash = typeof marker?.assistantPrefixHash === 'string'
    && /^[a-f0-9]{64}$/.test(marker.assistantPrefixHash) ? marker.assistantPrefixHash : null;
  if (!hash && !Object.hasOwn(marker || {}, 'assistantOffset')) return {};
  return { assistantOffset: hash && Number.isSafeInteger(marker.assistantOffset)
    && marker.assistantOffset >= 0 && marker.assistantOffset <= TEXT_LIMIT ? marker.assistantOffset : null,
    ...(hash ? { assistantPrefixHash: hash } : {}) };
}

function normalizeSteeringMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.role !== 'assistant' || !isUuid(message.turnId)) delete message.turnId;
  const marker = message.steering;
  if (marker && typeof marker.id === 'string' && STEER_ID_RE.test(marker.id)
    && isUuid(marker.turnId) && STEERING_STATUSES.includes(marker.status)) {
    message.steering = { id: marker.id, turnId: marker.turnId, status: marker.status,
      provider: typeof marker.provider === 'string' && marker.provider ? marker.provider.slice(0, 40) : null,
      ...(typeof marker.reason === 'string' && marker.reason ? { reason: marker.reason.slice(0, 60) } : {}),
      ...steeringAnchorOf(marker) };
  } else delete message.steering;
}

function validateSteeringPositions(session, turnId, content) {
  for (const message of session.messages || []) {
    const marker = message.steering;
    if (!marker || marker.turnId !== turnId || !Object.hasOwn(marker, 'assistantOffset')) continue;
    const anchor = steeringAnchorOf(marker);
    if (anchor.assistantOffset === null || typeof content !== 'string'
      || anchor.assistantOffset > content.length
      || steeringPrefixHash(content.slice(0, anchor.assistantOffset)) !== anchor.assistantPrefixHash) {
      marker.assistantOffset = null;
    }
  }
}

/** Keep the newest bounded receipt window, but never evict the running turn's own receipts. */
const trimSteerings = (session, keepTurnId) => {
  const list = Array.isArray(session.steerings) ? session.steerings : (session.steerings = []);
  if (list.length <= STEER_RECEIPT_LIMIT) return;
  const removable = list.filter(record => record.turnId !== keepTurnId)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const record of removable) {
    if (list.length <= STEER_RECEIPT_LIMIT) break;
    const index = list.indexOf(record);
    if (index >= 0) list.splice(index, 1);
  }
};

module.exports = {
  STEER_ID_RE, STEERING_STATUSES, STEERING_REPLAY_EXCLUDED, STEER_REFUSAL_CODES, steeringPrefixHash,
  steeringAnchorOf, normalizeSteeringMessage, validateSteeringPositions, trimSteerings,
};
