'use strict';

const { AGY_MODEL } = require('../cockpit-models.cjs');
const { activityText } = require('../core/activity.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { nativeIdOf } = require('../core/native-handles.cjs');
const { agyUsageRecord } = require('../core/provider-output.cjs');
const { FLASH_MODEL, raceWorker } = require('./tools.cjs');

const REPORTED_STATUSES = ['quota', 'timeout', 'cancelled', 'permission_denied', 'unavailable'];
const FAILED_KINDS = ['error', 'quota', 'permission_denied'];

const usageOf = ({ usage } = {}) => (usage ? {
  input: usage.input ?? usage.input_tokens ?? null,
  output: usage.output ?? usage.output_tokens ?? null,
  cached: usage.cached ?? usage.cache_read_tokens ?? null,
  total: usage.total ?? usage.total_tokens ?? null,
  thinking: usage.thinking ?? usage.thinking_tokens ?? null,
} : null);

const promptOf = (task, { worktree }, mode) => 'Assigned workspace: ' + worktree + '\nMode: ' + mode + '\n' + task.task
  + (task.expectedDeliverable ? '\nExpected deliverable: ' + task.expectedDeliverable : '')
  + '\nPreserve protected configuration and parallel work. Do not delegate onward.';

function jobStateOf({ ok, aborted, timedOut, status, last }) {
  if (ok) return 'finished';
  if (aborted) return timedOut ? 'budget-paused' : 'interrupted';
  if (last.partial === true) return 'partial';
  if (['timeout', 'quota'].includes(status) || last.kind === 'quota') return 'budget-paused';
  return ['cancelled', 'aborted'].includes(status) ? 'interrupted' : 'blocked';
}

/** One worker invocation: start it, bill it exactly once, and write its verdict onto the job. */
class WorkerAttempt {
  constructor({ workers, timeoutMs, onUsage, children, ledger }) {
    this.workers = workers;
    this.timeoutMs = timeoutMs;
    this.onUsage = onUsage;
    this.children = children;
    this.ledger = ledger;
  }

  start({ route, task, target, child, cap, call, onEvent, reservation, usageId }) {
    const run = { settled: false };
    const pending = Promise.resolve().then(() => this.#invoke({ route, task, target, child, call, onEvent, run }));
    (call.pending ||= []).push(pending);
    const bill = output => {
      this.ledger.chargeWorkerCost(cap, output, reservation);
      this.#reportUsage(route, output, usageId);
    };
    pending.then(bill, () => bill(null));
    return {
      pending,
      settle: async record => {
        const raced = await raceWorker(pending, call).catch(() => ({ status: 'error', partial: target.writes }));
        run.settled = true;
        return this.#settle({ raced, record, child, call, writes: target.writes });
      },
      // Only a clean, write-free failure may go to another worker.
      mayReroute: result => !result.ok && !(target.writes
        && (result.aborted || result.started !== false || result.partial === true)),
    };
  }

  #invoke({ route, task, target, child, call, onEvent, run }) {
    const common = { prompt: promptOf(task, target, child.mode), worktree: target.worktree, signal: call.signal, onEvent };
    if (route === 'flash') return this.workers.flashRunner({ ...common, executionPolicy: target.policy });
    if (route !== 'agy') {
      return target.dsh({ ...common, executionPolicy: target.policy, mode: child.mode, allowEdits: target.writes,
        model: FLASH_MODEL, timeoutMs: this.timeoutMs });
    }
    return this.workers.agyWorker({ ...common, task: task.kind, kind: task.kind, mode: child.mode, model: AGY_MODEL,
      ...(task.kind === 'research' ? {} : { executionPolicy: target.policy }),
      timeoutMs: this.timeoutMs, onActivity: onEvent,
      onText: text => {
        if (run.settled || !child.activeTurn) return;
        child.activeTurn.partialText = activityText((child.activeTurn.partialText || '') + text, TEXT_LIMIT) || '';
      } });
  }

  #reportUsage(route, output, usageId) {
    const usage = usageOf(output || {});
    if (route !== 'agy') { this.children.reportUsage(FLASH_MODEL, usage, usageId, Date.now()); return; }
    if (!usage) return;
    try { this.onUsage?.(agyUsageRecord(output.model || AGY_MODEL, usage, nativeIdOf(output.id) || usageId, Date.now())); }
    catch { /* usage reporting never breaks a delegation */ }
  }

  #settle({ raced, record, child: { job, activeTurn }, call, writes }) {
    const aborted = !!raced?.__aborted || call.signal.aborted;
    const timedOut = call.timedOut();
    const last = raced && !raced.__aborted ? raced
      : { status: timedOut ? 'timeout' : 'cancelled', text: activeTurn?.partialText || '', partial: writes };
    const status = typeof last.status === 'string' ? last.status.toLowerCase() : 'error';
    const ok = !aborted && status === 'completed' && !last.isError && last.partial !== true
      && !FAILED_KINDS.includes(last.kind) && typeof last.text === 'string' && last.text.trim().length > 0;
    record.status = aborted ? 'interrupted' : ok ? 'completed'
      : last.partial === true ? 'partial' : REPORTED_STATUSES.includes(status) ? status : 'error';
    record.completedAt = Date.now();
    job.started = last.started !== false;
    job.partial = last.partial === true || (writes && job.started && !ok);
    job.state = jobStateOf({ ok, aborted, timedOut, status, last });
    // Worker text is stored and shown, so it is scrubbed of secrets whether or not the run succeeded.
    return { ok, aborted, status, kind: last.kind, text: activityText(last.text, TEXT_LIMIT) || '', started: last.started, partial: last.partial,
      retryAfterMs: last.retryAfterMs };
  }
}

module.exports = { WorkerAttempt };
