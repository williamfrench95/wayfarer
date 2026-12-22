'use strict';

const crypto = require('node:crypto');
const { MODE, SEAM_HOST, SEAM_PATH, planningModeOf } = require('../../shared/planning-tools.cjs');
const { NATIVE_POLICY_VERSION } = require('../core/native-handles.cjs');

class TurnScope {
  constructor({ nativeProfile, trustedPlanningBase, interactiveRunners, projects }) {
    this.nativeProfile = nativeProfile;
    this.trustedPlanningBase = trustedPlanningBase;
    this.interactiveRunners = interactiveRunners;
    this.projects = projects;
  }

  nativeFor(session, plan, provider = plan && plan.provider) {
    return this.nativeProfile
    && session && !session.relation && plan && !plan.rolePrefix && ['codex', 'claude'].includes(provider);
  }

  planningBaseUrlFor(port) {
    if (this.trustedPlanningBase) return this.trustedPlanningBase;
    const value = Number(port);
    if (!Number.isInteger(value) || value < 1 || value > 65535) return null;
    return `http://${SEAM_HOST}:${value}${SEAM_PATH}`;
  }

  /**
   * An eligible parent is a top-level (never a child) Codex/Claude plan turn, or a read-only build
   * turn, that is actually running through an interactive adapter which can carry the seam. A
   * review role is never eligible: it audits only the material already in the conversation.
   */
  planningEligible(session, plan, provider) {
    return Boolean(session && plan
    && !session.relation
    && (provider === 'codex' || provider === 'claude')
    && (plan.mode === 'plan' || plan.mode === 'build')
    && !(plan.mode === 'build' && plan.allowEdits === true && !this.nativeFor(session, plan, provider))
    && !plan.rolePrefix
    && typeof this.interactiveRunners[provider] === 'function'
    && this.planningBaseUrlFor(plan.planningPort) !== null);
  }

  /**
   * A top-level Claude review-role turn (today the explicit `spawn Opus` entry path) owns the review
   * scope: exactly the two read-only helpers, and never the Plan/Build service surface, the artifact
   * opener or a nested `claude_review`. A delegated child, a non-Claude reviewer (Sol/Luna) and a
   * turn without a live interactive adapter stay strict leaves.
   */
  reviewEligible(session, plan, provider) {
    return Boolean(session && plan
    && session.relation !== 'subagent'
    && provider === 'claude'
    && !!plan.rolePrefix
    && (plan.mode === 'plan' || plan.mode === 'build')
    && !(plan.mode === 'build' && plan.allowEdits === true)
    && typeof this.interactiveRunners[provider] === 'function'
    && this.planningBaseUrlFor(plan.planningPort) !== null);
  }

  /**
   * The governed planning scope of one attempt, or null when the attempt owns no capability. This is
   * the single source of truth for the prompt boilerplate, the live capability's mode and the native
   * policy fingerprint. It is computed from the session and the plan alone — never from a tool
   * argument — so no caller can widen its own scope.
   */
  planningScopeFor(session, plan, provider) {
    if (plan && plan.rolePrefix) {
      return this.reviewEligible(session, plan, provider) ? MODE.review : null;
    }
    if (!this.planningEligible(session, plan, provider)) return null;
    return plan.mode === 'build' ? 'build' : 'plan';
  }

  /**
   * The governing-policy fingerprint a native handle is created — and later resumed — under. It
   * names exactly the capability scope that governs the turn: the leaf rule, the top-level Plan
   * orchestrator or the top-level Build orchestrator, plus whether the turn is a reviewer role and
   * whether the session is a delegated child. Plan-vs-Build, reviewer and child scope are all part
   * of it, so a handle minted under a more permissive policy is never resumed into a constrained
   * one. It deliberately excludes the ephemeral live port and the presence of a particular worker,
   * which change across restarts and must not silently invalidate an otherwise identical policy.
   */
  nativePolicyOf(session, plan, provider) {
    if (this.nativeFor(session, plan, provider)) {
      const execution = session.activeTurn?.execution || this.projects.executionFor(session, plan.mode);
      const suffix = execution ? '.scope-' + crypto.createHash('sha256')
        .update(execution.policy.revision + ':' + execution.workspace.id).digest('hex').slice(0, 16) : '';
      return `native-v${NATIVE_POLICY_VERSION}.native-agent-${plan.mode === 'build' ? 'build' : 'plan'}.parent.top` + suffix;
    }
    const isChild = !!(session && session.relation === 'subagent');
    const reviewer = !!(plan && plan.rolePrefix);
    const rawMode = plan && typeof plan.mode === 'string' ? plan.mode : null;
    const mode = planningModeOf(rawMode);
    const declared = mode === rawMode;
    const editable = mode === 'build' && !!(plan && plan.allowEdits === true);
    // A top-level Claude review-role turn now owns the review scope, so it gets its own
    // `review-orchestrator` fingerprint: a normal Plan/Build handle is never resumed into a
    // reviewer turn (and vice versa), and the ephemeral port stays out of the token so the same
    // policy still resumes across restarts.
    const reviewOrchestrator = !isChild && reviewer && provider === 'claude' && declared && !editable;
    const orchestrator = !isChild && !reviewer && !editable
      && (provider === 'codex' || provider === 'claude')
      && declared;
    const scope = reviewOrchestrator ? 'review-orchestrator'
      : !orchestrator ? 'leaf'
      : mode === 'build' ? 'build-orchestrator'
        : mode === MODE.review ? 'review-orchestrator' : 'plan-orchestrator';
    return `native-v${NATIVE_POLICY_VERSION}.${scope}.${reviewer ? 'reviewer' : 'parent'}.${isChild ? 'child' : 'top'}`;
  }
}

module.exports = { TurnScope };
