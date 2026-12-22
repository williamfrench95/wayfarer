'use strict';

const path = require('node:path');
const { DSH_IMPLEMENT_SCOPE } = require('../core/prompts.cjs');
const { workerJobOf, workerTaskHash } = require('../core/worker-jobs.cjs');
const { outcomeBy, reportedText } = require('./delegation.cjs');
const {
  DSH_IMPLEMENT, DSH_IMPLEMENT_MODEL, DSH_IMPLEMENT_PROVIDER, DSH_IMPLEMENT_TIMEOUT_MS, dshImplementKey,
  dshImplementTask, dshUsageOf, recordPlanningDelegation, workerTaskKey,
} = require('./tools.cjs');

// A worker that edits files succeeds only on an explicit `completed`; a missing status or a synonym
// is never read as one.
const judge = outcomeBy((status, value) => status === 'completed' && value.isError !== true && value.partial !== true);

/** What the job record says about a settled run, including whether writes may have been left behind. */
function settleJob(job, { ok, kind }, { value, aborted }, timedOut) {
  const started = value.started !== false && job.started;
  const partial = value.partial === true || (started && !ok);
  const state = ok ? 'finished'
    : aborted ? (timedOut ? 'budget-paused' : 'interrupted')
      : value.partial === true ? 'partial'
        : ['timeout', 'quota'].includes(kind) ? 'budget-paused' : 'blocked';
  Object.assign(job, { state, started, partial });
  if (job.attempts[0]) {
    Object.assign(job.attempts[0], { completedAt: Date.now(),
      status: ok ? 'completed' : aborted ? 'interrupted' : partial ? 'partial' : 'error' });
  }
}

/** `dsh_implement`: one bounded, user-requested edit task for the write-capable DSH worker. */
class DshImplement {
  constructor({ runners, worktree, sessions, children, delegations, dispatch, ledger, writer, nativeBudget, workers }) {
    this.runners = runners;
    this.worktree = worktree;
    this.sessions = sessions;
    this.children = children;
    this.delegations = delegations;
    this.dispatch = dispatch;
    this.ledger = ledger;
    this.writer = writer;
    this.nativeBudget = nativeBudget;
    this.workers = workers;
  }

  /**
   * The run this exact delegation already started under the same capability, or null. A repeated call
   * joins it before any budget is taken, so a transport retry never costs the turn a second slot.
   */
  inflightDelegation(name, args, cap) {
    if (name === 'worker_dispatch') return cap.jobs?.get(workerTaskKey(args, cap)) || null;
    if (name !== DSH_IMPLEMENT) return null;
    if (cap.execution) return cap.jobs?.get(workerTaskKey(dshImplementTask(args, cap), cap)) || null;
    return cap.dshImplement?.get(dshImplementKey(args)) || null;
  }

  /**
   * An identical prompt within one capability shares one run instead of executing twice. The cache is
   * bounded by the turn's delegation allowance; a distinct task beyond it is refused.
   */
  async run(args, cap, call) {
    if (cap.execution) return this.dispatch.run(dshImplementTask(args, cap), cap, call);
    const { runner, targetWorktree, refusal } = await this.#resolveRunner(args.worktree);
    if (refusal) return { text: refusal, isError: true };
    cap.dshImplement ||= new Map();
    const key = dshImplementKey(args);
    const inflight = cap.dshImplement.get(key);
    if (inflight) {
      recordPlanningDelegation(cap, null, DSH_IMPLEMENT_PROVIDER, DSH_IMPLEMENT_MODEL, 'start', DSH_IMPLEMENT);
      return await inflight;
    }
    if (cap.dshImplement.size >= this.nativeBudget.maxRequests) {
      return { text: 'Too many distinct local implementation tasks were requested in this turn; start a new Build turn for another task.', isError: true };
    }
    const promise = this.#runOnce({ prompt: args.prompt, cap, call, targetWorktree, runner });
    cap.dshImplement.set(key, promise);
    return await promise;
  }

