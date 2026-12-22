'use strict';
// Cockpit Claude interactive adapter.
//
// Uses the official Claude Agent SDK with an injectable queryFn for hermetic
// tests. Legacy callers retain the restricted read-only toolset. Only the
// trusted backend may supply executionPolicy: { profile: 'native', readRoots,
// writeRoots, protectedRoots? }; never construct it from model tool arguments
// or user chat. The implementation lives in ./claude/:
//
//   run.cjs               one turn (validation, stream loop, settle)
//   run-plan/-options/-boundary/-outcome   request planning, SDK options,
//                         enforcement boundary, result mapping
//   permission-gate.cjs, native-permission.cjs, native-policy.cjs   the
//                         canUseTool decisions and fail-closed policy
//   steering-channel.cjs  active-run steering (`onControl`)
//   trajectory.cjs        opt-in live telemetry (`onTrajectory`)
//   session.cjs           durable native sessions (`nativeSessionId`, `onSession`)
//   rate-limits.cjs       plan rate-limit probe
//
// Contract in brief:
//   * Native onInteraction approvals are {kind:'approval', provider:'claude',
//     action, details, nativeId?, permissionContext}; reply {decision:'allow'|
//     'deny'|'cancel', updatedInput?, updatedPermissions?}. The SDK signal
//     cancels pending waits. The SDK loads credentials/settings; this adapter
//     never reads or logs their contents.
//   * Native sessions persist and can be resumed; trajectory events are bounded,
//     content-free and can never fail a run; steering enqueues into the same
//     native stream and never reports `accepted` (see steering-channel.cjs).
//   * `gitEnv` is passed through verbatim as the SDK `env` option (trusted Build
//     cache variables are scoped to cacheRoots); no git discovery, no credential
//     substitution.
//   * The adapter never installs packages and never starts a CLI as a fallback.
//     A missing SDK yields a clear dependency_missing result.
//   * `planningTools: { url, token }` from the trusted backend starts exactly one
//     owned stdio MCP server (cockpit-plan-mcp.cjs). The token is written only
//     into that server's env, never into a prompt, result or trajectory event.
//   * No idle timeout: a question may stay open until the caller aborts; the
//     caller owns the runtime deadline.

const { MCP_SERVER_FILE, MCP_SERVER_NAME, SEAM_HOST, SEAM_PATH, SEAM_TOKEN_LIMIT, SEAM_URL_LIMIT } = require('../shared/planning-tools.cjs');
const { runClaudeInteractive } = require('./claude/run.cjs');
const {
  readClaudeRateLimits, USAGE_CONTROL_METHOD, USAGE_PROBE_TIMEOUT_MS, USAGE_PROBE_TIMEOUT_CEILING_MS,
} = require('./claude/rate-limits.cjs');
const { SDK_PACKAGE, preflightClaudeTrustedSandbox } = require('./claude/sdk.cjs');
const { STEER_ID_LIMIT, STEER_TEXT_LIMIT } = require('./claude/limits.cjs');
const {
  ADVERTISED_BUILD_TOOLS, ADVERTISED_PLAN_TOOLS, ALLOWED_DEFAULT_TOOLS, ALLOWED_PLAN_TOOLS, BLOCKED_TOOLS,
  PLANNING_MCP_ARTIFACT_TOOL, PLANNING_MCP_BUILD_TOOL_NAMES, PLANNING_MCP_REVIEW_TOOL, PLANNING_MCP_REVIEW_TOOL_NAMES,
  PLANNING_MCP_SERVICE_WRITE_TOOL, PLANNING_MCP_TOOL_NAMES, PLANNING_MCP_TOOL_TIMEOUT_MS, READ_ONLY_TOOLS, isPlanningMcpTool,
} = require('./claude/tools.cjs');
const {
  PLANNING_BUILD_SYSTEM_INSTRUCTION, PLANNING_REVIEW_SYSTEM_INSTRUCTION, PLANNING_SYSTEM_INSTRUCTION,
} = require('./claude/instructions.cjs');
const {
  TRAJECTORY_DETAIL_LIMIT, TRAJECTORY_EVENT_LIMIT, TRAJECTORY_HEARTBEAT_MS, TRAJECTORY_PARENT_LIMIT, TRAJECTORY_PHASES,
  TRAJECTORY_SUMMARY_LIMIT,
} = require('./claude/trajectory.cjs');

module.exports = {
  runClaudeInteractive,
  readClaudeRateLimits,
  preflightClaudeTrustedSandbox,
  SDK_PACKAGE,
  USAGE_CONTROL_METHOD,
  USAGE_PROBE_TIMEOUT_MS,
  USAGE_PROBE_TIMEOUT_CEILING_MS,
  STEER_TEXT_LIMIT,
  STEER_ID_LIMIT,
  READ_ONLY_TOOLS,
  ADVERTISED_PLAN_TOOLS,
  ADVERTISED_BUILD_TOOLS,
  BLOCKED_TOOLS,
  PLANNING_MCP_SERVER_NAME: MCP_SERVER_NAME,
  PLANNING_MCP_SERVER_PATH: MCP_SERVER_FILE,
  PLANNING_MCP_TOOL_NAMES,
  PLANNING_MCP_BUILD_TOOL_NAMES,
  PLANNING_MCP_REVIEW_TOOL_NAMES,
  PLANNING_MCP_SERVICE_WRITE_TOOL,
  PLANNING_MCP_ARTIFACT_TOOL,
  PLANNING_MCP_REVIEW_TOOL,
  isPlanningMcpTool,
  PLANNING_URL_HOST: SEAM_HOST,
  PLANNING_URL_PATH: SEAM_PATH,
  PLANNING_URL_LIMIT: SEAM_URL_LIMIT,
  PLANNING_TOKEN_LIMIT: SEAM_TOKEN_LIMIT,
  PLANNING_MCP_TOOL_TIMEOUT_MS,
  PLANNING_SYSTEM_INSTRUCTION,
  PLANNING_BUILD_SYSTEM_INSTRUCTION,
  PLANNING_REVIEW_SYSTEM_INSTRUCTION,
  ALLOWED_PLAN_TOOLS,
  ALLOWED_DEFAULT_TOOLS,
  TRAJECTORY_PHASES,
  TRAJECTORY_EVENT_LIMIT,
  TRAJECTORY_HEARTBEAT_MS,
  TRAJECTORY_SUMMARY_LIMIT,
  TRAJECTORY_DETAIL_LIMIT,
  TRAJECTORY_PARENT_LIMIT,
};
