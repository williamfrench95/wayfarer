'use strict';

const crypto = require('node:crypto');
const { activityEventOf, recordActivity } = require('../core/activity.cjs');
const { NATIVE_SESSION_MISSING, diagnosticForOutcome, diagnosticOf } = require('../core/errors.cjs');
const { sessionMessages } = require('../core/history.cjs');
const { advanceNativeWatermark, invalidateNativeHandle } = require('../core/native-handles.cjs');
const { agyUsageRecord } = require('../core/provider-output.cjs');
const { finishTurn } = require('./settle.cjs');

const MAX_PROVIDER_ATTEMPTS = 3;

const hasToolActivity = entry => Array.isArray(entry.activity)
  && entry.activity.some(event => event && (event.phase === 'tool' || event.tool));

// The user's own new message is the retrieval query for a turn: the compiled bundle is built
// before the provider is picked, so the memory that reaches a turn is decided by the same
// request the provider will see and never by anything the provider said.
function retrievalQuery(session) {
  const list = sessionMessages(session);
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index] && list[index].role === 'user' && typeof list[index].content === 'string') return list[index].content;
  }
  return '';
}

// The Build guidance helper predates native Build. Replace only its blanket content ban; its
// exact-path, process-only trust and no persistent Git config rules still apply.
function buildGuidance(guidance) {
  return guidance.replace(
    'These cockpit tasks are read-only: do not write repository content, the index, refs or git config.',
    'Native Build permits user-authorized repository edits and tests. Index or ref changes require user authorization; never modify persistent git config.');
}

function turnStatusOf(turn) {
  const has = status => turn.trajectory.some(entry => entry.status === status);
  return has('completed') ? 'completed' : has('cancelled') ? 'cancelled' : has('timeout') ? 'timeout' : has('paused') ? 'paused' : 'error';
}

class TurnExecutor {
  constructor({
    worktree, childEnvironment, turnScope, runners, gitTrust, live, interactiveRunners, onUsage, sessions,
    ledger, memory, workers, writer, planner, prompts, cliRunner, adapterRunner, interactiveRunner,
    deepseekRunner, agyRunner, onSettled,
  }) {
    this.worktree = worktree;
    this.childEnvironment = childEnvironment;
    this.turnScope = turnScope;
    this.runners = runners;
    this.gitTrust = gitTrust;
    this.live = live;
    this.interactiveRunners = interactiveRunners;
    this.onUsage = onUsage;
    this.sessions = sessions;
    this.ledger = ledger;
    this.memory = memory;
    this.workers = workers;
    this.writer = writer;
    this.planner = planner;
    this.prompts = prompts;
    this.cliRunner = cliRunner;
    this.adapterRunner = adapterRunner;
    this.interactiveRunner = interactiveRunner;
    this.deepseekRunner = deepseekRunner;
    this.agyRunner = agyRunner;
    this.onSettled = onSettled;
  }