  async #resolveRunner(requested) {
    let runner = this.runners.dsh;
    let targetWorktree = null;
    if (typeof requested === 'string' && requested.trim()) {
      if (!path.isAbsolute(requested)) return { refusal: 'worktree must be an absolute path.' };
      targetWorktree = requested;
      try { runner = this.workers.dshForWorkspace(targetWorktree); }
      catch (error) { return { refusal: 'Could not use that worktree: ' + (error?.message || 'invalid path') }; }
      // A runner's first use in a worktree starts its own composition check unready; give it that
      // one chance to settle before reading writeCapable.
      if (typeof runner?.check === 'function') { try { await runner.check(); } catch { /* readiness below reflects the outcome */ } }
    }
    const ready = typeof runner === 'function' && (typeof runner.available !== 'function' || runner.available() === true);
    if (!ready || runner.writeCapable !== true) {
      return { refusal: 'The local implementation worker is not available with a verified write capability in this deployment.' };
    }
    return { runner, targetWorktree };
  }

  /**
   * The runner gets only the scoped task text; the worktree, model and write overlays are fixed here.
   * The one-writer lease is reserved under the child's own id before the run and released only when
   * the runner's own promise settles, so an aborted request never hands the worktree to a second
   * writer early. A result that arrives after the parent moved on is still billed.
   */
  async #runOnce({ prompt, cap, call, targetWorktree, runner }) {
    const worktree = targetWorktree || this.worktree;
    // The worktree is part of the task identity: the same prompt against two worktrees is two jobs.
    const task = { task: prompt.trim(), kind: 'implement', ...(targetWorktree ? { worktree } : {}) };
    const prior = this.dispatch.writeReplay(cap, task);
    if (prior) return { text: 'Job ' + prior.id + ' has unverified writes. Inspect it before a newly scoped continuation; it was not replayed.', isError: true };
    return this.delegations.run({ cap, call, tool: DSH_IMPLEMENT, prompt,
      provider: DSH_IMPLEMENT_PROVIDER, model: DSH_IMPLEMENT_MODEL, judge,
      prepare: async child => {
        child.job = { id: child.id, kind: 'implement', task: task.task, taskHash: workerTaskHash(task), state: 'queued',
          provider: DSH_IMPLEMENT_PROVIDER, mode: 'build', worktree, started: false, partial: false, attempts: [] };
        await this.sessions.save();
        if (this.writer.acquireForChild(child.id, cap.session.id)) return null;
        child.job.state = 'blocked';
        return 'The worktree writer is busy with another local task; retry when it is idle.';
      },
      start: context => this.#start(context, { prompt, cap, call, worktree, runner }),
      settle: (child, outcome, run) => {
        settleJob(child.job, outcome, run, call.timedOut());
        child.job = workerJobOf(child.job, child.id, this.worktree);
      },
      failureText: (value, kind) => reportedText(value) || `Local implementation did not complete (${kind || 'error'}).` });
  }

  async #start({ child, onEvent }, { prompt, cap, call, worktree, runner }) {
    const model = DSH_IMPLEMENT_MODEL;
    let pending;
    try {
      Object.assign(child.job, { state: 'running', started: true });
      child.job.attempts.push({ provider: DSH_IMPLEMENT_PROVIDER, status: 'running', startedAt: Date.now() });
      await this.sessions.save();
      pending = Promise.resolve(runner({ prompt: DSH_IMPLEMENT_SCOPE + prompt, model, allowEdits: true, worktree,
        timeoutMs: DSH_IMPLEMENT_TIMEOUT_MS, signal: call.signal, onEvent }));
    } catch (error) {
      this.writer.releaseChild(child.id);
      throw error;
    }
    (call.pending ||= []).push(pending);
    pending.then(value => {
      this.ledger.chargeWorkerCost(cap, value, call.reservation);
      this.children.reportUsage(value?.model || model, dshUsageOf(value?.usage), child.id, Date.now());
    }, () => { /* a rejected runner reports no usage */ });
    pending.then(value => this.writer.releaseChild(child.id, value), () => this.writer.releaseChild(child.id));
    return pending;
  }
}

module.exports = { DshImplement };
