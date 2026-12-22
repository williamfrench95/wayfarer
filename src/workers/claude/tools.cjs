'use strict';
// Tool name vocabulary for the Claude adapter: the SDK tool lists (advertised,
// blocked, native Plan), the owned planning MCP tool names derived from the
// shared planning-tools registry, and the predicates that classify a name.
// `options.tools` is what restricts the model; `allowedTools` only auto-approves.

const { CLAUDE_ORDER, MODE, PLANNING_TOOLS, mcpToolName, planningModeOf, toolNamesFor } = require('../../shared/planning-tools.cjs');
const QUESTION_TOOL = 'AskUserQuestion';
const PLAN_CONTROL_TOOL = 'ExitPlanMode';

// Read/Glob/Grep are the only tools that may run without a permission callback.
const READ_ONLY_TOOLS = Object.freeze(['Read', 'Glob', 'Grep']);

// The advertised toolset (`options.tools`) is what actually restricts what the
// model can call. ExitPlanMode exists only in plan mode.
const ADVERTISED_PLAN_TOOLS = Object.freeze([...READ_ONLY_TOOLS, QUESTION_TOOL, PLAN_CONTROL_TOOL]);
const ADVERTISED_BUILD_TOOLS = Object.freeze([...READ_ONLY_TOOLS, QUESTION_TOOL]);

// Export aliases kept for the earlier adapter revision's consumers.
const ALLOWED_PLAN_TOOLS = ADVERTISED_PLAN_TOOLS;
const ALLOWED_DEFAULT_TOOLS = ADVERTISED_BUILD_TOOLS;

// `options.disallowedTools` is a deny rule: the tool leaves the model's context
// and stays denied even if an allow rule names it. `mcp__*` is the documented
// "every MCP tool" spec.
const BLOCKED_TOOLS = Object.freeze([
  'Bash', 'BashOutput', 'KillBash', 'KillShell', 'PowerShell', 'REPL',
  'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'FileEdit', 'FileWrite',
  'WebFetch', 'WebSearch',
  'Task', 'Agent', 'Workflow', 'Skill', 'TodoWrite',
  'mcp__*', 'Mcp', 'ListMcpResources', 'ReadMcpResource', 'ReadMcpResourceDir',
  'RefreshMcpTools',
]);

// Optional read-only planning seam. When the trusted backend supplies a bounded
// loopback URL and token, the adapter starts exactly one owned stdio MCP server
// (cockpit-plan-mcp.cjs) and advertises only that server's owned read-only tools.
// Absent or invalid values leave the adapter's previous behavior untouched.
const PLANNING_MCP_FLASH_TOOL = mcpToolName('flash_inspect');
const PLANNING_MCP_AGY_TOOL = mcpToolName('agy_research');

// The strict, exact allowlist the canUseTool gate checks by name. The service reader is a bounded,
// read-only GitHub/Netlify lookup whose arguments the trusted backend validates, so no arbitrary
// web/shell/MCP surface is exposed by adding it here.
const PLANNING_MCP_SERVICE_TOOL = mcpToolName('service_read');

// The safe desktop artifact opener: available to a top-level Plan or Build turn, no approval.
const PLANNING_MCP_ARTIFACT_TOOL = mcpToolName('open_artifact');

// The parent-owned read-only Opus review runner: a real Claude audit of material already in the
// turn, available to a top-level Plan or Build turn only, never a child or a reviewer role.
const PLANNING_MCP_REVIEW_TOOL = mcpToolName('claude_review');

// The one gated mutation helper. It is advertised and permitted only for an approved Build seam,
// and the parent independently re-validates the live capability mode before executing any write.
const PLANNING_MCP_SERVICE_WRITE_TOOL = mcpToolName('service_write');

// The bounded local-worktree implementation helper: advertised and permitted only for an approved
// Build seam, and the parent re-validates the live capability and the verified write-capable DSH
// worker before it ever reserves the writer lease or starts a run.
const PLANNING_MCP_DSH_IMPLEMENT_TOOL = mcpToolName('dsh_implement');

