'use strict';

const projectExecution = require('../../workspace/cockpit-project-execution.cjs');
const { InteractiveAttempt } = require('./interactive-attempt.cjs');

class InteractiveRunner {
  constructor({
    worktree, executionPolicy, turnScope, timers, interactiveRunners, live, sessions, timeoutMs, workers,
    writer,
  }) {
    this.worktree = worktree;
    this.executionPolicy = executionPolicy;
    this.turnScope = turnScope;
    this.timers = timers;
    this.interactiveRunners = interactiveRunners;
    this.live = live;
    this.sessions = sessions;
    this.timeoutMs = timeoutMs;
    this.workers = workers;
    this.writer = writer;
  }

  /**
   * One interactive turn. The adapter streams bounded partial text and asks the broker to resolve
   * a question or an approval; the request is persisted before it is published, the turn keeps its
   * active lease while it waits, and only the user's validated answer (or a cancel) settles it.
   * The adapter runs behind its own child controller, so the turn deadline and a cancel abort the
   * real adapter and settle the turn even when it ignores its signal, and every pending request is
   * cleared honestly. Interactive turns are read-only, so no writer lease is ever released here.
   */
  run(provider, plan, prompt, session, turn, entry, signal, nativeSessionId, gitEnv, planningTools, nativePolicy) {
    return new Promise(resolve => {
      const attempt = new InteractiveAttempt({ provider, plan, session, turn, entry, signal, nativeSessionId,
        nativePolicy, sessions: this.sessions, live: this.live, timers: this.timers, timeoutMs: this.timeoutMs,
        resolve });
      if (!attempt.begin()) return;
      const native = this.turnScope.nativeFor(session, plan, provider);
      const releaseRunner = native && plan.mode === 'build' ? this.writer.retain(session.id) : () => {};
      let pending;
      try {
        pending = this.interactiveRunners[provider](
          this.request({ provider, plan, prompt, session, turn, gitEnv, planningTools, native, attempt }));
      } catch {
        releaseRunner();
        attempt.done(attempt.failed('error'));
        return;
      }
      Promise.resolve(pending).then(releaseRunner, () => releaseRunner());
      attempt.follow(pending);
    });
  }

  request({ provider, plan, prompt, session, turn, gitEnv, planningTools, native, attempt }) {
    return { executable: this.workers.cli(provider) || provider, prompt, model: plan.model,
      effort: plan.effort || null, mode: plan.mode, threadTitle: session.title,
      worktree: turn.execution?.workspace.path || this.worktree, ...attempt.callbacks(),
      // "Allow for session" grants recorded on this chat for this provider (Claude keeps them
      // in memory per run and reports the updated list on its result; Codex holds its own).
      ...(Array.isArray(session.permissionRules?.[provider]) ? { sessionRules: session.permissionRules[provider] } : {}),
      // The parent-owned planning seam: a loopback URL plus a single-attempt capability. An
      // adapter that was not handed one keeps exactly its previous behavior.
      ...(planningTools ? { planningTools } : {}),
      ...(native ? { executionPolicy: turn.execution?.policy || this.executionPolicy } : {}),
      // The process-only git environment is handed over whole, and only when it exists: an
      // injected adapter (or a deployment without the helper) keeps the runner's own default.
      ...(gitEnv ? { gitEnv: projectExecution.dependencyEnvironment(turn.execution?.policy, gitEnv) } : {}) };
  }
}

module.exports = { InteractiveRunner };
