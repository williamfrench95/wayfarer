'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ChatError } = require('../core/errors.cjs');
const { SESSION_HISTORY_LIMITS } = require('../core/limits.cjs');
const { normalizeSteeringMessage } = require('../core/steering-records.cjs');
const {
  markInteractionsInterrupted, markInterrupted, workerBudgetOf, workerJobOf,
} = require('../core/worker-jobs.cjs');
const { normalizeStoredState } = require('./session-records.cjs');
const { readChatStore } = require('./store-file.cjs');

const STORE_FILE = 'cockpit-chat.json';
const CHECKPOINT_MS = 1000;
// A persistence fault is reported by a small sanitized code only: the raw error keeps its
// absolute paths and errno text inside the runtime, where status() can still inspect it.
const STORE_CODES = { EACCES: 'store_denied', EPERM: 'store_denied', EROFS: 'store_denied',
  ENOSPC: 'store_full', EDQUOT: 'store_full' };
const storeCode = error => STORE_CODES[String((error && error.code) || '')] || 'store_unavailable';

// Archives remain history. Only worker subagents consume child capacity;
// user branches consume root capacity. Existing over-limit stores load intact.
const sessionCategory = session => session.relation === 'subagent' ? 'children' : 'roots';

/** The one owner of persisted chat state: sessions, projects and relay records. */
class SessionStore {
  storeError = null;
  lastError = null;
  #chain = Promise.resolve();
  #checkpointTimer = null;
  #checkpointsStopped = false;

  constructor({ stateRoot, worktree }) {
    this.stateRoot = stateRoot;
    this.worktree = worktree;
    this.file = path.join(stateRoot, STORE_FILE);
    this.state = normalizeStoredState(readChatStore(this.file), worktree);
    if (this.interruptRunning()) this.save();
  }

  /** Mark whatever a previous process (or a closing one) left running. True when anything changed. */
  interruptRunning() {
    const turns = markInterrupted(this.state.sessions);
    const interactions = markInteractionsInterrupted(this.state.sessions);
    return turns || interactions;
  }

  /** Snapshot at enqueue time, persist in order, and let callers see a real write failure. */
  save() {
    const snapshot = JSON.parse(JSON.stringify(this.state));
    for (const session of snapshot.sessions || []) {
      if (session.job) session.job = workerJobOf(session.job, session.id, this.worktree);
      if (session.workerBudget) session.workerBudget = workerBudgetOf(session.workerBudget);
      for (const message of session.messages || []) normalizeSteeringMessage(message);
    }
    const attempt = this.#chain.then(async () => {
      await fs.promises.mkdir(this.stateRoot, { recursive: true });
      const temp = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify(snapshot));
      await fs.promises.rename(temp, this.file);
    });
    // The chain itself never rejects, so one failed write cannot poison every later write.
    this.#chain = attempt.then(() => { this.storeError = null; }, error => { this.storeError = error; });
    return attempt;
  }

  flush() { return this.#chain; }

  /**
   * Coalesce streamed progress: checkpoints survive a crash without serializing the entire
   * history for every token. Terminal writes still go through the durable store queue.
   */
  checkpointProgress() {
    if (this.#checkpointsStopped || this.#checkpointTimer !== null) return;
    this.#checkpointTimer = setTimeout(() => {
      this.#checkpointTimer = null;
      this.save().catch(() => {});
    }, CHECKPOINT_MS);
    this.#checkpointTimer.unref?.();
  }

  stopCheckpoints() {
    this.#checkpointsStopped = true;
    if (this.#checkpointTimer !== null) clearTimeout(this.#checkpointTimer);
    this.#checkpointTimer = null;
  }

  storeCode(error) { return storeCode(error); }

  /** The sanitized code of the last failed write, or null. */
  fault() { return this.storeError ? storeCode(this.storeError) : null; }

  admit(session) {
    const category = sessionCategory(session);
    const count = this.state.sessions.filter(entry => sessionCategory(entry) === category).length;
    const limit = SESSION_HISTORY_LIMITS[category];
    if (count >= limit) throw new ChatError(409, 'session_limit',
      `The ${category} history limit (${count}/${limit}) is reached. Chats and archives are preserved. `
      + 'Archiving does not free capacity; ask the operator to expand history storage before retrying.');
    this.state.sessions.unshift(session);
  }

  /** Drop exactly one record. No array snapshot is restored, so a concurrent admit is never lost. */
  remove(session) {
    const index = this.state.sessions.indexOf(session);
    if (index >= 0) this.state.sessions.splice(index, 1);
  }

  requireSession(id) {
    const session = this.state.sessions.find(candidate => candidate.id === id);
    if (!session) throw new ChatError(404, 'session_not_found', 'Unknown chat session.');
    return session;
  }

  projectById(id) { return this.state.projects.find(project => project.id === id) || null; }
}

module.exports = { SessionStore };
