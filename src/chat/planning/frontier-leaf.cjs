'use strict';

const { createChildSpec } = require('../cockpit-child-chats.cjs');
const { CATALOG } = require('../cockpit-models.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { recordPlanningDelegation } = require('./tools.cjs');

class FrontierLeaf {
  constructor({ timers, interactiveRunners, sessions, timeoutMs, workers, starter, control }) {
    this.timers = timers;
    this.interactiveRunners = interactiveRunners;
    this.sessions = sessions;
    this.timeoutMs = timeoutMs;
    this.workers = workers;
    this.starter = starter;
    this.control = control;
  }

  /**
   * A frontier leaf: the orchestrator named `codex` or `claude` as the worker. It runs as an
   * ordinary child chat (Plan only, no nesting, the dashboard as its sole controller), through the
   * same interactive adapter, interaction cards and trajectory a top-level turn uses, so a Claude
   * orchestrator can spawn a Codex subagent and a Codex orchestrator a tool-capable Claude one.
   * Implementation kinds are refused up front by the routing validator: frontier leaves inspect
   * and report; DSH implements.
   */
  async run(task, cap, call, taskWorktree) {
    const provider = task.worker;
    const model = CATALOG[provider].fallback;
    if (!this.workers.cli(provider) || typeof this.interactiveRunners?.[provider] !== 'function') {
      return { text: 'The ' + provider + ' worker is not available in this deployment.', isError: true };
    }
    if (cap.session.relation === 'subagent') return { text: 'A subagent chat cannot start another child chat.', isError: true };
    const text = 'Assigned workspace: ' + taskWorktree + '\nMode: plan\n' + task.task
      + (task.expectedDeliverable ? '\nExpected deliverable: ' + task.expectedDeliverable : '')
      + '\nYou are a read-only leaf worker: inspect and report. Preserve protected configuration and parallel work. Do not delegate onward.';
    let spec;
    try { spec = createChildSpec(cap.session, { text, provider, model }); }
    catch (error) { return { text: 'Could not start the ' + provider + ' worker: ' + (error?.message || 'invalid request'), isError: true }; }
    const child = spec.session;
    child.updatedAt = Date.now();
    child.contextMessageCount = child.messages.length;
    child.dispatchedBy = { sessionId: cap.session.id, turnId: cap.turnId, kind: task.kind };
    this.sessions.admit(child);
    recordPlanningDelegation(cap, child.id, provider, model, 'start', 'worker_dispatch');
    let started;
    try { started = await this.starter.start(child, spec.turn, {}); }
    catch (error) {
      const index = this.sessions.state.sessions.indexOf(child);
      if (index >= 0) this.sessions.state.sessions.splice(index, 1);
      await this.sessions.save().catch(() => {});
      recordPlanningDelegation(cap, child.id, provider, model, 'error', 'worker_dispatch');
      return { text: 'The ' + provider + ' worker was not accepted: ' + (error?.message || 'turn refused'), isError: true };
    }
    // The child settles through the normal turn machinery; this call only waits for it, bounded
    // by the turn deadline, and cancels the child if the parent call is aborted first.
    const deadline = Date.now() + this.timeoutMs;
    while (child.activeTurn && !call.signal.aborted && Date.now() < deadline) {
      await new Promise(resolve => this.timers.setTimeout(resolve, 500));
    }
    if (child.activeTurn) {
      try { this.control.cancel(child); } catch { /* best effort */ }
      recordPlanningDelegation(cap, child.id, provider, model, 'cancelled', 'worker_dispatch');
      return { text: 'Worker ' + provider + ' · cancelled · child chat ' + child.id, isError: true };
    }
    const reply = [...child.messages].reverse().find(message => message.role === 'assistant' && message.turnId === started.turnId);
    const ok = !!reply && reply.synthetic !== true && typeof reply.content === 'string' && reply.content.trim();
    const status = ok ? 'completed' : 'error';
    recordPlanningDelegation(cap, child.id, reply?.provider || provider, reply?.model || model, status, 'worker_dispatch');
    const body = ok ? reply.content.trim().slice(0, TEXT_LIMIT) : (reply?.content || 'The worker did not return a result.').slice(0, TEXT_LIMIT);
    return { text: 'Worker ' + provider + ' · ' + status + ' · child chat ' + child.id + '\n' + body, isError: !ok };
  }
}

module.exports = { FrontierLeaf };
