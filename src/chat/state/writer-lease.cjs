'use strict';

// One writer per worktree, inside this process and across processes.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIVE_WRITER_LOCKS = new Set(); // In-process owners across independently mounted backends.

// true = alive, false = provably gone, null = unknown (bad or absent pid).
const ownerAlive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'ESRCH' ? false : null; }
};

const unconfirmedTeardown = value => value?.cleanup?.status === 'unconfirmed'
  || value?.teardown?.status === 'unconfirmed';

const LOCK_ROOT = path.join(os.tmpdir(), 'wayfarer-writer-locks');

/**
 * One writer per worktree. Read-only turns run side by side; a turn that may edit the worktree
 * holds an exclusive lease. The in-process lease is authoritative and the lock file guards the
 * cross-process case for adapters (DSH) owned by another process. The lock lives at one fixed path
 * per worktree (not per state root) so every dispatcher sharing the worktree serializes through it,
 * and age alone never reclaims a lock: a recorded owner is only taken over when its PID is provably
 * gone.
 */
class WriterLease {
  holder = null;
  holds = new Set();
  workerWriter = null;

  constructor({ worktree, workers, teardown }) {
    const worktreeKey = crypto.createHash('sha256').update(worktree.toLowerCase()).digest('hex').slice(0, 32);
    this.lockFile = path.join(LOCK_ROOT, `writer-${worktreeKey}.lock`);
    this.workers = workers;
    this.teardown = teardown;
  }

  lockOwner() {
    try { return JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); } catch { return null; }
  }

  acquire(sessionId) {
    if (this.holder !== null || this.teardown.pendingKills.size > 0 || this.workers.dshBusy()) return false;
    const claim = () => {
      fs.mkdirSync(LOCK_ROOT, { recursive: true });
      fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), sessionId }), { flag: 'wx' });
    };
    try { claim(); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = this.lockOwner();
      const pid = owner ? Number(owner.pid) : NaN;
      const alive = ownerAlive(pid);
      // A live owner, or one whose PID is unreadable/unknown, is never displaced on age alone.
      if (pid === process.pid && LIVE_WRITER_LOCKS.has(this.lockFile)) return false;
      if (pid !== process.pid && alive !== false) return false;
      try { fs.unlinkSync(this.lockFile); claim(); } catch { return false; }
    }
    this.holder = sessionId;
    this.holds.add(sessionId);
    LIVE_WRITER_LOCKS.add(this.lockFile);
    return true;
  }

  unlock() {
    if (this.holder === null || this.holds.size) return;
    this.holder = null;
    LIVE_WRITER_LOCKS.delete(this.lockFile);
    const owner = this.lockOwner();
    if (!owner || Number(owner.pid) === process.pid) {
      try { fs.unlinkSync(this.lockFile); } catch { /* already gone */ }
    }
  }

  release(owner) { this.holds.delete(owner); this.unlock(); }

  retain(owner) {
    if (this.holder !== owner) return () => {};
    const hold = Symbol('runner-settlement');
    this.holds.add(hold);
    return value => {
      // A settled transport with unconfirmed process teardown is not a free writer.
      if (unconfirmedTeardown(value)) return;
      this.holds.delete(hold); this.unlock();
    };
  }

  acquireForChild(childId, parentId) {
    if (this.workerWriter || this.teardown.pendingKills.size || this.workers.dshBusy()) return false;
    if (this.holder === parentId) this.holds.add(childId);
    else if (!this.acquire(childId)) return false;
    this.workerWriter = childId;
    return true;
  }

  releaseChild(childId, value) {
    if (unconfirmedTeardown(value)) return;
    if (this.workerWriter === childId) this.workerWriter = null;
    this.release(childId);
  }
}

module.exports = { WriterLease };
