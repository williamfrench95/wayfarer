'use strict';
// The SDK `canUseTool` gate. Decision order is the security contract:
//   1. a cancelled run denies everything;
//   2. a native profile runs the fail-closed policy denial first;
//   3. legacy runs auto-allow only Read/Glob/Grep;
//   4. the owned planning tools are allowed by exact name, and only when the
//      backend seam was approved;
//   5. AskUserQuestion and the Plan exit relay to the human;
//   6. a native profile asks for (or scope-allows) everything else; legacy
//      runs deny it and record a policy violation.

const { isObject } = require('../../shared/validate.cjs');
const { scopedNativeEdit } = require('./execution-policy.cjs');
const { PLAN_CONTROL_TOOL, QUESTION_TOOL, READ_ONLY_TOOLS } = require('./tools.cjs');
const { ownedToolInputError } = require('./tool-policy.cjs');
const { normalizeQuestions, buildAnswers } = require('./questions.cjs');
const { nativeIdFor } = require('./interactions.cjs');
const { allowUnchanged, deny } = require('./decisions.cjs');
const CANCELLED = 'Claude interactive run was cancelled.';

class PermissionGate {
  #plan;
  #worktree;
  #cancellation;
  #broker;
  #nativePolicy;
  #nativePermission;
  #violations = [];

  constructor({ plan, worktree, cancellation, broker, nativePolicy, nativePermission }) {
    this.#plan = plan;
    this.#worktree = worktree;
    this.#cancellation = cancellation;
    this.#broker = broker;
    this.#nativePolicy = nativePolicy;
    this.#nativePermission = nativePermission;
  }

  /** Names of tools denied by policy, in order; a non-empty list rejects the turn. */
  get violations() { return this.#violations; }

  async canUseTool(toolName, toolInput = {}, context = {}) {
    const { nativeProfile, planMode, planningSeam, planningToolNames } = this.#plan;
    if (this.#cancellation.cancelled || context.signal?.aborted) return deny(CANCELLED);
    if (nativeProfile) {
      const denial = await this.#nativePolicy.denial(toolName, toolInput, context);
      if (denial) return this.#violation(toolName, denial);
    }
    if (!nativeProfile && READ_ONLY_TOOLS.includes(toolName)) return allowUnchanged(toolInput);
    // The owned planning tools are allowed by exact name only, and only when
    // the seam was approved. This is the fallback gate: any other MCP tool,
    // subagent, write or shell tool is denied below.
    if (planningSeam && planningToolNames.includes(toolName)) return this.#ownedPlanningTool(toolName, toolInput, context);
    if (toolName === QUESTION_TOOL) return this.#askQuestion(toolInput, context);
    if (toolName === PLAN_CONTROL_TOOL && planMode) return this.#askPlanExit(toolInput, context);
    if (nativeProfile) return this.#nativeFallback(toolName, toolInput, context);
    return this.#violation(toolName, `Tool "${toolName}" is not permitted in the read-only Claude cockpit orchestrator.`);
  }

  #violation(toolName, message) {
    this.#violations.push(toolName);
    return deny(message);
  }

  #ownedPlanningTool(toolName, toolInput, context) {
    const denial = ownedToolInputError(toolName, toolInput, this.#plan.planningBuildSeam);
    if (denial) return this.#violation(toolName, denial);
    if (this.#plan.nativeProfile && context.matchedAskRule) return this.#nativePermission.request(toolName, toolInput, context);
    return allowUnchanged(toolInput);
  }

  #nativeFallback(toolName, toolInput, context) {
    const { planMode, executionPolicy } = this.#plan;
    if (executionPolicy.trustedProject && !planMode && !context.matchedAskRule
      && !context.blockedPath && scopedNativeEdit(toolName, toolInput, context.cwd || this.#worktree, executionPolicy)) {
      return { behavior: 'allow', updatedInput: toolInput };
    }
    return this.#nativePermission.request(toolName, toolInput, context);
  }

  /** Shared tail of a question/Plan-exit round trip: a denial, or null to continue. */
  #interactionDenial(interaction, cancelledMessage, cancelFailure) {
    if (this.#cancellation.cancelled || interaction.cancel || interaction.value?.decision === 'cancel') {
      if (!this.#cancellation.cancelled) this.#broker.recordFailure(cancelFailure);
      return deny(cancelledMessage);
    }
    if (interaction.error) {
      this.#broker.recordFailure(interaction.error);
      return deny(interaction.error.message);
    }
    return null;
  }

  async #askQuestion(toolInput, context) {
    const rawQuestions = isObject(toolInput) ? toolInput.questions : null;
    const questions = normalizeQuestions(toolInput);
    if (!questions.length) {
      const failure = { code: 'question_invalid', message: 'AskUserQuestion did not provide any usable questions.' };
      this.#broker.recordFailure(failure);
      return deny(failure.message);
    }
    const payload = { kind: 'question', provider: 'claude', questions };
    const nativeId = nativeIdFor(context);
    if (nativeId) payload.nativeId = nativeId;
    const interaction = await this.#broker.ask(payload, context.signal);
    const cancelled = { code: 'cancelled', message: 'The user cancelled the Claude question.' };
    const denial = this.#interactionDenial(interaction, cancelled.message, cancelled);
    if (denial) return denial;
    const answers = buildAnswers(questions, interaction.value?.answers);
    if (!answers) {
      const failure = { code: 'question_unanswered', message: 'The user did not provide an answer for every Claude question.' };
      this.#broker.recordFailure(failure);
      return deny(failure.message);
    }
    return {
      behavior: 'allow',
      updatedInput: { ...(isObject(toolInput) ? toolInput : {}), questions: rawQuestions || toolInput?.questions, answers },
    };
  }

  async #askPlanExit(toolInput, context) {
    const payload = { kind: 'approval', provider: 'claude', action: PLAN_CONTROL_TOOL,
      details: isObject(toolInput) ? toolInput : {} };
    const nativeId = nativeIdFor(context);
    if (nativeId) payload.nativeId = nativeId;
    const interaction = await this.#broker.ask(payload, context.signal);
    const cancelled = { code: 'cancelled', message: 'The user cancelled the plan-mode exit request.' };
    const denial = this.#interactionDenial(interaction, cancelled.message, cancelled);
    if (denial) return denial;
    const decision = interaction.value?.decision;
    if (decision === 'allow') return allowUnchanged(toolInput);
    if (decision === 'deny') return deny('The user kept Claude in read-only plan mode.');
    const failure = { code: 'approval_unanswered', message: 'The user did not answer the plan-mode exit request.' };
    this.#broker.recordFailure(failure);
    return deny(failure.message);
  }
}

module.exports = { PermissionGate };
