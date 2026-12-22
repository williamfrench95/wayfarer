'use strict';
// Builds the options object handed to the SDK `query()`. The legacy profile is
// the restricted read-only toolset with isolated settings/MCP/agents. A native
// profile (backend-supplied executionPolicy) opts in to the Claude Code preset
// and user/project/local settings; a trusted project then drops the stored
// settings (their grants are additive) and adds the SDK sandbox.
//
// Native additionalDirectories belong to user settings: roots here describe
// task scope, not blanket SDK grants. canUseTool bridges asks; PreToolUse also
// guards explicit protected targets before native auto-approval. Never
// bypassPermissions. These are policy checks, not an OS sandbox.

const path = require('node:path');
const { scopePaths, trustedWriteRoots } = require('../../shared/execution-scope.cjs');
const { MCP_SERVER_FILE, MCP_SERVER_NAME, MODE, SEAM_ENV } = require('../../shared/planning-tools.cjs');
const {
  ADVERTISED_BUILD_TOOLS, ADVERTISED_PLAN_TOOLS, BLOCKED_TOOLS, NATIVE_PLAN_BLOCKED_TOOLS, PLANNING_MCP_TOOL_TIMEOUT_MS,
  PLAN_CONTROL_TOOL, READ_ONLY_TOOLS,
} = require('./tools.cjs');
const {
  PLANNING_BUILD_SYSTEM_INSTRUCTION, PLANNING_REVIEW_SYSTEM_INSTRUCTION, PLANNING_SYSTEM_INSTRUCTION,
  nativeSystemInstruction,
} = require('./instructions.cjs');
const { trustedCacheEnvironment } = require('./execution-policy.cjs');

/** Exactly one owned stdio MCP server, and only when the seam is approved. */
function planningMcpServers(plan) {
  if (!plan.planningSeam) return {};
  const { planning, planningBuildSeam, planningReviewSeam } = plan;
  return {
    [MCP_SERVER_NAME]: {
      command: process.execPath,
      // The server file sits beside the adapter facade, one level above this module.
      args: [path.join(__dirname, '..', MCP_SERVER_FILE)],
      // The Build server must outlast the parent's 30-minute approval wait; the Plan server stays
      // on the short bound shared with the Codex adapter.
      timeout: PLANNING_MCP_TOOL_TIMEOUT_MS,
      // The token lives only in this owned server's env.
      env: {
        WAYFARER_PLAN_URL: planning.url,
        WAYFARER_PLAN_TOKEN: planning.token,
        // The mode is carried out of band. A Build or review seam carries it explicitly; a plain
        // Plan seam keeps exactly the two variables it had before.
        ...(planningBuildSeam ? { [SEAM_ENV.mode]: MODE.build }
          : planningReviewSeam ? { [SEAM_ENV.mode]: MODE.review } : {}),
      },
    },
  };
}

function legacyOptions({ plan, canUseTool, abortController }) {
  const { planMode, planningSeam, planningToolNames } = plan;
  const advertisedTools = [...(planMode ? ADVERTISED_PLAN_TOOLS : ADVERTISED_BUILD_TOOLS)];
  if (planningSeam) advertisedTools.push(...planningToolNames);
  // The `mcp__*` wildcard would deny the seam's own tools, so it is removed
  // only when that seam is approved; every other MCP entry (and every other
  // family) stays denied.
  const disallowedTools = BLOCKED_TOOLS.filter(name => !(planningSeam && name === 'mcp__*'));
  if (!planMode) disallowedTools.push(PLAN_CONTROL_TOOL);
  return {
    permissionMode: plan.permissionMode,
    // Restricts the advertised toolset; allowedTools below only auto-approves.
    tools: advertisedTools,
    // Auto-approval only: Read/Glob/Grep. Question and plan-exit requests must
    // reach canUseTool, so they stay out of this list. The planning tools
    // also stay out so the canUseTool fallback gate checks them by exact name.
    allowedTools: [...READ_ONLY_TOOLS],
    disallowedTools,
    canUseTool,
    includePartialMessages: true,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: planningMcpServers(plan),
    hooks: {},
    agents: {},
    // Durable local sessions: keep the SDK default write-through so a later
    // run can `resume` this session id. Deliberately NOT `--no-session-
    // persistence`; the cockpit backend persists the returned handle.
    persistSession: true,
    extraArgs: {
      'disable-slash-commands': null,
    },
    abortController,
  };
}

