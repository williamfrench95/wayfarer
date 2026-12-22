'use strict';

const projectExecution = require('../../workspace/cockpit-project-execution.cjs');
const { AGY_MODEL } = require('../cockpit-models.cjs');
const { AGY_PREAMBLE } = require('../core/prompts.cjs');
const { agyUsageRecord } = require('../core/provider-output.cjs');
const { outcomeBy } = require('./delegation.cjs');
const { FLASH_MODEL, PLANNING_OK_STATUSES, PLANNING_TIMEOUT_MS } = require('./tools.cjs');

// Read-only workers may report completion with a synonym (`ok`, `success`, ...).
const judge = outcomeBy(status => PLANNING_OK_STATUSES.has(status));

const usageOf = ({ usage }) => (usage && typeof usage === 'object'
  ? { input: usage.input ?? null, output: usage.output ?? null, cached: usage.cached ?? null,
    total: usage.total ?? null, thinking: usage.thinking ?? null } : null);

/** `flash_inspect` and `agy_research`: one read-only question for a cheaper model. */
class InspectionTools {
  constructor({ worktree, researchRoots, executionPolicy, workers, agyRunner, ledger, children, delegations, onUsage }) {
    this.worktree = worktree;
    this.researchRoots = researchRoots;
    this.executionPolicy = executionPolicy;
    this.workers = workers;
    this.agyRunner = agyRunner;
    this.ledger = ledger;
    this.children = children;
    this.delegations = delegations;
    this.onUsage = onUsage;
  }

  async flashInspect({ prompt }, cap, call) {
    const runner = this.workers.flashRunner;
    if (typeof runner !== 'function') return { text: 'The Flash inspector is not available in this deployment.', isError: true };
    const { execution } = cap;
    return this.delegations.run({ cap, call, tool: 'flash_inspect', prompt, provider: 'deepseek', model: FLASH_MODEL, judge,
      start: ({ onEvent }) => runner({ prompt, worktree: execution?.workspace.path || this.worktree,
        executionPolicy: execution ? projectExecution.resolve(execution.config, execution.workspace.id, 'plan',
          { protectedRoots: this.executionPolicy.protectedRoots, workerOnly: true }).policy : undefined,
        signal: call.signal, onEvent }),
      bill: (value, child, model) => {
        this.ledger.chargeWorkerCost(cap, value, call.reservation);
        this.children.reportUsage(model, usageOf(value), child.id, Date.now());
      },
      // A failure may still carry deterministic evidence from the tools that genuinely ran; it is
      // surfaced so an incomplete inspection is never mistaken for "no findings".
      failureText: (value, kind) => {
        const failure = `Flash inspection did not complete (${kind || 'error'}).`;
        const evidence = typeof value.verifiedEvidence === 'string' ? value.verifiedEvidence.trim() : '';
        return evidence ? `${failure} [Incomplete inspection; verified evidence follows]\n${evidence}` : failure;
      } });
  }

  async agyResearch({ prompt }, cap, call) {
    const injected = this.workers.agyRunnerOf();
    const { signal } = call;
    return this.delegations.run({ cap, call, tool: 'agy_research', prompt, provider: 'agy', model: AGY_MODEL, judge,
      start: () => (injected
        ? injected({ prompt: AGY_PREAMBLE + prompt, model: AGY_MODEL, allowEdits: false,
          worktree: this.researchRoots[0], timeoutMs: PLANNING_TIMEOUT_MS, signal })
        : this.agyRunner.run(null, Date.now(), { query: prompt, signal, timeoutMs: PLANNING_TIMEOUT_MS })),
      bill: (value, child, model) => {
        this.ledger.chargeWorkerCost(cap, value, call.reservation);
        const usage = usageOf(value);
        if (!usage || !this.onUsage) return;
        try { this.onUsage(agyUsageRecord(model, usage, value.responseId || child.id, Date.now())); }
        catch { /* usage reporting never breaks a delegation */ }
      },
      failureText: (value, kind) => `AGY research did not complete (${kind || 'error'}).` });
  }
}

module.exports = { InspectionTools };
