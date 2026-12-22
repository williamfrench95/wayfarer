'use strict';
const { KILL_GRACE_MS, STDERR_CAP } = require('./limits.cjs');
const { lastLine } = require('./strings.cjs');

function describeEarlyExit(code, signal, stderrTail) {
  return `codex app-server exited early (${signal ? `signal ${signal}` : `code ${code}`})`
    + (stderrTail ? `: ${lastLine(stderrTail)}` : '');
}

/**
 * The one `codex app-server` child this adapter starts: spawning, draining its pipes, and killing
 * exactly this process tree (`taskkill /pid` on Windows) - never a name-based or global kill.
 * stdout/stderr are drained and bounded; nothing is logged.
 */
class AppServerProcess {
  stderrTail = '';
  exitCode = undefined;
  signalCode = undefined;
  #child = null;
  // True once the child can never emit another lifecycle event (spawn error,
  // exit or close). Teardown must not wait on a grace timer in that case.
  #gone = false;
  #exitWaiters = [];

  /**
   * @param {{spawnFn: function, executable: string, worktree: string,
   *   onStdout: function(string): void, onError: function(string): void,
   *   onExit: function(string): void}} deps
   *   `onError` receives the spawn-failure reason; `onExit` receives the early-exit reason, which
   *   the caller applies only when the session has not already ended.
   */
  constructor({ spawnFn, executable, worktree, onStdout, onError, onExit }) {
    this.spawnFn = spawnFn;
    this.executable = executable;
    this.worktree = worktree;
    this.onStdout = onStdout;
    this.onError = onError;
    this.onExit = onExit;
  }

  /** The child's stdin while a child exists (it may still be destroyed), else undefined. */
  stdin() {
    return this.#child?.stdin;
  }

  /** Start the child with the exact argv and environment the caller built; no discovery happens here. */
  spawn(args, env) {
    const child = this.spawnFn(this.executable, args, {
      cwd: this.worktree,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    if (!child || !child.stdout || !child.stdin) throw new Error('could not start codex app-server');
    this.#child = child;
    child.stdout.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout.on('data', chunk => this.onStdout(chunk));
    // stderr is drained into a bounded tail; it is never logged or surfaced raw.
    child.stderr?.on('data', chunk => { this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_CAP); });
    child.on('error', error => {
      this.#markGone();
      this.onError(`codex app-server failed: ${error && error.message ? error.message : error}`);
    });
    child.on('exit', (code, signal) => {
      this.#gone = true;
      this.exitCode = code;
      this.signalCode = signal;
      this.#releaseExitWaiters();
      this.onExit(describeEarlyExit(code, signal, this.stderrTail));
    });
    // A failed spawn emits `error` then `close` and never `exit`, so teardown
    // must learn about it here rather than waiting out its grace timers.
    child.on('close', () => this.#markGone());
  }

  /** Close stdin and, when the child is still alive, kill its process tree and wait out the grace. */
  async terminate() {
    const child = this.#child;
    if (!child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    if (this.#gone) return;
    if (child.exitCode !== null && child.exitCode !== undefined) return;
    if (child.signalCode) return;
    this.#killTreeOnWindows(child);
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    await this.#waitExit(KILL_GRACE_MS);
    if (child.exitCode === null || child.exitCode === undefined) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      await this.#waitExit(KILL_GRACE_MS);
    }
  }

  #killTreeOnWindows(child) {
    if (process.platform !== 'win32' || !child.pid) return;
    // Exactly this adapter's process tree, by pid. Never a name-based kill.
    try {
      const killer = this.spawnFn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer.on?.('error', () => {});
      killer.on?.('exit', () => {});
    } catch { /* fall through to the direct kill */ }
  }

  #markGone() {
    this.#gone = true;
    this.#releaseExitWaiters();
  }

  #releaseExitWaiters() {
    for (const waiter of this.#exitWaiters.splice(0)) waiter();
  }

  #waitExit(ms) {
    if (this.#gone || this.exitCode !== undefined || this.signalCode !== undefined) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (typeof timer.unref === 'function') timer.unref();
      this.#exitWaiters.push(done);
    });
  }
}

module.exports = {
  AppServerProcess,
};
