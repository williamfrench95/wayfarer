'use strict';
// The native permission request: an ordinary tool call that policy allows but
// native settings did not auto-approve. A standing session grant answers
// without a prompt; otherwise the cockpit user decides, and the answer is
// validated and re-checked against policy before anything is allowed.
//
// Approval payload: {kind:'approval', provider:'claude', action, details,
// nativeId?, permissionContext}. The context carries documented SDK fields
// only, never the AbortSignal. Permission updates are explicit in the reply;
// they are never inferred from the SDK's suggestions.

const { canonicalScopeRoot, scopeOverlaps } = require('../../shared/execution-scope.cjs');
const { isObject, isPlainObject } = require('../../shared/validate.cjs');
const { NATIVE_SHELL_TOOLS } = require('./tools.cjs');
const { SESSION_RULE_LIMIT, describeSessionRule, sessionRuleFor, sessionRuleMatches } = require('./session-rules.cjs');
const { isReadOnlyInspectionCommand } = require('./plan-shell-policy.cjs');
const { protectedTargetReason, validPermissionUpdates } = require('./tool-policy.cjs');
const { allowUnchanged, deny } = require('./decisions.cjs');
const { nativeIdFor } = require('./interactions.cjs');

const CONTEXT_FIELDS = ['requestId', 'toolUseID', 'agentID', 'suggestions', 'blockedPath', 'decisionReason',
  'title', 'displayName', 'description', 'defaultToNo', 'suppressAlwaysAllowRule', 'matchedAskRule'];

/** Documented CanUseTool fields only; the signal is consumed by the broker, not serialized. */
function permissionContextFor(toolName, toolInput, context, planMode) {
  const permissionContext = {};
  for (const key of CONTEXT_FIELDS) {
    if (context[key] !== undefined) permissionContext[key] = context[key];
  }
  if (planMode && NATIVE_SHELL_TOOLS.has(toolName)) {
    const recognized = isReadOnlyInspectionCommand(toolInput?.command);
    permissionContext.title = context.title ? context.title + ' (read-only Plan review)' : 'Review Plan inspection';
    permissionContext.description = (recognized ? 'Common inspection command. ' : 'Unclassified command; its effects have not been verified. ')
      + 'Confirm this exact command is read-only before allowing it for this call. Review scripts, substitutions, configured helpers and targets; deny any edits, runtime changes or credential access.'
      + (context.description ? '\nSDK context: ' + context.description : '');
    permissionContext.defaultToNo = true;
    permissionContext.suppressAlwaysAllowRule = true;
  }
  return permissionContext;
}

class NativePermissionRequester {
  #plan;
  #worktree;
  #sessionRules;
  #cancellation;
  #broker;
  #nativePolicy;

  constructor({ plan, worktree, sessionRules, cancellation, broker, nativePolicy }) {
    this.#plan = plan;
    this.#worktree = worktree;
    this.#sessionRules = sessionRules;
    this.#cancellation = cancellation;
    this.#broker = broker;
    this.#nativePolicy = nativePolicy;
  }

  async request(toolName, toolInput, context) {
    const { planMode } = this.#plan;
    const permissionContext = permissionContextFor(toolName, toolInput, context, planMode);
    // A standing session grant answers without a prompt. Never in Plan, never
    // when the SDK itself flagged the request (blocked path, explicit ask rule).
    const grantable = !planMode && !context.blockedPath && !context.suppressAlwaysAllowRule
      && toolInput?.dangerouslyDisableSandbox !== true;
    const cwd = context.cwd || this.#worktree;
    if (grantable && this.#sessionRules.some(rule => sessionRuleMatches(rule, toolName, toolInput, cwd))) {
      return allowUnchanged(toolInput);
    }
    const offeredRule = grantable ? sessionRuleFor(toolName, toolInput, cwd) : null;
    const details = isObject(toolInput) ? { ...toolInput } : {};
    if (offeredRule) {
      details.canAllowSession = true;
      details.sessionRule = describeSessionRule(offeredRule);
    }
    const payload = { kind: 'approval', provider: 'claude', action: toolName, details, permissionContext };
    const nativeId = nativeIdFor(context);
    if (nativeId) payload.nativeId = nativeId;
    const interaction = await this.#broker.ask(payload, context.signal);
    return this.#decide(interaction, { toolName, toolInput, context, offeredRule });
  }