/**
 * SDK sandbox for a trusted project. allowWrite is additive to native
 * settings, so the grants are only the authorised write roots; read context
 * never becomes a writable directory. Plan denies writes on every root it
 * reads from.
 */
function trustedSandbox(plan, worktree, grants) {
  const { planMode, executionPolicy } = plan;
  const planDenyRoots = [...new Set([worktree, ...executionPolicy.readRoots, ...trustedWriteRoots(executionPolicy)]
    .map(root => scopePaths(root).parse(root).root))];
  return { enabled: true, failIfUnavailable: true,
    autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false,
    filesystem: { allowWrite: grants, denyWrite: planMode ? planDenyRoots : [...executionPolicy.protectedRoots],
      disabled: false },
    network: { allowedDomains: executionPolicy.networkAccess ? ['*'] : [],
      deniedDomains: executionPolicy.networkAccess ? [] : ['*'],
      strictAllowlist: !executionPolicy.networkAccess, allowAllUnixSockets: false, allowLocalBinding: false },
  };
}

/**
 * Switch the options to the native Claude Code profile. No shell/editor/Agent,
 * question, plan exit or MCP auto-approval is added here; native SDK builds
 * need an explicit Grep/Glob opt-in.
 */
function applyNativeProfile(options, { plan, worktree, nativePolicy }) {
  const { planMode, executionPolicy } = plan;
  options.tools = { type: 'preset', preset: 'claude_code' };
  options.allowedTools = ['Grep', 'Glob'];
  options.disallowedTools = planMode ? [...NATIVE_PLAN_BLOCKED_TOOLS] : [PLAN_CONTROL_TOOL];
  options.settingSources = ['user', 'project', 'local'];
  options.skills = 'all';
  if (executionPolicy.trustedProject) {
    const grants = planMode ? [] : trustedWriteRoots(executionPolicy);
    // Filesystem grants are additive across native settings, so those sources
    // are excluded for trusted scope; native authentication still belongs to
    // the SDK. The parent-owned MCP seam is supplied explicitly.
    options.settingSources = [];
    options.additionalDirectories = grants;
    options.sandbox = trustedSandbox(plan, worktree, grants);
  }
  options.strictMcpConfig = executionPolicy.trustedProject === true;
  delete options.agents;
  delete options.extraArgs;
  options.hooks = { PreToolUse: [{ hooks: [hook => nativePolicy.preToolUse(hook)] }] };
}

/** The full option set before environment and system prompt are applied. */
function buildQueryOptions({ params, plan, worktree, canUseTool, nativePolicy, abortController }) {
  const options = legacyOptions({ plan, canUseTool, abortController });
  if (plan.nativeProfile) applyNativeProfile(options, { plan, worktree, nativePolicy });
  if (params.requestedModel) options.model = params.requestedModel;
  if (params.effort) options.effort = params.effort;
  if (params.executable) options.pathToClaudeCodeExecutable = params.executable;
  if (worktree) options.cwd = worktree;
  if (params.resumeSessionId) options.resume = params.resumeSessionId;
  if (params.gitEnv) options.env = params.gitEnv;
  return options;
}

/** Throws when the trusted cache root does not resolve to its authorised location. */
function applyTrustedCacheEnvironment(options, { plan, gitEnv }) {
  if (!plan.executionPolicy?.trustedProject || plan.planMode) return;
  const cacheEnv = trustedCacheEnvironment(plan.executionPolicy, gitEnv);
  if (cacheEnv) options.env = cacheEnv;
}

/**
 * Appended to the Claude Code preset, so the default system prompt is not
 * replaced. With no approved seam and no native profile the field is omitted
 * entirely, leaving the previous behavior unchanged.
 */
function applySystemPrompt(options, plan) {
  if (!plan.planningSeam && !plan.nativeProfile) return;
  const { planMode, planningSeam, planningBuildSeam, planningReviewSeam, executionPolicy } = plan;
  options.systemPrompt = {
    type: 'preset',
    preset: 'claude_code',
    append: plan.nativeProfile ? nativeSystemInstruction(executionPolicy, planMode, planningSeam)
      : planningBuildSeam ? PLANNING_BUILD_SYSTEM_INSTRUCTION
        : planningReviewSeam ? PLANNING_REVIEW_SYSTEM_INSTRUCTION : PLANNING_SYSTEM_INSTRUCTION,
  };
}

module.exports = { applySystemPrompt, applyTrustedCacheEnvironment, buildQueryOptions };
