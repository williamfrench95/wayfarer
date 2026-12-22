'use strict';

const { spawn } = require('node:child_process');

class ProcessTeardown {
  // Kills never block the daemon thread: taskkill is a bounded async spawn, the SIGKILL
  // fallback is immediate, and the handle stays on the pending set until the child reports
  // close or the grace expires. A writer is refused while any teardown is unconfirmed.
  KILL_GRACE_MS = 5000;
  pendingKills = new Set();

  constructor({ timers }) {
    this.timers = timers;
  }

  kill(child, owned) {
    if (!child) return Promise.resolve();
    let grace = null;
    const teardown = new Promise(resolve => {
      let settled = false;
      // Only a real 'close' confirms teardown and clears the pending entry. If the grace
      // expires first the promise still resolves (no caller hangs) but the entry stays pending,
      // so an unconfirmed teardown keeps refusing new writers.
      const confirm = () => {
        this.timers.clearTimeout(grace);
        this.pendingKills.delete(teardown);
        if (settled) return;
        settled = true;
        resolve();
      };
      const expire = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      // A 'close' that arrives after the grace still clears the entry, so one slow teardown can
      // never refuse every later writer.
      if (typeof child.once === 'function') child.once('close', confirm);
      grace = this.timers.setTimeout(expire, this.KILL_GRACE_MS);
      if (owned && process.platform === 'win32' && Number.isInteger(child.pid)) {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
          if (typeof killer.on === 'function') killer.on('error', () => {});
        } catch { /* fall through to the direct kill */ }
      } else if (owned && Number.isInteger(child.pid)) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the child is already gone */ }
      }
      try { child.kill('SIGKILL'); } catch { /* the child is already gone */ }
    });
    this.pendingKills.add(teardown);
    return teardown;
  }
}

module.exports = { ProcessTeardown };
