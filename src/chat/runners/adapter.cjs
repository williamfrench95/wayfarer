'use strict';

const { CATALOG } = require('../cockpit-models.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { tokensOf } = require('../core/provider-output.cjs');

// Injected adapters (deepseek, agy, dsh) get a bounded, abortable contract. A run is only
// completed when the adapter reports success with text; errors, timeouts, partial output and
// empty results are propagated as such, never dressed up as a completed turn.
const ADAPTER_OK = new Set(['', 'completed', 'complete', 'success', 'succeeded', 'ok', 'done']);

const ADAPTER_FAIL = new Set(['error', 'failed', 'failure', 'errored', 'cancelled', 'canceled', 'aborted']);
const ADAPTER_TIMEOUT = new Set(['timeout', 'timed_out', 'deadline_exceeded', 'expired']);

class AdapterRunner {
  constructor({ worktree, timers, runners, workers, live, timeoutMs, writer }) {
    this.worktree = worktree;
    this.timers = timers;
    this.runners = runners;
    this.workers = workers;
    this.live = live;
    this.timeoutMs = timeoutMs;
    this.writer = writer;
  }

  run(name, prompt, plan) {
    return new Promise(resolve => {
    const startedAt = Date.now();
    const model = plan.model || CATALOG[name]?.fallback || name;
    const controller = new AbortController();
    const external = plan.signal;
    const onAbort = () => { controller.abort(); stopped('cancelled'); };
    let done = false;
    const settle = value => {
      if (done) return;
      done = true;
      this.timers.clearTimeout(timer);
      if (external) external.removeEventListener('abort', onAbort);
      this.live.aborts.delete(controller);
      resolve(value);
    };
    const stopped = (kind, text, retryAfterMs = null) => settle({ status: kind === 'timeout' ? 'timeout' : 'error', kind,
      startedAt, durationMs: Date.now() - startedAt, model, responseId: null, usage: null,
      text: String(text ?? '').trim().slice(0, TEXT_LIMIT), partial: String(text ?? '').trim().length > 0,
      ...(retryAfterMs === null ? {} : { retryAfterMs }) });
    // The deadline is the only automatic abort: browser polling never cancels a running adapter.
    const timer = this.timers.setTimeout(() => { controller.abort(); stopped('timeout'); }, this.timeoutMs);
    this.live.aborts.add(controller);
    // A user cancel aborts the adapter through the same controller; the deadline stays the only
    // automatic abort, so a quiet provider is never killed merely for being quiet.
    if (external) {
      if (external.aborted) { onAbort(); return; }
      external.addEventListener('abort', onAbort, { once: true });
    }
    const releaseRunner = plan.allowEdits ? this.writer.retain(plan.sessionId) : () => {};
    let pending;
    try {
      pending = (name === 'dsh' ? this.workers.dshForWorkspace(plan.execution?.workspace.path || plan.worktree) : this.runners[name])({ prompt, model, mode: plan.allowEdits ? 'build' : 'plan', allowEdits: plan.allowEdits === true,
        worktree: plan.execution?.workspace.path || plan.worktree || this.worktree, executionPolicy: plan.execution?.policy,
        timeoutMs: this.timeoutMs, signal: controller.signal });
    } catch (error) { releaseRunner(); stopped('error', error?.message); return; }
    Promise.resolve(pending).then(releaseRunner, () => releaseRunner());
    Promise.resolve(pending).then(raw => {
      const output = raw && typeof raw === 'object' ? raw : {};
      const status = String(output.status ?? output.state ?? output.job?.status ?? '').trim().toLowerCase();
      const text = String(output.text ?? output.result ?? output.job?.summary ?? '').trim().slice(0, TEXT_LIMIT);
      const partial = output.partial === true || status === 'partial';
      // The adapter's own normalized RetryAfter hint, when it reports one; never parsed from prose.
      const retryAfterMs = typeof output.retryAfterMs === 'number' && Number.isFinite(output.retryAfterMs)
        ? output.retryAfterMs : null;
      if (ADAPTER_TIMEOUT.has(status)) return stopped('timeout', text, retryAfterMs);
      if (ADAPTER_FAIL.has(status)) return stopped(output.kind ?? output.error?.code ?? 'error', text, retryAfterMs);
      if (!ADAPTER_OK.has(status)) return stopped(output.kind ?? 'error', text, retryAfterMs);
      if (text === '') return stopped('empty', '', retryAfterMs);
      return settle({ status: 'completed', kind: null, startedAt, durationMs: Date.now() - startedAt,
        model: output.model || model, responseId: typeof output.id === 'string' ? output.id : null,
        usage: tokensOf(output.usage), text, partial });
    }, error => stopped(error?.name === 'AbortError' || controller.signal.aborted ? 'aborted' : 'error', error?.message));
  });
  }
}

module.exports = { AdapterRunner };
