'use strict';

const projectExecution = require('../../workspace/cockpit-project-execution.cjs');
const { AGY_MODEL } = require('../cockpit-models.cjs');
const { validateWorkerTask } = require('../cockpit-worker-routing.cjs');
const { workerJobOf, workerProvider, workerTaskHash } = require('../core/worker-jobs.cjs');
const { FLASH_MODEL, recordPlanningDelegation } = require('./tools.cjs');
const { WorkerAttempt } = require('./worker-attempt.cjs');

const TOOL = 'worker_dispatch';
const MAX_ATTEMPTS = 2;
const refused = text => ({ text, isError: true });
const modelOf = route => (route === 'agy' ? AGY_MODEL : FLASH_MODEL);
const STATUS_OF_STATE = { finished: 'completed', interrupted: 'cancelled', 'budget-paused': 'paused' };

/** `worker_dispatch`: route one bounded task to the best ready worker, with at most one reroute. */
class WorkerDispatch {
  constructor({ worktree, sessions, nativeBudget, researchRoots, executionPolicy, workers, timeoutMs, onUsage,
    workerRouting, children, delegations, ledger, frontierLeaf, writer, planner }) {
    this.worktree = worktree;
    this.sessions = sessions;
    this.nativeBudget = nativeBudget;
    this.researchRoots = researchRoots;
    this.executionPolicy = executionPolicy;
    this.workers = workers;
    this.workerRouting = workerRouting;
    this.delegations = delegations;
    this.ledger = ledger;
    this.frontierLeaf = frontierLeaf;
    this.writer = writer;
    this.planner = planner;
    this.attempts = new WorkerAttempt({ workers, timeoutMs, onUsage, children, ledger });
  }

  /** An earlier job for the same task whose writes are unverified. It is inspected, never replayed. */
  writeReplay(cap, task) {
    const hash = workerTaskHash(task);
    return this.sessions.state.sessions.find(child => child.parentSessionId === cap.session.id
      && child.job && (!child.job.taskHash || child.job.taskHash === hash)
      && workerJobOf(child.job, child.id, this.worktree)?.replaySafe === false);
  }

  async run(raw, cap, call) {
    const task = validateWorkerTask(raw, cap.mode);
    if (task.worker === 'codex' || task.worker === 'claude') {
      const leafWorktree = task.kind === 'research' ? this.researchRoots[0] || this.worktree : this.worktree;
      return this.frontierLeaf.run(task, cap, call, leafWorktree);
    }
    const target = this.#resolveTarget(task, cap);
    if (target.refusal) return refused(target.refusal);
    // An identical task within one capability joins the job that already runs.
    cap.jobs ||= new Map();
    const identity = JSON.stringify(task);
    if (!cap.jobs.has(identity)) cap.jobs.set(identity, this.#execute(task, target, cap, call));
    return cap.jobs.get(identity);
  }

  /**
   * Where the task runs and under which policy. A trusted project workspace governs when there is
   * one; otherwise an explicit worktree is honored. The DSH factory validates that path (existing,
   * isolated, outside every protected root), and a bad one is an ordinary refusal.
   */
  #resolveTarget(task, cap) {
    const writes = ['implement', 'test'].includes(task.kind);
    const selected = cap.execution ? projectExecution.resolve(cap.execution.config, task.workspaceId || cap.execution.workspace.id,
      writes ? cap.mode : 'plan', { protectedRoots: this.executionPolicy.protectedRoots, workerOnly: true }) : null;
    if (task.workspaceId && !selected) return { refusal: 'No trusted project workspace is configured. No worker was launched.' };
    const explicit = selected?.workspace.path || task.worktree;
    let dsh;
    try { dsh = this.workers.dshForWorkspace(explicit); }
    catch (error) { return { refusal: 'Could not use that worktree: ' + (error?.message || 'invalid path') }; }
    return { writes, dsh, scoped: !!explicit, policy: selected?.policy, workspaceId: selected?.workspace.id || null,
      worktree: task.kind === 'research' ? this.researchRoots[0] : explicit || this.worktree };
  }

  async #execute(task, target, cap, call) {
    const prior = target.writes && this.writeReplay(cap, task);
    if (prior) return refused('Job ' + prior.id + ' has uncertain or partial writes. Inspect and continue with a newly scoped task; it was not replayed.');
    await this.workers.ensureWorkerReady(call.signal);
    if (call.signal.aborted) return refused('Worker request was interrupted before selection.');
    // A runner's first task in a worktree starts its composition check unready; let it settle once
    // instead of reading a stale false and routing away from DSH.
    if (target.scoped && typeof target.dsh?.check === 'function') { try { await target.dsh.check(); } catch { /* readiness below reflects the outcome */ } }
    const scopes = { agy: await this.#preflight(this.workers.agyWorker, task, target),
      dsh: await this.#preflight(target.dsh, task, target) };
    const choose = () => this.#choose(task, target, scopes, cap);
    const selection = choose();
    if (selection.provider === 'lead') {
      return refused('No suitable worker is ready (' + selection.reason + '). Workspace: ' + target.worktree
        + '. Scope checks: AGY=' + (scopes.agy.reason || 'ready') + ', DSH=' + (scopes.dsh.reason || 'ready')
        + '. Continue with your native tools in this authorized workspace.');
    }
    if (task.kind === 'research' && !this.researchRoots.length) {
      return refused('No configured research root is available. Use your authorized native tools.');
    }
    return this.#delegate({ task, target, cap, call, selection, choose });
  }