  async execute(session, turn, plan) {
    const query = retrievalQuery(session);
    // A second compile happens only when a provider actually attempts a native resume: that plan
    // omits the recent transcript from the envelope so the delta is never duplicated.
    const material = {
      // Every cockpit turn is a leaf job: the no-recursion prefix wraps the whole prompt handed to
      // the installed CLIs, and an explicit review role still sees only the session material. The
      // boilerplate is charged against the same character budget as the transcript.
      prompt: this.prompts.promptFor(session, plan, this.memory.bundleFor(session, plan, query, { includeRecent: true })),
      nativeMemory: () => this.memory.bundleFor(session, plan, query, { includeRecent: false }),
    };
    // One abort controller per turn: cancel aborts exactly the turn it owns, while the shared
    // chat.aborts cleanup keeps reaching every adapter through close() as before.
    const controller = new AbortController();
    this.live.aborts.add(controller);
    this.live.turnAbort.set(turn.id, { controller, stop: null });
    // One bounded sequence of distinct providers per auto turn: the requested frontier, a healthy
    // other frontier, then DSH (at most three provider attempts). A native-recovery retry on the
    // same provider has its own separate allowance and never consumes a provider slot. A provider
    // that already ran is never replayed, and partial output or a tool side effect ends the
    // sequence via review_required.
    const state = {
      provider: plan.provider,
      model: plan.model,
      attempted: new Set([plan.provider]),
      providersLeft: MAX_PROVIDER_ATTEMPTS,
      // A native resume the provider itself disowned as "no such session" is the one failure the
      // cockpit may retry, exactly once: `recovering` marks the attempt that follows and
      // `recoveryUsed` makes the decision at-most-once; no other failure is ever retried here.
      recovering: false,
      recoveryUsed: false,
      lastOutcome: null,
      lastModel: plan.model,
      lastInteractive: false,
    };
    try {
      await this.runSequence(session, turn, plan, material, controller, state);
    } catch (error) {
      this.settleError(turn, controller, state, error, session);
    } finally {
      await this.cleanup(session, turn, plan, controller);
    }
  }

  async runSequence(session, turn, plan, material, controller, state) {
    while (state.providersLeft > 0 || state.recovering) {
      if (await this.attempt(session, turn, plan, material, controller, state)) return;
    }
    // Both allowances are spent without a terminal attempt. This is unreachable in the normal
    // sequence, but exhausting them must still finish the turn with the last honest outcome and
    // diagnostic instead of leaving the session running with no answer.
    const { lastOutcome } = state;
    const exhausted = lastOutcome && lastOutcome.diagnostic ? lastOutcome.diagnostic
      : state.lastInteractive && lastOutcome ? diagnosticForOutcome(lastOutcome) : null;
    finishTurn(session, turn, exhausted ? { ...lastOutcome, diagnostic: exhausted } : lastOutcome, state.provider, state.lastModel);
  }

  // One provider attempt. Returns true when the sequence is over (finished, or the chat is closing).
  async attempt(session, turn, plan, material, controller, state) {
    const { provider, model } = state;
    // Only a fresh provider attempt spends a slot; the recovery retry is the extra allowance.
    const recoveryAttempt = state.recovering;
    if (!recoveryAttempt) state.providersLeft -= 1;
    state.recovering = false;
    const entry = { id: crypto.randomUUID(), model, status: 'running', startedAt: Date.now(), durationMs: null };
    if (recoveryAttempt) entry.recovery = true;
    turn.trajectory.push(entry);
    const run = await this.runProvider(session, turn, plan, entry, material, controller, state);
    const outcome = this.recordOutcome(session, turn, plan, entry, run, provider, model);
    state.lastOutcome = outcome;
    state.lastModel = entry.model;
    state.lastInteractive = run.native;
    this.reportUsage(entry, outcome, provider);
    if (this.live.closing) return true; // close() owns the interrupted marker for this turn
    return this.conclude(session, turn, plan, entry, run, outcome, state);
  }