  async #decide(interaction, { toolName, toolInput, context, offeredRule }) {
    if (this.#isCancelled(interaction, context)) {
      return deny('The native permission request was cancelled.');
    }
    if (interaction.error) {
      this.#broker.recordFailure(interaction.error);
      return deny(interaction.error.message);
    }
    const answer = interaction.value;
    if (answer?.decision === 'deny') return deny('The user denied the native tool request.');
    if (answer?.decision === 'allow_session' && offeredRule) {
      return this.#allowForSession(toolName, toolInput, context, offeredRule);
    }
    if (!this.#isValidAllow(answer)) {
      const failure = { code: 'approval_unanswered', message: 'No valid native permission answer was supplied.' };
      this.#broker.recordFailure(failure);
      return deny(failure.message);
    }
    const updatedInput = answer.updatedInput === undefined ? (isObject(toolInput) ? toolInput : {}) : answer.updatedInput;
    const denial = await this.#nativePolicy.denial(toolName, updatedInput, context);
    if (denial) return deny(denial);
    const updateDenial = this.#permissionUpdateDenial(answer.updatedPermissions || [], toolName);
    if (updateDenial) return deny(updateDenial);
    return { behavior: 'allow', updatedInput,
      ...(answer.updatedPermissions === undefined ? {} : { updatedPermissions: answer.updatedPermissions }) };
  }

  #isCancelled(interaction, context) {
    return this.#cancellation.cancelled || context.signal?.aborted || interaction.cancel
      || interaction.value?.decision === 'cancel';
  }

  #isValidAllow(answer) {
    return answer?.decision === 'allow'
      && (answer.updatedInput === undefined || isPlainObject(answer.updatedInput))
      && (answer.updatedPermissions === undefined || validPermissionUpdates(answer.updatedPermissions, this.#plan.planMode));
  }

  /** Same denial checks as a one-off allow, then remember the rule for the session. */
  async #allowForSession(toolName, toolInput, context, offeredRule) {
    const denial = await this.#nativePolicy.denial(toolName, isObject(toolInput) ? toolInput : {}, context);
    if (denial) return deny(denial);
    const rules = this.#sessionRules;
    if (rules.length < SESSION_RULE_LIMIT
      && !rules.some(rule => rule.kind === offeredRule.kind && rule.tool === offeredRule.tool && rule.value === offeredRule.value)) {
      rules.push(offeredRule);
    }
    return allowUnchanged(toolInput);
  }

  /** Trusted projects may only widen session directories outside protected roots. */
  #permissionUpdateDenial(updates, toolName) {
    const { executionPolicy } = this.#plan;
    const worktree = this.#worktree;
    for (const update of updates) {
      if (executionPolicy.trustedProject && (update.destination !== 'session'
        || (update.type !== 'addDirectories' && update.type !== 'removeDirectories'))) {
        return 'Trusted project approvals cannot install persistent rules or change permission mode.';
      }
      if (update.type !== 'addDirectories') continue;
      if (executionPolicy.trustedProject && update.directories.some(directory => !canonicalScopeRoot(directory)
        || executionPolicy.protectedRoots.some(root => scopeOverlaps(root, directory)))) {
        return 'A permission update overlaps a protected directory.';
      }
      if (update.directories.some(directory => protectedTargetReason(toolName, { path: directory }, {},
        executionPolicy, worktree || process.cwd()))) {
        return 'A permission update targets a protected directory.';
      }
    }
    return null;
  }
}

module.exports = { NativePermissionRequester };
