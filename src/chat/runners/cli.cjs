'use strict';

const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { STDERR_CAP, STDOUT_CAP, TEXT_LIMIT } = require('../core/limits.cjs');
const { buildArgs, classify, harvest } = require('../core/provider-output.cjs');

class CliRunner {
  constructor({ worktree, childEnvironment, timers, runners, live, timeoutMs, workers, teardown }) {
    this.worktree = worktree;
    this.childEnvironment = childEnvironment;
    this.timers = timers;
    this.runners = runners;
    this.live = live;
    this.timeoutMs = timeoutMs;
    this.workers = workers;
    this.teardown = teardown;
  }

  run(provider, plan, prompt, register) {
    return new Promise(resolve => {
    const startedAt = Date.now();
    const acc = { text: '', result: '', model: null, modelPriority: 0, usage: null, responseId: null, error: '', quota: false };
    let child = null, owned = false, finished = false, stdoutBytes = 0, stderrBytes = 0, buffer = '', stderrTail = '';
    // A pipe splits output at arbitrary bytes, so a multi-byte character can straddle two chunks.
    const stdoutText = new StringDecoder('utf8'), stderrText = new StringDecoder('utf8');
    const finish = (status, kind) => {
      if (finished) return;
      finished = true;
      this.timers.clearTimeout(timer);
      if (child) { this.live.children.delete(child); this.live.owned.delete(child); }
      resolve({ status, kind: status === 'completed' ? null : kind ?? classify(`${acc.error} ${stderrTail}`, acc.quota),
        startedAt, durationMs: Date.now() - startedAt, model: acc.model, responseId: acc.responseId, usage: acc.usage,
        text: (acc.text || acc.result).trim().slice(0, TEXT_LIMIT), partial: !!(acc.text.trim() || acc.result.trim()) });
    };
    const timer = this.timers.setTimeout(() => { this.teardown.kill(child, owned); finish('timeout'); }, this.timeoutMs);
    try {
      const spawnFn = typeof this.runners.spawn === 'function' ? this.runners.spawn : spawn;
      const spec = { cwd: this.worktree, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: this.childEnvironment,
        detached: process.platform !== 'win32' };
      child = spawnFn(this.workers.cli(provider) || provider, buildArgs(provider, plan), spec);
      if (spawnFn === spawn) { owned = true; this.live.owned.add(child); }
    } catch {
      return resolve({ status: 'error', kind: 'error', startedAt, durationMs: Date.now() - startedAt, model: null, responseId: null, usage: null, text: '', partial: false });
    }
    this.live.children.add(child);
    // The cancel endpoint reaches a legacy CLI turn through this hook, and only through it.
    if (typeof register === 'function') register(() => { this.teardown.kill(child, owned); });
    child.stdout?.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > STDOUT_CAP) return;
      buffer += stdoutText.write(chunk);
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) { harvest(buffer.slice(0, index), acc); buffer = buffer.slice(index + 1); }
    });
    child.stderr?.on('data', chunk => {
      stderrBytes += chunk.length;
      if (stderrBytes <= STDERR_CAP) stderrTail = (stderrTail + stderrText.write(chunk)).slice(-4096);
    });
    child.on('error', () => { acc.error = 'process error'; finish('error'); });
    child.on('close', code => {
      harvest(buffer, acc);
      const hasText = !!(acc.text.trim() || acc.result.trim());
      if (code !== 0 && !acc.error) acc.error = `exit code ${code}`;
      // Exit 0 is necessary but never sufficient: an is_error event, a quota signal or an
      // empty body must not be reported as a completed turn.
      if (code === 0 && !acc.error && !acc.quota && hasText) finish('completed');
      else if (acc.error) finish('error');
      else if (acc.quota) finish('error', 'quota');
      else finish('error', 'empty');
    });
    try { child.stdin?.end(prompt, 'utf8'); } catch { /* stdin closed */ }
  });
  }
}

module.exports = { CliRunner };
