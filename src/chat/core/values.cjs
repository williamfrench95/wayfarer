'use strict';

// Small value checks and the request identity that makes a repeated send idempotent.

const crypto = require('node:crypto');

const isUuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const textOf = (value, limit) => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, limit) : '';

// --- Normal-send idempotency identity ---------------------------------------------------------
// A dashboard send may carry one optional `clientRequestId` (UUID). The parent deduplicates it by a
// SHA-256 digest of the FULL normalized request: the accepted text plus the server-resolved
// provider/model/effort/mode/allowEdits. The journal never stores the user's text.
function requestIdentityOf(value) {
  const canonical = JSON.stringify([value.text, value.requested, value.model, value.effort,
    value.mode, value.allowEdits === true]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const REQUEST_IDENTITY_RE = /^[0-9a-f]{64}$/;

// The durable normal-send receipt journal is re-validated on every load and never evicted: an
// entry with a usable clientRequestId keeps a fail-closed identity if its stored digest is
// malformed, so a replay of that id is refused with request_id_conflict rather than re-executed.
const normalizeRequestReceipts = value => {
  if (!Array.isArray(value)) return [];
  const kept = [];
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || !isUuid(entry.clientRequestId)) continue;
    if (seen.has(entry.clientRequestId)) continue;
    seen.add(entry.clientRequestId);
    kept.push({
      clientRequestId: entry.clientRequestId,
      identity: typeof entry.identity === 'string' && REQUEST_IDENTITY_RE.test(entry.identity)
        ? entry.identity : '!malformed',
      turnId: isUuid(entry.turnId) ? entry.turnId : null,
      messageId: isUuid(entry.messageId) ? entry.messageId : null,
      createdAt: Number(entry.createdAt) || Date.now(),
    });
  }
  return kept;
};

/** The accepted receipt a duplicate send replays: the original ids, never a new provider turn. */
const requestReceiptBody = (session, receipt, replayed) => ({ sessionId: session.id,
  turnId: receipt.turnId, clientRequestId: receipt.clientRequestId,
  ...(replayed ? { replayed: true } : {}) });

const requestReceiptOf = (session, clientRequestId) =>
  (Array.isArray(session.requestReceipts) ? session.requestReceipts : [])
    .find(record => record && record.clientRequestId === clientRequestId) || null;

module.exports = {
  isUuid, textOf, requestIdentityOf, REQUEST_IDENTITY_RE, normalizeRequestReceipts, requestReceiptBody,
  requestReceiptOf,
};
