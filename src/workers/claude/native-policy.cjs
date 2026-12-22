'use strict';
// Fail-closed denial checks for a native-profile run. `denial()` is the single
// place that decides whether a tool call may even be asked about: it runs
// before any permission prompt, before a session grant and again on the final
// (possibly user-edited) input, and it is also what the PreToolUse hook
// consults before native auto-approval can apply. A returned string is the
// denial reason; null means "no policy objection".

const { isObject } = require('../../shared/validate.cjs');
const { scopeOverlaps, scopePaths } = require('../../shared/execution-scope.cjs');
const { MCP_PREFIX } = require('../../shared/planning-tools.cjs');
const {
  NATIVE_INSPECTION_TOOLS, NATIVE_PLAN_BLOCKED_TOOLS, NATIVE_SHELL_TOOLS, PLANNING_MCP_AGY_TOOL, PLANNING_MCP_FLASH_TOOL,
  PLANNING_MCP_SERVICE_TOOL, PLANNING_MCP_WORKER_TOOL, PLANNING_MCP_WORKSPACE_TOOL, PLAN_CONTROL_TOOL, QUESTION_TOOL,
} = require('./tools.cjs');
const { resolvedNativeTarget, scopedNativeEdit } = require('./execution-policy.cjs');
const { planShellDenial } = require('./plan-shell-policy.cjs');
const { ownedToolInputError, protectedTargetReason } = require('./tool-policy.cjs');
const EDIT_TOOLS = Object.freeze(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MCP_STATUS_TIMEOUT_MS = 1000;
const CANCELLED = 'Claude interactive run was cancelled.';

class NativeToolPolicy {
  #plan;
  #worktree;
  #cancellation;
  #queryHandle = null;

  constructor({ plan, worktree, cancellation }) {
    this.#plan = plan;
    this.#worktree = worktree;
    this.#cancellation = cancellation;
  }

  /** Gives the policy the live query so Plan can read SDK-discovered MCP metadata. */
  attachQuery(queryHandle) {
    this.#queryHandle = queryHandle;
  }

  async denial(toolName, toolInput, context = {}) {
    const { planMode, executionPolicy } = this.#plan;
    const owned = typeof toolName === 'string' && toolName.startsWith(MCP_PREFIX);
    const configuredMcp = typeof toolName === 'string' && toolName.startsWith('mcp__') && !owned;
    const readOnlyMcp = planMode && configuredMcp && await this.#configuredMcpReadOnly(toolName);
    if (this.#cancellation.cancelled || context.signal?.aborted) return CANCELLED;
    const ownedRead = owned && this.#isOwnedRead(toolName, toolInput);
    const planShell = planMode && NATIVE_SHELL_TOOLS.has(toolName);
    if (planShell) {
      const denial = planShellDenial(toolInput);
      if (denial) return denial;
    }
    // A Plan shell request may read protected source only after explicit review;
    // credential/runtime exclusions still apply before asking. No filesystem grant.
    const protectedReason = protectedTargetReason(toolName, toolInput, context, executionPolicy,
      this.#worktree || process.cwd(), readOnlyMcp || ownedRead || planShell);
    if (protectedReason) return protectedReason;
    const trustedDenial = this.#trustedProjectDenial(toolName, toolInput, context);
    if (trustedDenial) return trustedDenial;
    if (owned) return this.#ownedToolDenial(toolName, toolInput);
    if (planMode) {
      const planDenial = this.#planModeDenial(toolName, configuredMcp, readOnlyMcp);
      if (planDenial) return planDenial;
    }
    if (!planMode && toolName === PLAN_CONTROL_TOOL) return 'Claude is already in Build mode.';
    return null;
  }

  /** PreToolUse: deny on policy, force a callback for controls, otherwise leave native behaviour alone. */
  async preToolUse(hook) {
    const denial = await this.denial(hook.tool_name, hook.tool_input, { cwd: hook.cwd });
    if (denial) return preToolUseOutput('deny', { permissionDecisionReason: denial });
    // Controls and owned tools reach our callback even with native allow rules.
    // Ordinary native tools retain their native permission behavior.
    return this.#needsCallback(hook) ? preToolUseOutput('ask') : {};
  }

  #needsCallback(hook) {
    const { planMode, executionPolicy, planningToolNames } = this.#plan;
    const name = hook.tool_name;
    return [QUESTION_TOOL, PLAN_CONTROL_TOOL].includes(name)
      || planningToolNames.includes(name)
      || (executionPolicy.trustedProject && NATIVE_SHELL_TOOLS.has(name))
      || (executionPolicy.trustedProject && EDIT_TOOLS.includes(name)
        && !scopedNativeEdit(name, hook.tool_input, hook.cwd || this.#worktree, executionPolicy))
      || (planMode && (NATIVE_SHELL_TOOLS.has(name) || name.startsWith('mcp__')));
  }

  /** Owned read-only helpers may touch protected source without a filesystem grant. */
  #isOwnedRead(toolName, toolInput) {
    const { planningSeam, planningToolNames } = this.#plan;
    return planningSeam && planningToolNames.includes(toolName)
      && ([PLANNING_MCP_FLASH_TOOL, PLANNING_MCP_AGY_TOOL, PLANNING_MCP_SERVICE_TOOL, PLANNING_MCP_WORKSPACE_TOOL].includes(toolName)
        || (toolName === PLANNING_MCP_WORKER_TOOL && ['research', 'inspect'].includes(toolInput?.kind)));
  }

  /** Edit-target scope, network and sandbox-bypass checks of a trusted project. */
  #trustedProjectDenial(toolName, toolInput, context) {
    const { executionPolicy } = this.#plan;
    if (!executionPolicy.trustedProject) return null;
    if (EDIT_TOOLS.includes(toolName)) {
      const editDenial = this.#editTargetDenial(toolName, toolInput, context);
      if (editDenial) return editDenial;
    }
    if (!executionPolicy.networkAccess && ['WebFetch', 'WebSearch'].includes(toolName)) return 'Network access is disabled by the project policy.';
    if (toolInput?.dangerouslyDisableSandbox === true) return 'The trusted project requires native sandbox enforcement.';
    return null;
  }

  #editTargetDenial(toolName, toolInput, context) {
    const { executionPolicy } = this.#plan;
    const worktree = this.#worktree;
    const target = toolName === 'NotebookEdit' ? toolInput?.notebook_path : toolInput?.file_path;
    if (typeof target !== 'string' || !target || /[\x00-\x1f\x7f]/.test(target)) return 'A literal edit target is required.';
    const actual = resolvedNativeTarget(scopePaths(worktree).resolve(context.cwd || worktree, target));
    if (actual === null) return 'Cannot resolve the edit target for scope verification.';
    const denial = protectedTargetReason(toolName, { file_path: actual }, {}, executionPolicy, worktree);
    if (denial || executionPolicy.protectedRoots.some(root => scopeOverlaps(root, actual))) {
      return denial || 'The resolved target overlaps a protected root.';
    }
    return null;
  }

  #ownedToolDenial(toolName, toolInput) {
    const { planningSeam, planningToolNames, planningBuildSeam } = this.#plan;
    if (!planningSeam || !planningToolNames.includes(toolName)) {
      return 'This owned tool is not available in the current backend seam.';
    }
    return ownedToolInputError(toolName, toolInput, planningBuildSeam);
  }

  #planModeDenial(toolName, configuredMcp, readOnlyMcp) {
    if (NATIVE_PLAN_BLOCKED_TOOLS.includes(toolName)) return 'Plan forbids edits and native Agent/Task delegation; agent frontmatter may override Plan. Use an owned research/inspect worker.';
    // Known shell mutations were denied earlier. All remaining commands reach a
    // per-call read-only review, including syntax we cannot classify.
    if (NATIVE_SHELL_TOOLS.has(toolName)) return null;
    if (configuredMcp) {
      return readOnlyMcp ? null : 'Plan requires connected SDK MCP read-only metadata; unknown or mutating tools are not approved.';
    }
    return NATIVE_INSPECTION_TOOLS.has(toolName) ? null : 'This tool has no verified read-only Plan path.';
  }

  /** Trust SDK-discovered metadata only, never model arguments or a read-ish name. */
  async #configuredMcpReadOnly(toolName) {
    const handle = this.#queryHandle;
    if (typeof handle?.mcpServerStatus !== 'function') return false;
    let timer;
    try {
      const servers = await Promise.race([
        Promise.resolve().then(() => handle.mcpServerStatus()).catch(() => null),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), MCP_STATUS_TIMEOUT_MS); }),
      ]);
      return Array.isArray(servers) && servers.some(server => isObject(server) && server.status === 'connected'
        && Array.isArray(server.tools) && server.tools.some(tool => isReadOnlyMcpTool(server, tool, toolName)));
    } finally { clearTimeout(timer); }
  }
}

function isReadOnlyMcpTool(server, tool, toolName) {
  return isObject(tool)
    && (toolName === `mcp__${server.name}__${tool.name}`
      || (tool.name === toolName && toolName.startsWith(`mcp__${server.name}__`)))
    && tool.annotations?.readOnly === true && tool.annotations?.destructive !== true;
}

function preToolUseOutput(permissionDecision, extra = {}) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, ...extra } };
}

module.exports = { NativeToolPolicy };
