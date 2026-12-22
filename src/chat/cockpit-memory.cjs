'use strict';

/*
 * Cockpit memory ledger — the canonical durable store behind the cockpit
 * dashboard: facts the operator or a session pinned (global preferences,
 * project facts, session state, provider resume points) plus the review queue
 * that guards every durable write.
 *
 * Frozen API:
 *
 *   createMemoryLedger({ dbPath = ':memory:', now = Date.now }) -> ledger
 *
 *   ledger.remember({ scope, content, projectId, sessionId, provider,
 *                     source|provenance, confidence, userConfirmed })  -> row
 *   ledger.update(id, patch)                                        -> row
 *   ledger.forget(id, reason)                                       -> row
 *   ledger.get(id)                                                  -> row | null
 *   ledger.search({ query, scopes, projectId, sessionId, limit })   -> [{...row, score}]
 *   ledger.propose({ ...remember fields, memoryId, note })          -> proposal
 *   ledger.listProposals({ status, scope, projectId, sessionId, limit }) -> [proposal]
 *   ledger.acceptProposal(id, { reviewer, note }) -> { proposal, memory }
 *   ledger.rejectProposal(id, { reviewer, note }) -> proposal
 *   ledger.snapshot() -> bounded counts and settings, never content
 *   ledger.close()
 *
 * Row shape: { id, scope, content, projectId, sessionId, provider, source,
 * confidence, userConfirmed, status, createdAt, updatedAt, forgottenAt,
 * forgottenReason }. `source` is the provenance string (input may call it
 * `provenance`); identifiers that do not apply to a row stay null. Forgetting
 * keeps the row, its content and its timestamps and only removes it from
 * search; nothing is ever deleted. A pending proposal carries `memoryId` only
 * when it targets an existing row, and a reviewed proposal records who
 * reviewed it.
 *
 * Safety, each property covered by cockpit-memory.test.cjs:
 *
 *   * One node:sqlite DatabaseSync handle per ledger and nothing else. Every
 *     statement is parameterized, so no caller string is ever SQL.
 *   * Every mutation and every proposal acceptance runs inside
 *     BEGIN IMMEDIATE/COMMIT with rollback on error, so writers serialize and
 *     a failure leaves the ledger exactly as it was.
 *   * WAL and a busy timeout are set before the schema, so readers keep
 *     working while a writer holds the lock.
 *   * memory_fts is an external-content FTS5 index over memory.content kept in
 *     step by triggers: rewritten, deleted or forgotten rows cannot leak into
 *     results. Search text is tokenized and every token is quoted, so FTS5
 *     syntax typed by a user is data and never operators ('"', 'NEAR(', '*'
 *     and SQL fragments degrade to ordinary tokens or to no hits).
 *   * Content, query, limit, note and reason are bounded (LIMITS); results are
 *     ordered by bm25 then rowid and capped by `limit`.
 *   * The ledger opens no socket, spawns no child process, reads no secret,
 *     falls back to no JSON file, and writes nothing by itself: prompts,
 *     transcripts and environment values only ever enter through remember()
 *     or an accepted proposal.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;
const SCOPES = ['global_preference', 'project_fact', 'session_state', 'provider_resume'];
const PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected'];
const BUSY_TIMEOUT_MS = 5000;
const LIMITS = {
  content: 4000,
  query: 512,
  tokens: 16,
  token: 64,
  identifier: 200,
  reason: 200,
  note: 1000,
  limit: 100,
  defaultLimit: 20,
};

// Patch fields reach columns through this fixed table, never through caller text.
const COLUMN = {
  scope: 'scope',
  content: 'content',
  projectId: 'project_id',
  sessionId: 'session_id',
  provider: 'provider',
  source: 'source',
  confidence: 'confidence',
  userConfirmed: 'user_confirmed',
};
const PATCH_KEYS = Object.keys(COLUMN);
const REVIEW_KEYS = ['reviewer', 'note', 'reason'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('global_preference','project_fact','session_state','provider_resume')),
  content TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT,
  provider TEXT,
  source TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  user_confirmed INTEGER NOT NULL CHECK (user_confirmed IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('active','forgotten')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  forgotten_at INTEGER,
  forgotten_reason TEXT
);
CREATE INDEX IF NOT EXISTS memory_scope_idx ON memory(scope, status, id);
CREATE INDEX IF NOT EXISTS memory_project_idx ON memory(project_id, status);
CREATE INDEX IF NOT EXISTS memory_session_idx ON memory(session_id, status);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(content, content='memory', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS memory_ai AFTER INSERT ON memory BEGIN
  INSERT INTO memory_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER IF NOT EXISTS memory_au AFTER UPDATE ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO memory_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER IF NOT EXISTS memory_ad AFTER DELETE ON memory BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TABLE IF NOT EXISTS proposal (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected')),
  scope TEXT NOT NULL CHECK (scope IN ('global_preference','project_fact','session_state','provider_resume')),
  content TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT,
  provider TEXT,
  source TEXT NOT NULL,
  confidence REAL NOT NULL,
  user_confirmed INTEGER NOT NULL,
  memory_id TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  reviewer TEXT,
  review_note TEXT
);
CREATE INDEX IF NOT EXISTS proposal_status_idx ON proposal(status, created_at, id);
`;

class MemoryLedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryLedgerError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new MemoryLedgerError(code, message);
}

function asId(value, field) {
  if (typeof value !== 'string' || value.trim() === '') fail('validation', field + ' must be a non-empty string');
  return value.trim();
}

function asText(value, field, options = {}) {
  const { required = false, max = LIMITS.identifier } = options;
  if (value == null || value === '') {
    if (required) fail('validation', field + ' is required');
    return null;
  }
  if (typeof value !== 'string') fail('validation', field + ' must be a string');
  const text = value.trim();
  if (text === '') {
    if (required) fail('validation', field + ' is required');
    return null;
  }
  if (text.length > max) fail('bounds', field + ' exceeds ' + max + ' characters');
  return text;
}

function asScope(value) {
  if (typeof value !== 'string' || !SCOPES.includes(value)) fail('validation', 'scope must be one of ' + SCOPES.join(', '));
  return value;
}

function asConfidence(value, fallback = 0.5) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail('validation', 'confidence must be a number between 0 and 1');
  }
  return value;
}

function asFlag(value) {
  if (value == null) return 0;
  if (typeof value !== 'boolean') fail('validation', 'userConfirmed must be a boolean');
  return value ? 1 : 0;
}

function asLimit(value, fallback = LIMITS.defaultLimit) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < 1) fail('validation', 'limit must be a positive integer');
  return Math.min(value, LIMITS.limit);
}

function asOptionalId(value, field) {
  return value == null ? null : asText(value, field, { required: true });
}

function normalizeMemoryInput(input, label, extras = []) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) fail('validation', label + ' must be an object');
  for (const key of Object.keys(input)) {
    if (!PATCH_KEYS.includes(key) && key !== 'provenance' && !extras.includes(key)) fail('validation', 'unknown ' + label + ' field ' + key);
  }
  return {
    scope: asScope(input.scope),
    content: asText(input.content, 'content', { required: true, max: LIMITS.content }),
    projectId: asText(input.projectId, 'projectId'),
    sessionId: asText(input.sessionId, 'sessionId'),
    provider: asText(input.provider, 'provider'),
    source: asText(input.source != null ? input.source : input.provenance, 'source') || 'unspecified',
    confidence: asConfidence(input.confidence),
    userConfirmed: asFlag(input.userConfirmed),
  };
}

function normalizePatch(patch) {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) fail('validation', 'patch must be an object');
  const out = {};
  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.includes(key) && key !== 'provenance') fail('validation', 'unknown patch field ' + key);
  }
  if ('scope' in patch) out.scope = asScope(patch.scope);
  if ('content' in patch) out.content = asText(patch.content, 'content', { required: true, max: LIMITS.content });
  if ('projectId' in patch) out.projectId = asText(patch.projectId, 'projectId');
  if ('sessionId' in patch) out.sessionId = asText(patch.sessionId, 'sessionId');
  if ('provider' in patch) out.provider = asText(patch.provider, 'provider');
  if ('source' in patch || 'provenance' in patch) {
    out.source = asText(patch.source != null ? patch.source : patch.provenance, 'source', { required: true }) || 'unspecified';
  }
  if ('confidence' in patch) out.confidence = asConfidence(patch.confidence);
  if ('userConfirmed' in patch) out.userConfirmed = asFlag(patch.userConfirmed);
  return out;
}

function normalizeReview(review) {
  if (review == null) return { reviewer: null, note: null };
  if (typeof review !== 'object' || Array.isArray(review)) fail('validation', 'review must be an object');
  for (const key of Object.keys(review)) {
    if (!REVIEW_KEYS.includes(key)) fail('validation', 'unknown review field ' + key);
  }
  return {
    reviewer: asText(review.reviewer, 'reviewer'),
    note: asText(review.note != null ? review.note : review.reason, 'note', { max: LIMITS.note }),
  };
}

// FTS5 only ever receives quoted, prefixed tokens: user text cannot be syntax.
const TOKEN_RE = /[\p{L}\p{N}_]+/gu;
function ftsExpression(query) {
  if (typeof query !== 'string') fail('validation', 'query must be a string');
  const raw = query.length > LIMITS.query ? query.slice(0, LIMITS.query) : query;
  const tokens = (raw.match(TOKEN_RE) || [])
    .map(token => (token.length > LIMITS.token ? token.slice(0, LIMITS.token) : token))
    .slice(0, LIMITS.tokens);
  return tokens.map(token => '"' + token + '"*').join(' ');
}

function memoryRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    content: row.content,
    projectId: row.project_id === undefined ? null : row.project_id,
    sessionId: row.session_id === undefined ? null : row.session_id,
    provider: row.provider === undefined ? null : row.provider,
    source: row.source,
    confidence: row.confidence,
    userConfirmed: row.user_confirmed === 1,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    forgottenAt: row.forgotten_at === undefined ? null : row.forgotten_at,
    forgottenReason: row.forgotten_reason === undefined ? null : row.forgotten_reason,
  };
}

function proposalRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    scope: row.scope,
    content: row.content,
    projectId: row.project_id === undefined ? null : row.project_id,
    sessionId: row.session_id === undefined ? null : row.session_id,
    provider: row.provider === undefined ? null : row.provider,
    source: row.source,
    confidence: row.confidence,
    userConfirmed: row.user_confirmed === 1,
    memoryId: row.memory_id === undefined ? null : row.memory_id,
    note: row.note === undefined ? null : row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reviewedAt: row.reviewed_at === undefined ? null : row.reviewed_at,
    reviewer: row.reviewer === undefined ? null : row.reviewer,
    reviewNote: row.review_note === undefined ? null : row.review_note,
  };
}

function createMemoryLedger(options = {}) {
  if (options == null || typeof options !== 'object' || Array.isArray(options)) fail('validation', 'options must be an object');
  const dbPath = options.dbPath == null ? ':memory:' : options.dbPath;
  if (typeof dbPath !== 'string' || dbPath.trim() === '') fail('validation', 'dbPath must be a non-empty string');
  if (options.now != null && typeof options.now !== 'function' && !Number.isFinite(options.now)) {
    fail('validation', 'now must be a function or a finite epoch-ms number');
  }
  const fixedNow = options.now != null && typeof options.now !== 'function' ? Math.trunc(options.now) : null;
  const clock = typeof options.now === 'function' ? options.now : () => (fixedNow === null ? Date.now() : fixedNow);

  const resolvedPath = dbPath === ':memory:' ? dbPath : path.resolve(dbPath);
  if (resolvedPath !== ':memory:') fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA busy_timeout = ' + BUSY_TIMEOUT_MS);
  const journalMode = db.prepare('PRAGMA journal_mode = WAL').get().journal_mode;
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(SCHEMA);
  db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));

  let depth = 0;
  let closed = false;

  function assertOpen() {
    if (closed) fail('closed', 'memory ledger is closed');
  }

  function nowMs() {
    const value = Number(clock());
    if (!Number.isFinite(value)) fail('validation', 'now() must return epoch milliseconds');
    return Math.trunc(value);
  }

  function transact(fn) {
    assertOpen();
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth = 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The statement error already unwound the transaction.
      }
      throw err;
    } finally {
      depth = 0;
    }
  }

  function nextId(kind) {
    const row = db.prepare(
      'INSERT INTO counter(name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1 RETURNING value'
    ).get(kind);
    return (kind === 'memory' ? 'mem_' : 'prop_') + row.value;
  }

  function insertMemory(id, value, at) {
    db.prepare(
      'INSERT INTO memory (id, scope, content, project_id, session_id, provider, source, confidence, user_confirmed, status, created_at, updated_at) '
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)"
    ).run(id, value.scope, value.content, value.projectId, value.sessionId, value.provider, value.source, value.confidence, value.userConfirmed, at, at);
  }

  function getById(id) {
    return db.prepare('SELECT * FROM memory WHERE id = ?').get(id);
  }

  function getProposalById(id) {
    return db.prepare('SELECT * FROM proposal WHERE id = ?').get(id);
  }

  return {
    remember(input) {
      assertOpen();
      const value = normalizeMemoryInput(input, 'input');
      return transact(() => {
        const at = nowMs();
        const id = nextId('memory');
        insertMemory(id, value, at);
        return memoryRow(getById(id));
      });
    },

    update(id, patch) {
      assertOpen();
      const targetId = asId(id, 'id');
      const value = normalizePatch(patch);
      return transact(() => {
        const current = getById(targetId);
        if (!current) fail('not_found', 'no memory row ' + targetId);
        if (current.status !== 'active') fail('conflict', 'memory row ' + targetId + ' is forgotten');
        const keys = Object.keys(value);
        if (keys.length === 0) return memoryRow(current);
        const at = nowMs();
        db.prepare('UPDATE memory SET ' + keys.map(key => COLUMN[key] + ' = ?').join(', ') + ', updated_at = ? WHERE id = ?')
          .run(...keys.map(key => value[key]), at, targetId);
        return memoryRow(getById(targetId));
      });
    },

    forget(id, reason) {
      assertOpen();
      const targetId = asId(id, 'id');
      const note = asText(reason, 'reason', { required: true, max: LIMITS.reason });
      return transact(() => {
        const current = getById(targetId);
        if (!current) fail('not_found', 'no memory row ' + targetId);
        if (current.status === 'forgotten') return memoryRow(current);
        const at = nowMs();
        db.prepare("UPDATE memory SET status = 'forgotten', forgotten_at = ?, forgotten_reason = ?, updated_at = ? WHERE id = ?")
          .run(at, note, at, targetId);
        return memoryRow(getById(targetId));
      });
    },

    get(id) {
      assertOpen();
      return memoryRow(getById(asId(id, 'id')));
    },

    search(filters = {}) {
      assertOpen();
      if (filters == null || typeof filters !== 'object' || Array.isArray(filters)) fail('validation', 'search filters must be an object');
      const match = ftsExpression(filters.query);
      const limit = asLimit(filters.limit);
      let scopes = null;
      if (filters.scopes != null) {
        if (!Array.isArray(filters.scopes) || filters.scopes.length === 0) fail('validation', 'scopes must be a non-empty array');
        scopes = filters.scopes.map(asScope);
      }
      const projectId = asOptionalId(filters.projectId, 'projectId');
      const sessionId = asOptionalId(filters.sessionId, 'sessionId');
      if (match === '') return [];
      const where = ['memory_fts MATCH ?', "m.status = 'active'"];
      const params = [match];
      if (scopes) {
        where.push('m.scope IN (' + scopes.map(() => '?').join(', ') + ')');
        params.push(...scopes);
      }
      if (projectId) {
        where.push('m.project_id = ?');
        params.push(projectId);
      }
      if (sessionId) {
        where.push('m.session_id = ?');
        params.push(sessionId);
      }
      params.push(limit);
      const rows = db.prepare(
        'SELECT m.*, bm25(memory_fts) AS score FROM memory_fts JOIN memory m ON m.rowid = memory_fts.rowid WHERE '
        + where.join(' AND ') + ' ORDER BY score, m.rowid LIMIT ?'
      ).all(...params);
      return rows.map(row => Object.assign(memoryRow(row), { score: row.score }));
    },

    propose(input) {
      assertOpen();
      const value = normalizeMemoryInput(input, 'proposal input', ['memoryId', 'note']);
      const targetId = asOptionalId(input.memoryId, 'memoryId');
      const note = asText(input.note, 'note', { max: LIMITS.note });
      return transact(() => {
        if (targetId) {
          const target = getById(targetId);
          if (!target) fail('not_found', 'no memory row ' + targetId);
          if (target.status !== 'active') fail('conflict', 'memory row ' + targetId + ' is forgotten');
        }
        const at = nowMs();
        const id = nextId('proposal');
        db.prepare(
          'INSERT INTO proposal (id, status, scope, content, project_id, session_id, provider, source, confidence, user_confirmed, memory_id, note, created_at, updated_at) '
          + "VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(id, value.scope, value.content, value.projectId, value.sessionId, value.provider, value.source, value.confidence, value.userConfirmed, targetId, note, at, at);
        return proposalRow(getProposalById(id));
      });
    },

    listProposals(filters = {}) {
      assertOpen();
      if (filters == null || typeof filters !== 'object' || Array.isArray(filters)) fail('validation', 'proposal filters must be an object');
      for (const key of Object.keys(filters)) {
        if (!['status', 'scope', 'projectId', 'sessionId', 'limit'].includes(key)) fail('validation', 'unknown proposal filter ' + key);
      }
      let status = null;
      if (filters.status != null) {
        if (typeof filters.status !== 'string' || !PROPOSAL_STATUSES.includes(filters.status)) {
          fail('validation', 'status must be one of ' + PROPOSAL_STATUSES.join(', '));
        }
        status = filters.status;
      }
      const scope = filters.scope == null ? null : asScope(filters.scope);
      const projectId = asOptionalId(filters.projectId, 'projectId');
      const sessionId = asOptionalId(filters.sessionId, 'sessionId');
      const limit = asLimit(filters.limit);
      const where = [];
      const params = [];
      if (status) {
        where.push('status = ?');
        params.push(status);
      }
      if (scope) {
        where.push('scope = ?');
        params.push(scope);
      }
      if (projectId) {
        where.push('project_id = ?');
        params.push(projectId);
      }
      if (sessionId) {
        where.push('session_id = ?');
        params.push(sessionId);
      }
      params.push(limit);
      const rows = db.prepare(
        'SELECT * FROM proposal' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC, rowid DESC LIMIT ?'
      ).all(...params);
      return rows.map(proposalRow);
    },

    acceptProposal(id, review) {
      assertOpen();
      const proposalId = asId(id, 'id');
      const meta = normalizeReview(review);
      return transact(() => {
        const proposal = getProposalById(proposalId);
        if (!proposal) fail('not_found', 'no proposal ' + proposalId);
        if (proposal.status !== 'pending') fail('conflict', 'proposal ' + proposalId + ' is already ' + proposal.status);
        const at = nowMs();
        const target = proposal.memory_id ? getById(proposal.memory_id) : null;
        let memoryId = null;
        if (target) {
          if (target.status !== 'active') fail('conflict', 'memory row ' + target.id + ' is forgotten');
          db.prepare(
            'UPDATE memory SET scope = ?, content = ?, project_id = ?, session_id = ?, provider = ?, source = ?, confidence = ?, user_confirmed = ?, updated_at = ? WHERE id = ?'
          ).run(proposal.scope, proposal.content, proposal.project_id, proposal.session_id, proposal.provider, proposal.source, proposal.confidence, proposal.user_confirmed, at, target.id);
          memoryId = target.id;
        } else {
          memoryId = nextId('memory');
          insertMemory(memoryId, {
            scope: proposal.scope,
            content: proposal.content,
            projectId: proposal.project_id,
            sessionId: proposal.session_id,
            provider: proposal.provider,
            source: proposal.source,
            confidence: proposal.confidence,
            userConfirmed: proposal.user_confirmed,
          }, at);
        }
        db.prepare("UPDATE proposal SET status = 'accepted', memory_id = ?, reviewed_at = ?, reviewer = ?, review_note = ?, updated_at = ? WHERE id = ?")
          .run(memoryId, at, meta.reviewer, meta.note, at, proposalId);
        return { proposal: proposalRow(getProposalById(proposalId)), memory: memoryRow(getById(memoryId)) };
      });
    },

    rejectProposal(id, review) {
      assertOpen();
      const proposalId = asId(id, 'id');
      const meta = normalizeReview(review);
      return transact(() => {
        const proposal = getProposalById(proposalId);
        if (!proposal) fail('not_found', 'no proposal ' + proposalId);
        if (proposal.status !== 'pending') fail('conflict', 'proposal ' + proposalId + ' is already ' + proposal.status);
        const at = nowMs();
        db.prepare("UPDATE proposal SET status = 'rejected', reviewed_at = ?, reviewer = ?, review_note = ?, updated_at = ? WHERE id = ?")
          .run(at, meta.reviewer, meta.note, at, proposalId);
        return proposalRow(getProposalById(proposalId));
      });
    },

    snapshot() {
      assertOpen();
      const byScope = {};
      for (const scope of SCOPES) byScope[scope] = { active: 0, forgotten: 0 };
      const memory = { total: 0, active: 0, forgotten: 0, byScope };
      for (const row of db.prepare('SELECT scope, status, COUNT(*) AS n FROM memory GROUP BY scope, status').all()) {
        memory.total += row.n;
        memory[row.status] += row.n;
        byScope[row.scope][row.status] = row.n;
      }
      const proposals = { total: 0, pending: 0, accepted: 0, rejected: 0 };
      for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM proposal GROUP BY status').all()) {
        proposals.total += row.n;
        proposals[row.status] = row.n;
      }
      return {
        schemaVersion: SCHEMA_VERSION,
        dbPath: resolvedPath,
        journalMode,
        busyTimeoutMs: db.prepare('PRAGMA busy_timeout').get().timeout,
        memory,
        proposals,
        ftsRows: db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get().n,
        scopes: SCOPES.slice(),
        limits: Object.assign({}, LIMITS),
        closed: false,
      };
    },

    close() {
      if (closed) return false;
      closed = true;
      db.close();
      return true;
    },
  };
}

module.exports = { createMemoryLedger, MemoryLedgerError, SCOPES, PROPOSAL_STATUSES, LIMITS, SCHEMA_VERSION };
