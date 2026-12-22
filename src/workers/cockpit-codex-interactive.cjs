'use strict';
// Cockpit Codex interactive adapter: one live `codex app-server` session for the
// Wayfarer console.
//
// `runCodexInteractive({executable, prompt, model, effort, mode, worktree,
// signal, onText, onInteraction, nativeSessionId, onSession, threadTitle, spawnFn})` speaks
// the app-server JSON-RPC newline protocol over the child's stdio:
// `initialize` -> `initialized` -> `thread/start` (or `thread/resume`) ->
// `turn/start`, then it consumes notifications until `turn/completed`. Nothing is
// scraped from a terminal; every value comes from a named protocol method.
//
// The implementation lives in `./codex/`; the knowledge behind each part sits next to the code:
//   * thread-requests.cjs   payload shapes, durable native sessions, native title, collaborationMode
//   * execution-policy.cjs  the trusted native top-level opt-in
//   * instructions.cjs      the enforced read-only posture and the guard texts
//   * interaction.cjs       how `onInteraction` answers approvals and questions
//   * steering.cjs          the opt-in `turn/steer` seam
//   * session-options.cjs   the trusted `gitEnv` seam
//   * config-args.cjs       the planning-tools MCP seam (the token stays in the environment only)
//   * lifecycle.cjs         deadline, cancellation, settlement and teardown
const { buildArgs, buildSpawnEnv, planningEnabledTools, planningMcpOverride, validPlanningTools,
  PLANNING_MCP_ENABLED_TOOLS, PLANNING_MCP_BUILD_ENABLED_TOOLS, PLANNING_MCP_TOOL_TIMEOUT_SEC,
  PLANNING_MCP_STARTUP_TIMEOUT_SEC } = require('./codex/config-args.cjs');
const {
  GUARD_INSTRUCTIONS, PLANNING_GUARD_INSTRUCTIONS, GUARD_BUILD_POSTURE, PLANNING_BUILD_GUARD_INSTRUCTIONS,
} = require('./codex/instructions.cjs');
const { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, STEER_TEXT_CAP, STEER_ID_CAP } = require('./codex/limits.cjs');
const { CLIENT_INFO, NATIVE_SESSION_MISSING_CODE } = require('./codex/protocol.cjs');
const { runCodexInteractive } = require('./codex/run.cjs');
const {
  TRAJECTORY_HEARTBEAT_MS, TRAJECTORY_SUMMARY_LIMIT, TRAJECTORY_DETAIL_LIMIT, TRAJECTORY_PARENT_LIMIT,
} = require('./codex/trajectory-format.cjs');
const { planningModeOf, SEAM_PATH } = require('../shared/planning-tools.cjs');

module.exports = {
  runCodexInteractive,
  buildArgs,
  GUARD_INSTRUCTIONS,
  PLANNING_GUARD_INSTRUCTIONS,
  GUARD_BUILD_POSTURE,
  PLANNING_BUILD_GUARD_INSTRUCTIONS,
  PLANNING_MCP_ENABLED_TOOLS,
  PLANNING_MCP_BUILD_ENABLED_TOOLS,
  planningModeOf,
  planningEnabledTools,
  PLANNING_MCP_TOOL_TIMEOUT_SEC,
  PLANNING_MCP_STARTUP_TIMEOUT_SEC,
  PLANNING_URL_PATH: SEAM_PATH,
  validPlanningTools,
  planningMcpOverride,
  buildSpawnEnv,
  CLIENT_INFO,
  NATIVE_SESSION_MISSING_CODE,
  DEFAULT_TIMEOUT_MS,
  STEER_TEXT_CAP,
  STEER_ID_CAP,
  MAX_TIMEOUT_MS,
  TRAJECTORY_HEARTBEAT_MS,
  TRAJECTORY_SUMMARY_LIMIT,
  TRAJECTORY_DETAIL_LIMIT,
  TRAJECTORY_PARENT_LIMIT,
};