// Parent implements these schemas; neither is exposed in reviewer scope.
const PLANNING_MCP_WORKER_TOOL = mcpToolName('worker_dispatch');
const PLANNING_MCP_WORKSPACE_TOOL = mcpToolName('workspace_inspect');
const advertisedPlanningTools = mode => Object.freeze(toolNamesFor(mode, CLAUDE_ORDER).map(mcpToolName));
const PLANNING_MCP_TOOL_NAMES = advertisedPlanningTools(MODE.plan);
const PLANNING_MCP_BUILD_TOOL_NAMES = advertisedPlanningTools(MODE.build);

// The review scope the parent hands a top-level Claude review-role turn (`spawn Opus`): exactly the
// two read-only helpers, never a service read/write, the artifact opener or a nested review.
const PLANNING_MCP_REVIEW_TOOL_NAMES = advertisedPlanningTools(MODE.review);

const planningToolNames = mode => ({
  [MODE.build]: PLANNING_MCP_BUILD_TOOL_NAMES, [MODE.review]: PLANNING_MCP_REVIEW_TOOL_NAMES,
})[planningModeOf(mode)] || PLANNING_MCP_TOOL_NAMES;

// Per-server MCP tool-call timeout. A Build turn may park `service_write` on the parent's explicit
// approval and any top-level turn may run a `claude_review` for up to the 30-minute parent deadline,
// so the server timeout must outlast both and leave the parent a margin to report first.
const PLANNING_MCP_TOOL_TIMEOUT_MS = PLANNING_TOOLS.claude_review.transportMs;

// Agent frontmatter can override inherited Plan permissions (sdk-tools.d.ts).
// Plan therefore delegates only through the parent-owned read-only workers.
const NATIVE_PLAN_TOOLS = Object.freeze([
  ...ADVERTISED_PLAN_TOOLS, 'WebFetch', 'WebSearch', 'Skill',
  'ListMcpResources', 'ReadMcpResource',
]);

const NATIVE_PLAN_BLOCKED_TOOLS = Object.freeze([
  'KillBash', 'KillShell', 'REPL',
  'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'FileEdit', 'FileWrite',
  'Task', 'Agent', 'Workflow',
]);

const NATIVE_SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const NATIVE_INSPECTION_TOOLS = new Set([...NATIVE_PLAN_TOOLS, 'BashOutput', 'ReadMcpResourceDir']);

/** True when `name` is one of the owned planning tools for the given seam mode. */
function isPlanningMcpTool(name, mode) {
  return typeof name === 'string' && planningToolNames(mode).includes(name);
}

module.exports = {
  QUESTION_TOOL, PLAN_CONTROL_TOOL, READ_ONLY_TOOLS, ADVERTISED_PLAN_TOOLS, ADVERTISED_BUILD_TOOLS,
  ALLOWED_PLAN_TOOLS, ALLOWED_DEFAULT_TOOLS, BLOCKED_TOOLS, PLANNING_MCP_FLASH_TOOL, PLANNING_MCP_AGY_TOOL,
  PLANNING_MCP_SERVICE_TOOL, PLANNING_MCP_ARTIFACT_TOOL, PLANNING_MCP_REVIEW_TOOL,
  PLANNING_MCP_SERVICE_WRITE_TOOL, PLANNING_MCP_DSH_IMPLEMENT_TOOL, PLANNING_MCP_WORKER_TOOL,
  PLANNING_MCP_WORKSPACE_TOOL, PLANNING_MCP_TOOL_NAMES, PLANNING_MCP_BUILD_TOOL_NAMES,
  PLANNING_MCP_REVIEW_TOOL_NAMES, PLANNING_MCP_TOOL_TIMEOUT_MS, NATIVE_PLAN_BLOCKED_TOOLS, NATIVE_SHELL_TOOLS,
  NATIVE_INSPECTION_TOOLS, isPlanningMcpTool,
};
