'use strict';

// The durable service-write journal: canonical digests, validation and approval wording.

const crypto = require('node:crypto');
const { INTERACTION_TEXT_LIMIT } = require('./limits.cjs');
const { isUuid } = require('./values.cjs');

// --- Service-write idempotency key material ---------------------------------------------------
// The journal keys a write by its operationId plus a SHA-256 digest of the FULL, key-sorted
// canonical serialization of the validated arguments. The digest binds a much larger payload (a
// PR/merge-commit body up to the sibling's 64 KiB bound) without duplicating that private text in
// the stored journal.
function serviceCanonicalText(value) {
  return JSON.stringify(Object.keys(value).sort().map(key => [key, value[key]]));
}

function serviceCanonicalDigest(value) {
  return crypto.createHash('sha256').update(serviceCanonicalText(value), 'utf8').digest('hex');
}

const SERVICE_CANONICAL_DIGEST_RE = /^[0-9a-f]{64}$/;

// A fail-closed tombstone for a record whose canonical material is malformed: it can never equal a
// real digest, so a duplicate operationId is refused rather than replayed.
const SERVICE_CANONICAL_MALFORMED = '!malformed';

// A legacy record stored the plaintext canonical JSON. Hashing that exact string reproduces the new
// digest, so an on-disk journal from the previous revision stays compatible. Above this bound the
// record is kept as a fail-closed tombstone instead.
const SERVICE_CANONICAL_LEGACY_LIMIT = 256 * 1024;

// The durable service-write journal is re-validated on every load. An `executing` record means the
// process died (or the store was cut) while a write was in flight: its outcome is genuinely unknown,
// so it is recovered as `unknown` and can never be replayed. Records are NEVER evicted or dropped
// here: an unrecognized status becomes `unknown`, and a malformed canonical becomes a fail-closed
// tombstone, so no operationId can ever silently reappear as a fresh, replayable write.
const SERVICE_JOURNAL_STATUSES = ['completed', 'refused', 'unknown'];

const normalizeServiceJournal = value => {
  if (!Array.isArray(value)) return [];
  const kept = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || !isUuid(entry.operationId)) continue;
    const executing = entry.status === 'executing';
    // A new-format digest is used as-is; a legacy plaintext canonical is hashed into the new form;
    // anything else is a fail-closed tombstone that refuses a duplicate rather than allowing one.
    let canonical = SERVICE_CANONICAL_MALFORMED;
    if (typeof entry.canonical === 'string') {
      if (SERVICE_CANONICAL_DIGEST_RE.test(entry.canonical)) canonical = entry.canonical;
      else if (entry.canonical.length > 0 && entry.canonical.length <= SERVICE_CANONICAL_LEGACY_LIMIT) {
        canonical = crypto.createHash('sha256').update(entry.canonical, 'utf8').digest('hex');
      }
    }
    const status = executing ? 'unknown'
      : (SERVICE_JOURNAL_STATUSES.includes(entry.status) ? entry.status : 'unknown');
    kept.push({
      operationId: entry.operationId,
      canonical,
      service: entry.service === 'github' || entry.service === 'netlify' ? entry.service : null,
      operation: typeof entry.operation === 'string' ? entry.operation.slice(0, 64) : null,
      status,
      provider: entry.provider === 'github' || entry.provider === 'netlify' ? entry.provider : null,
      resultText: typeof entry.resultText === 'string' ? entry.resultText.slice(0, INTERACTION_TEXT_LIMIT) : null,
      isError: entry.isError === true,
      httpStatus: Number.isInteger(entry.httpStatus) ? entry.httpStatus : null,
      outcomeUnknown: entry.outcomeUnknown === true || executing || status === 'unknown',
      createdAt: Number(entry.createdAt) || Date.now(),
      completedAt: Number(entry.completedAt) || null,
    });
  }
  // Never evict: the append path refuses when the journal is full, so a legitimately full journal
  // stays full across a restart, and an oversized malformed file keeps every record (fail closed).
  return kept;
};

const serviceJournalOf = session => (Array.isArray(session.serviceWrites)
  ? session.serviceWrites : (session.serviceWrites = []));

const serviceJournalFind = (session, operationId) =>
  serviceJournalOf(session).find(entry => entry && entry.operationId === operationId) || null;

const persistenceNote = persisted => (persisted ? ''
  : ' (the durable write journal could not be updated; after a restart this operation reads as outcome-unknown and is never replayed)');

/** A concise human line and the concrete action details the user is asked to approve. */
const describeServiceWrite = value => {
  if (value.operation === 'pull_request_create') {
    return `Open a GitHub pull request in ${value.repository} (${value.head} -> ${value.base}).`;
  }
  if (value.operation === 'pull_request_update') {
    return `Update GitHub pull request #${value.number} in ${value.repository}.`;
  }
  if (value.operation === 'pull_request_merge') {
    return `Merge GitHub pull request #${value.number} in ${value.repository} at ${value.sha}.`;
  }
  // The sibling never sends a branch, so this is the site's default PRODUCTION build; the label is
  // stated explicitly so the user approves exactly that, not an ambiguous "a build".
  return `Trigger a Netlify PRODUCTION build for site ${value.siteId} (no branch specified, so this`
    + ' is the site\'s default production build).';
};

const describeServiceWriteDetails = value => {
  const details = { service: value.service, operation: value.operation, operationId: value.operationId };
  if (value.repository !== undefined) details.target = value.repository;
  if (value.siteId !== undefined) details.target = value.siteId;
  if (value.number !== undefined) details.number = value.number;
  if (value.head !== undefined) details.head = value.head;
  if (value.base !== undefined) details.base = value.base;
  if (value.title !== undefined) details.title = value.title;
  if (value.sha !== undefined) details.expectedSha = value.sha;
  if (value.merge_method !== undefined) details.mergeMethod = value.merge_method;
  if (value.commit_title !== undefined) details.commitTitle = value.commit_title;
  if (value.commit_message !== undefined) details.commitMessage = value.commit_message;
  if (value.draft !== undefined) details.draft = value.draft;
  if (value.clear_cache !== undefined) details.clearCache = value.clear_cache;
  if (value.body !== undefined) details.body = value.body;
  if (value.operation === 'build_create') {
    // Netlify's production context is implied by the omitted branch; make it explicit in the
    // approval rather than leaving it to be inferred.
    details.buildContext = 'production';
    details.branch = null;
  }
  return details;
};

module.exports = {
  serviceCanonicalDigest, normalizeServiceJournal, serviceJournalOf, serviceJournalFind, persistenceNote,
  describeServiceWrite, describeServiceWriteDetails,
};