  // Picks the runner for the current provider. Returns { outcome, native, resumed, policy }, where
  // `native` marks an interactive attempt and `resumed` one that continued the provider's own thread.
  async runProvider(session, turn, plan, entry, material, controller, state) {
    const { provider, model } = state;
    const plain = outcome => ({ outcome, native: false, resumed: false, policy: null });
    const adapterPlan = { model, allowEdits: plan.allowEdits, signal: controller.signal, sessionId: session.id, execution: turn.execution };
    if (provider === 'deepseek') {
      return plain(await (typeof this.runners.deepseek === 'function'
        ? this.adapterRunner.run('deepseek', material.prompt, adapterPlan)
        : this.deepseekRunner.run(material.prompt, controller.signal, model)));
    }
    if (provider === 'agy') {
      return plain(typeof this.runners.agy === 'function'
        ? await this.adapterRunner.run('agy', material.prompt, adapterPlan)
        : await this.agyRunner.run(session, entry.startedAt, { model, signal: controller.signal }));
    }
    if (provider === 'dsh') return plain(await this.adapterRunner.run(provider, material.prompt, adapterPlan));
    if (!this.workers.cli(provider)) {
      return plain({ status: 'error', kind: 'unavailable', text: '', partial: false, model, usage: null, startedAt: entry.startedAt, durationMs: 0 });
    }
    // An explicit Plan/Build turn uses the interactive adapter when one is deployed; without
    // one the legacy one-shot runner keeps the turn working exactly as it did before.
    if (plan.mode && typeof this.interactiveRunners[provider] === 'function') {
      return this.runNative(session, turn, plan, entry, material.nativeMemory, controller, provider, model);
    }
    const bindStop = stop => { const bound = this.live.turnAbort.get(turn.id); if (bound) bound.stop = stop; };
    return plain(await this.cliRunner.run(provider, { model, effort: plan.effort, allowEdits: plan.allowEdits }, material.prompt, bindStop));
  }

  async runNative(session, turn, plan, entry, nativeMemory, controller, provider, model) {
    // A native attempt resumes this provider's own thread only when its watermark is still
    // inside the retained history, so the prompt is the unseen delta on a resume and the
    // whole bounded transcript on a fresh start — never a replay the provider already saw.
    // The native plan already carries the leaf and role boilerplate inside its own budget.
    const native = this.prompts.planNative(session, provider, plan, nativeMemory());
    const policy = this.turnScope.nativePolicyOf(session, plan, provider);
    if (native.checkpointReason) entry.nativeCheckpoint = {
      reason: 'policy_changed',
      message: 'Started a clean native checkpoint from shared chat history because stored instructions use another policy. Existing native session files were preserved.',
    };
    if (native.resumeAbandoned) entry.memoryResumeAbandoned = true;
    const { prompt, env } = await this.nativePromptFor(session, turn, plan, entry, provider, native.prompt);
    // A top-level Codex/Claude plan (or read-only build) turn owns the planning tools for the
    // life of this one attempt: the capability is minted here and revoked the moment the
    // adapter settles, whatever the outcome, so a settled or cancelled turn leaves nothing
    // callable behind.
    const scope = this.turnScope.planningScopeFor(session, plan, provider);
    const capability = scope ? this.ledger.issue(session, turn, provider,
      this.turnScope.planningBaseUrlFor(plan.planningPort), controller.signal,
      event => { try { const safe = activityEventOf(event); if (safe) recordActivity(entry, safe); } catch { /* telemetry never fails a turn */ } },
      { mode: scope, reviewRole: Boolean(plan.rolePrefix) }) : null;
    try {
      const outcome = await this.interactiveRunner.run(provider, { ...plan, model, effort: plan.effort, mode: plan.mode }, prompt,
        session, turn, entry, controller.signal, native.nativeSessionId, env,
        capability ? { url: capability.url, token: capability.token, mode: capability.mode } : null,
        policy);
      return { outcome, native: true, resumed: !!native.nativeSessionId, policy };
    } finally {
      if (capability) this.ledger.revoke(capability);
    }
  }

  // A real interactive child gets the process-only git trust environment and the prompt
  // guidance that explains it. The environment is passed whole to the adapter; a discovery
  // failure never fails the turn — the read-only chat continues without it, the adapter
  // keeps its own default environment, and the attempt carries an honest warning.
  async nativePromptFor(session, turn, plan, entry, provider, basePrompt) {
    let prompt = basePrompt;
    const git = this.gitTrust.applies(provider) ? await this.gitTrust.contextFor(turn.execution?.workspace.path || this.worktree) : null;
    if (git) {
      entry.gitTrust = git.available ? { available: true } : { available: false, code: git.code };
      if (git.guidance) {
        const build = this.turnScope.nativeFor(session, plan, provider) && plan.mode === 'build';
        prompt = (build ? buildGuidance(git.guidance) : git.guidance) + '\n\n' + prompt;
      }
    }
    if (turn.execution) prompt = 'Project workspaces (use their ids with worker_dispatch):\n'
      + turn.execution.config.workspaces.map(w => w.id + ': ' + w.path).join('\n')
      + '\nCurrent workspace: ' + turn.execution.workspace.id + '\n\n' + prompt;
    return { prompt, env: git && git.available ? git.env : this.childEnvironment };
  }

