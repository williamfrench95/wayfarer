'use strict';

// Reading memory requests and shaping the rows a memory route returns.

const { ChatError } = require('../core/errors.cjs');
const { MEMORY_SCOPES } = require('../core/limits.cjs');
const { textOf } = require('../core/values.cjs');

/** The one public view of a memory row: content is bounded and there is never a hidden column. */
const publicMemory = row => ({ id: row.id, scope: row.scope, content: row.content,
  projectId: row.projectId == null ? null : row.projectId,
  sessionId: row.sessionId == null ? null : row.sessionId,
  provider: row.provider == null ? null : row.provider,
  source: row.source, confidence: row.confidence, userConfirmed: row.userConfirmed === true,
  status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt,
  forgottenAt: row.forgottenAt == null ? null : row.forgottenAt,
  forgottenReason: row.forgottenReason == null ? null : row.forgottenReason });

const publicProposal = row => ({ id: row.id, status: row.status, scope: row.scope, content: row.content,
  projectId: row.projectId == null ? null : row.projectId,
  sessionId: row.sessionId == null ? null : row.sessionId,
  provider: row.provider == null ? null : row.provider,
  source: row.source, confidence: row.confidence, userConfirmed: row.userConfirmed === true,
  memoryId: row.memoryId == null ? null : row.memoryId, note: row.note == null ? null : row.note,
  createdAt: row.createdAt, updatedAt: row.updatedAt,
  reviewedAt: row.reviewedAt == null ? null : row.reviewedAt,
  reviewer: row.reviewer == null ? null : row.reviewer,
  reviewNote: row.reviewNote == null ? null : row.reviewNote });

const memoryErrorOf = error => {
  if (error instanceof ChatError) return error;
  const code = error && error.code ? String(error.code) : 'memory_error';
  if (code === 'bounds' || code === 'validation') return new ChatError(400, 'memory_' + code, 'The memory request was rejected.');
  if (code === 'not_found') return new ChatError(404, 'memory_not_found', 'Unknown memory record.');
  if (code === 'conflict') return new ChatError(409, 'memory_conflict', 'The memory record is no longer writable.');
  if (code === 'closed') return new ChatError(503, 'memory_unavailable', 'The cockpit memory ledger is closed.');
  return new ChatError(500, 'memory_error', 'The memory request could not be completed.');
};

const memorySearchPlan = url => {
  const scope = url.searchParams.get('scope');
  if (scope !== null && !MEMORY_SCOPES.has(scope)) throw new ChatError(400, 'memory_scope_invalid', 'Unknown memory scope.');
  const projectId = textOf(url.searchParams.get('projectId'), 200);
  const sessionId = textOf(url.searchParams.get('sessionId'), 200);
  const raw = url.searchParams.get('limit');
  const parsed = raw === null ? 20 : (/^\d{1,3}$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new ChatError(400, 'memory_limit_invalid', 'limit must be an integer between 1 and 100.');
  return { scope, projectId, sessionId, limit: parsed };
};

module.exports = { publicMemory, publicProposal, memoryErrorOf, memorySearchPlan };