  async #preflight(runner, task, { policy, worktree, writes }) {
    if (!policy || task.kind === 'research') return { available: true, writeCapable: runner?.writeCapable === true };
    if (typeof runner?.preflight !== 'function') return { available: false, writeCapable: false, reason: 'scope_preflight_unavailable' };
    try { return await runner.preflight({ worktree, executionPolicy: policy, mode: writes ? 'build' : 'plan' }); }
    catch { return { available: false, writeCapable: false, reason: 'scope_preflight_failed' }; }
  }

  #choose(task, { scoped, dsh, writes }, scopes, cap) {
    const agyReady = this.workers.workerReady();
    // An explicitly targeted worktree is served by its own runner, so that runner's readiness
    // counts, not the default one's.
    const dshReady = scoped ? typeof dsh?.available === 'function' && dsh.available() === true : this.workers.dshWriteCapable();
    return this.workerRouting.choose({ kind: task.kind, mode: cap.mode, worker: task.worker, phaseId: cap.turnId,
      quota: this.planner.safeResources()?.agy?.quota,
      capabilities: { flash: true, agy: agyReady && scopes.agy.available === true,
        agyWrite: agyReady && scopes.agy.writeCapable === true,
        dsh: dshReady && scopes.dsh.available === true && (!writes || scopes.dsh.writeCapable === true) } });
  }

  #delegate({ task, target, cap, call, selection, choose }) {
    const provider = workerProvider(selection.provider);
    let job = null;
    return this.delegations.run({ cap, call, tool: TOOL, prompt: task.task, provider, model: modelOf(selection.provider),
      prepare: async child => {
        child.mode = target.writes ? 'build' : 'plan';
        job = child.job = { id: child.id, task: task.task, taskHash: workerTaskHash(task), kind: task.kind,
          expectedDeliverable: task.expectedDeliverable || null, worktree: target.worktree, workspaceId: target.workspaceId,
          mode: child.mode, state: 'queued', provider, attempts: [], started: false, partial: false };
        await this.sessions.save();
        if (!target.writes || this.writer.acquireForChild(child.id, cap.session.id)) return null;
        job.state = 'blocked';
        return 'Workspace is busy. No worker started.';
      },
      eventFields: raw => ({ phase: raw?.phase || 'tool', tool: raw?.tool || raw?.name, status: raw?.status,
        provider: job.provider, model: modelOf(job.provider) }),
      racesItself: true,
      start: context => this.#runAttempts({ ...context, task, target, cap, call, selection, choose }),
      // The attempts already judged themselves; the job state is the one record of how it ended.
      judge: () => ({ ok: job.state === 'finished', kind: job.state === 'finished' ? null : job.state,
        status: STATUS_OF_STATE[job.state] || 'error' }),
      failureText: value => (value.text || 'The worker did not return a verified result.')
        + '\n' + (workerJobOf(job, job.id, this.worktree)?.recovery || 'Continue with native tools; inspect unverified writes first.'),
      settle: child => { child.job = workerJobOf(job, child.id, this.worktree); },
      reply: (text, child) => 'Worker ' + job.provider + ' · ' + job.state + ' · job ' + child.id + '\n' + text });
  }

  /** Try the selected worker, then at most one other. A run that may have written is never retried. */
  async #runAttempts({ child, entry, onEvent, task, target, cap, call, selection: first, choose }) {
    const { job } = child;
    let selection = first;
    let result = null;
    let pending = null;
    try {
      for (let index = 0; index < MAX_ATTEMPTS; index += 1) {
        if (call.signal.aborted) { job.state = 'interrupted'; result = null; break; }
        const reservation = index === 0 ? call.reservation : this.ledger.reserveRetry(cap);
        if (index > 0 && cap.native && !reservation) { job.state = 'budget-paused'; break; }
        const route = selection.provider;
        const provider = workerProvider(route);
        Object.assign(entry, { provider, model: modelOf(route) });
        Object.assign(job, { provider, state: 'running', started: true });
        const record = { provider, startedAt: Date.now(), status: 'running', reason: selection.reason };
        job.attempts.push(record);
        await this.sessions.save(); // Record possible execution before invoking a writer.
        if (index > 0) recordPlanningDelegation(cap, child.id, provider, entry.model, 'start', TOOL);
        const run = this.attempts.start({ route, task, target, child, cap, call, onEvent, reservation, usageId: `${child.id}:${index}` });
        pending = run.pending;
        result = await run.settle(record);
        if (!run.mayReroute(result)) break;
        this.workerRouting.observe({ provider: route, status: result.kind || result.status, phaseId: cap.turnId, retryAfterMs: result.retryAfterMs });
        selection = choose();
        if (selection.provider === route || selection.provider === 'lead') break;
      }
    } finally {
      // An aborted call may leave the actual writer running, so the lease waits for its own promise.
      if (target.writes) Promise.resolve(pending).then(value => this.writer.releaseChild(child.id, value), () => this.writer.releaseChild(child.id));
    }
    return { ...(result || {}), provider: job.provider, model: entry.model };
  }
}

module.exports = { WorkerDispatch };