  // Records what an attempt did on its trajectory entry and returns the (possibly rewritten) outcome.
  recordOutcome(session, turn, plan, entry, run, provider, model) {
    let { outcome } = run;
    const failed = outcome.status !== 'completed';
    // A cancel is the user's own decision: an attempt that did not genuinely complete is
    // recorded as cancelled, never dressed up as a provider failure or a completed turn.
    if (turn.cancelled === true && failed) outcome = { ...outcome, status: 'error', kind: 'cancelled' };
    // A native attempt that did not genuinely complete leaves the provider's own thread in an
    // unknown position, so the cockpit's link to it is dropped instead of resumed blind later.
    if (run.native && outcome.status !== 'completed' && !this.turnScope.nativeFor(session, plan, provider)) invalidateNativeHandle(session, provider);
    // A failed interactive attempt publishes exactly one sanitized diagnostic. The adapter's raw
    // error text (stderr, URLs, paths, prompts, credentials) never reaches the attempt or store.
    if (run.native && outcome.status !== 'completed') {
      const diagnostic = diagnosticForOutcome(outcome);
      if (diagnostic) { entry.diagnostic = diagnostic; outcome = { ...outcome, diagnostic }; }
    }
    const budget = this.ledger.budgets.get(turn.id);
    if (budget?.pauseReason && this.turnScope.nativeFor(session, plan, provider) && outcome.status === 'completed') {
      outcome = { ...outcome, status: 'paused', kind: 'budget',
        text: (outcome.text ? outcome.text + '\n\n' : '') + 'Worker budget paused. Continue explicitly in a new user turn; unfinished work remains.' };
    }
    // The provider's own report is the recorded truth; the requested model stays visible
    // separately on the message, so a downgrade is never presented as the requested model.
    entry.model = outcome.model || model;
    entry.status = outcome.kind === 'cancelled' ? 'cancelled' : outcome.status;
    entry.durationMs = Date.now() - entry.startedAt;
    return outcome;
  }

  // DSH usage arrives through its normalized JSONL collector, so reporting it here as well
  // would double count. Direct Flash and the CLI providers keep the generic path.
  reportUsage(entry, outcome, provider) {
    if (!outcome.usage || !this.onUsage || provider === 'dsh') return;
    if (provider === 'agy') {
      try { this.onUsage(agyUsageRecord(entry.model, outcome.usage, outcome.responseId || entry.id, entry.startedAt)); } catch {}
      return;
    }
    try {
      this.onUsage({ id: outcome.responseId || entry.id, at: entry.startedAt, value: { model: entry.model,
        usage: { input_tokens: outcome.usage.input, output_tokens: outcome.usage.output,
          input_tokens_details: { cached_tokens: outcome.usage.cached ?? null } } } });
    } catch { /* usage reporting never breaks the turn */ }
  }

