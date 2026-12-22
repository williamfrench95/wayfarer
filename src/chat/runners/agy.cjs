'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const { AGY_MODEL } = require('../cockpit-models.cjs');
const { STDOUT_CAP, TEXT_LIMIT } = require('../core/limits.cjs');
const { AGY_PREAMBLE, LEAF_PREFIX } = require('../core/prompts.cjs');
const { agyDenied, agyText, agyTokens } = require('../core/provider-output.cjs');

class AgyRunner {
  constructor({ childEnvironment, researchRoots, timers, runners, timeoutMs, live, workers, teardown }) {
    this.childEnvironment = childEnvironment;
    this.researchRoots = researchRoots;
    this.timers = timers;
    this.runners = runners;
    this.timeoutMs = timeoutMs;
    this.live = live;
    this.workers = workers;
    this.teardown = teardown;
  }

  /**
   * AGY research runs from the isolated research directory with one bounded query only. The
   * default caller passes the session and lets the newest user message be the query, so an
   * ordinary cockpit turn never carries the parent's private history into public research. The
   * planning seam may pass an explicit query, signal and a shorter (180 s) timeout; an abort of
   * that signal kills the owned process rather than leaving it running behind a settled turn.
   */
  run(session, startedAt, options = {}) {
    return new Promise(resolve => {
    const directory = this.researchRoots[0];
    if (!directory) { resolve({ status: 'error', kind: 'unavailable', text: '' }); return; }
    const model = options.model ?? AGY_MODEL;
    const query = typeof options.query === 'string' ? options.query : (session?.messages?.at(-1)?.content || '');
    const signal = options.signal && typeof options.signal.addEventListener === 'function' ? options.signal : null;
    const deadlineMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs) : this.timeoutMs;
    const args = ['--print', LEAF_PREFIX + AGY_PREAMBLE + query, '--model', model, '--mode', 'plan', '--sandbox',
      '--disable-slash-commands', '--output-format', 'json', '--print-timeout', '30m'];
    let child = null;
    let output = '', overflow = false;
    const decoder = new StringDecoder('utf8');
    let settled = false;
    let timer = null;
    const done = (status, kind) => {
      if (settled) return;
      settled = true;
      this.timers.clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (child) { this.live.children.delete(child); this.live.owned.delete(child); }
      let parsed = null;
      try { parsed = JSON.parse(output.trim() || 'null'); } catch { parsed = null; }
      const text = agyText(parsed);
      resolve({ status, kind: status === 'completed' ? null : kind, startedAt, durationMs: Date.now() - startedAt,
        model: parsed?.model || model, responseId: parsed?.conversation_id || null, usage: agyTokens(parsed?.usage),
        text: text.trim().slice(0, TEXT_LIMIT), partial: !!text.trim() });
    };
    const onAbort = () => { this.teardown.kill(child, this.live.owned.has(child)); done('error', 'cancelled'); };
    timer = this.timers.setTimeout(() => { this.teardown.kill(child, this.live.owned.has(child)); done('timeout', 'timeout'); }, deadlineMs);
    if (signal) {
      // A signal that is already aborted resolves honestly with no process ever started; the
      // listener is only attached once so a late abort after settlement cannot double-resolve.
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      if (settled) return;
    }
    try {
      fs.mkdirSync(directory, { recursive: true });
      const spawnFn = typeof this.runners.spawn === 'function' ? this.runners.spawn : spawn;
      child = spawnFn(this.workers.cli('agy'), args, { cwd: directory, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: this.childEnvironment });
      this.live.children.add(child);
      if (spawnFn === spawn) this.live.owned.add(child);
    } catch {
      this.timers.clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ status: 'error', kind: 'error', startedAt, durationMs: Date.now() - startedAt, model, responseId: null, usage: null, text: '', partial: false });
      return;
    }
    child.stdout?.on('data', chunk => {
      if (overflow) return;
      output += decoder.write(chunk);
      if (output.length > STDOUT_CAP) { output = ''; overflow = true; }
    });
    child.stderr?.on('data', () => {});
    child.on('error', () => done('error', 'error'));
    child.on('close', code => {
      if (settled) { this.timers.clearTimeout(timer); return; }
      const parsed = (() => { try { return JSON.parse(output.trim() || 'null'); } catch { return null; } })();
      // A SUCCESS envelope still needs a real answer, and a run whose actions were denied is not a
      // clean success no matter what the status field claims.
      const ok = code === 0 && !!parsed && String(parsed.status || 'SUCCESS').toUpperCase() === 'SUCCESS'
        && agyText(parsed).trim().length > 0 && !agyDenied(parsed);
      done(ok ? 'completed' : 'error', ok ? null : overflow ? 'overflow' : 'empty_or_failed');
    });
  });
  }
}

module.exports = { AgyRunner };