  // Decides what follows an attempt. Returns true when the turn is finished, false to keep going
  // (rerouted to another provider, or one native recovery retry on the same provider).
  conclude(session, turn, plan, entry, run, outcome, state) {
    const { provider, model } = state;
    if (outcome.status === 'completed' || outcome.status === 'paused') {
      finishTurn(session, turn, outcome, provider, entry.model);
      // The provider has now seen the assistant message this turn just appended, so the
      // watermark is advanced after that append: the next turn resumes from exactly here. This
      // is a no-op for every turn that owns no provider-native session.
      advanceNativeWatermark(session, provider, outcome.nativeSessionId, run.policy);
      return true;
    }
    // A quota failure on an auto turn is re-decided by the policy module, which owns the 85%
    // threshold, the frontier shift, the DSH hand-off and every pause reason (including partial
    // output or tool side effects). Auto stays fallback-eligible even when the UI pinned a model;
    // only a manual provider choice or a leading routing command is never remapped.
    const reroutable = plan.requested === 'auto' && !plan.routed && !plan.allowEdits;
    const reroute = reroutable && state.providersLeft > 0 && outcome.kind === 'quota'
      ? this.planner.consultPolicy({ provider, model }, { fallbackUsed: state.attempted.has('dsh'),
        attempt: { httpStatus: 429, retryAfterMs: outcome.retryAfterMs,
          hasOutput: outcome.partial === true || turn.partialText !== '',
          sideEffectsPossible: hasToolActivity(entry) } })
      : null;
    if (!reroute || reroute.action !== 'dispatch' || state.attempted.has(reroute.provider)) {
      // Recovery is bounded to the single exact condition: a resumed native thread the provider
      // disowned, with no partial text, no tool activity and no cancellation. The conversation
      // is preserved, the stale link was already dropped, and the next attempt is a fresh
      // bounded checkpoint on the same provider, marked as the recovery.
      const recover = run.native && run.resumed && !state.recoveryUsed
        && outcome.errorCode === NATIVE_SESSION_MISSING
        && outcome.partial !== true
        && !turn.partialText
        && !hasToolActivity(entry)
        && turn.cancelled !== true
        && !this.live.closing;
      if (recover) { state.recoveryUsed = true; state.recovering = true; return false; }
      finishTurn(session, turn, outcome, provider, entry.model);
      return true;
    }
    turn.routingReason = turn.routingReason || reroute.reason;
    state.attempted.add(reroute.provider);
    state.provider = reroute.provider;
    state.model = reroute.model;
    return false;
  }

  settleError(turn, controller, state, error, session) {
    // An aborted or already cancelled turn stays cancelled whatever error the aborted adapter
    // surfaced: a Stop is the user's own decision, never a provider failure.
    const aborted = controller.signal.aborted || turn.cancelled === true;
    const entry = turn.trajectory[turn.trajectory.length - 1];
    const diagnostic = aborted ? null : diagnosticOf('generic');
    if (entry && entry.status === 'running') {
      entry.status = aborted ? 'cancelled' : 'error';
      entry.durationMs = Date.now() - entry.startedAt;
      if (diagnostic) entry.diagnostic = diagnostic;
    }
    finishTurn(session, turn, { status: 'error', text: '', kind: aborted ? 'cancelled' : 'error',
      partial: !!turn.partialText, ...(diagnostic ? { diagnostic } : {}) }, state.provider, state.model);
  }

  async cleanup(session, turn, plan, controller) {
    if (plan.allowEdits === true || plan.nativeWriter) this.writer.release(session.id);
    // A settled turn owns no planning capability any more, and its delegation budget is spent.
    for (const candidate of [...this.ledger.capabilities.values()]) {
      if (candidate.turnId === turn.id) this.ledger.revoke(candidate);
    }
    this.ledger.budgets.delete(turn.id);
    this.live.aborts.delete(controller);
    this.live.turnAbort.delete(turn.id);
    // Delivery controls are bound to a live attempt; a settled turn has none to steer.
    this.live.controls.delete(turn.id);
    // Settling clears the streaming buffer: partial text belongs to a live turn only.
    turn.partialText = '';
    turn.status = turnStatusOf(turn);
    this.live.running.delete(turn);
    session.activeTurn = null;
    session.updatedAt = Date.now();
    if (!this.live.closing) {
      await this.sessions.save().catch(() => {});
      this.onSettled(plan.planningPort);
    }
  }
}

module.exports = { TurnExecutor };
