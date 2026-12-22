'use strict';
// PLANNING TOOLS. `planningTools: {url, token}` is an optional input from the trusted backend.
// When it is a bounded loopback URL whose path is exactly `/dashboard/api/chat/planning-tool` plus
// a bounded token, the adapter adds exactly one owned stdio MCP server to the spawned app-server
// (`mcp_servers.wayfarer_plan`, launched via `process.execPath` and the sibling
// `cockpit-plan-mcp.cjs`), restricts it to `flash_inspect`/`agy_research`/`service_read`, and appends a short
// read-only delegation policy to the `developerInstructions` handed to `thread/start` AND
// `thread/resume` as requested configuration. This is not proof of persisted instruction replacement.
// The token is NEVER placed in argv, the prompt, a result, a trajectory event or any other
// protocol payload: the server config uses `env_vars` and the URL/token are merged only into the
// spawned child's environment, on top of the `gitEnv` semantics. An absent or out-of-policy value
// leaves the adapter's previous behavior exactly as it was (no MCP server, the original
// developerInstructions).
const path = require('node:path');
const {
  CODEX_ORDER, MCP_SERVER_FILE, MCP_SERVER_NAME, MODE, PLANNING_TOOLS, SEAM_ENV, normalizeSeam, planningModeOf,
  toolNamesFor,
} = require('../../shared/planning-tools.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { validExecutionPolicy } = require('./execution-policy.cjs');

// Config isolation for the spawned server. Each entry is a documented CLI
// override (`-c key=value`); the empty tables drop inherited MCP servers and
// hooks, `features.multi_agent=false` blocks the nested-agent guard, and the
// web-search tool stays off because this role is read-only orchestration.
const ISOLATION_OVERRIDES = [
  ['mcp_servers', '{}'],
  ['hooks', '{}'],
  ['features.multi_agent', 'false'],
  ['tools.web_search', 'false'],
];

// Optional read-only planning seam. When the trusted backend supplies a bounded loopback URL and
// token, exactly one owned stdio MCP server is added (`mcp_servers.wayfarer_plan`), restricted to
// the owned read-only planning tools. Absent or invalid means the previous behavior is unchanged.
const PLANNING_MCP_ENABLED_TOOLS = toolNamesFor(MODE.plan, CODEX_ORDER);
const PLANNING_MCP_BUILD_ENABLED_TOOLS = toolNamesFor(MODE.build, CODEX_ORDER);
const planningEnabledTools = mode => (mode === MODE.build
  ? PLANNING_MCP_BUILD_ENABLED_TOOLS : PLANNING_MCP_ENABLED_TOOLS);

// A Build turn may park a `service_write` on an explicit human approval and any top-level turn may
// run a `claude_review` for up to the parent turn's 30-minute deadline, so the owned server's
// per-tool timeout must outlast both waits and leave the parent a margin to report first.
const PLANNING_MCP_TOOL_TIMEOUT_SEC = PLANNING_TOOLS.claude_review.transportMs / 1000;
const PLANNING_MCP_STARTUP_TIMEOUT_SEC = 10;

/**
 * Validate one trusted-backend planning seam. Returns `{url, token, mode}` only when
 * the URL is a bounded loopback http URL at exactly `/dashboard/api/chat/planning-tool`
 * with no credentials/query/fragment, and the token is a bounded opaque string. `mode` is the exact
 * `build` value or the default `plan`; anything else is normalized to `plan`, so an absent seam and
 * the previous plan behavior stay identical.
 * Anything malformed returns null, and the caller keeps its previous behavior.
 */
function validPlanningTools(value) {
  if (!isObject(value)) return null;
  // A review scope belongs to the Claude reviewer entry path only. Codex has no review-scope role,
  // so a seam that claims one is refused outright (treated as absent) instead of being quietly
  // downgraded to the Plan tool set, which would hand Codex tools it was never granted.
  if (value.mode === 'review') return null;
  return normalizeSeam(value);
}

/**
 * The TOML inline-table VALUE for the nested `mcp_servers.wayfarer_plan` key.
 * `buildArgs` supplies the `mcp_servers.wayfarer_plan=` key, so the full
 * `-c key=value` surface is `'mcp_servers.' + MCP_SERVER_NAME + '=' +
 * planningMcpOverride()`. The token is deliberately absent: this value is only
 * ever the command/args/tool allowlist/timers/mode, so argv, process listings
 * and config diagnostics can never carry the secret.
 *
 * MODE. The child shim (cockpit-plan-mcp.cjs) reads `WAYFARER_PLAN_MODE` from its
 * own environment to decide whether it advertises the Build orchestration surface
 * (`dsh_implement`, `service_write`) or the Plan surface. The codex app-server only
 * forwards the variable NAMES it is told about to an MCP child, and it starts that
 * child from the spawning process environment, so the child saw no mode and
 * defaulted to Plan even when the config authorized Build. The mode is a
 * non-secret, config-determined value, so it is pinned here as a literal `env`
 * entry AND named in `env_vars` (the passthrough path) while the spawning env sets
 * the trusted value too. Because the literal table is authoritative, a stale
 * ambient `WAYFARER_PLAN_MODE` in the parent process can never leak a Build surface
 * into a Plan turn or the reverse.
 */
function planningMcpOverride(mode) {
  const command = process.execPath;
  // The MCP shim lives in src/workers, one directory above this module.
  const serverPath = path.join(__dirname, '..', MCP_SERVER_FILE);
  const resolvedMode = planningModeOf(mode);
  return '{ command = ' + tomlLiteral(command)
    + ', args = [' + tomlLiteral(serverPath) + ']'
    + ', env = { ' + SEAM_ENV.mode + ' = ' + tomlLiteral(resolvedMode) + ' }'
    + ', env_vars = [' + Object.values(SEAM_ENV).map(tomlLiteral).join(', ') + ']'
    + ', enabled_tools = [' + planningEnabledTools(mode).map(tomlLiteral).join(', ') + ']'
    // Only owned, capability-gated worker tools omit redundant MCP consent.
    + ', tools = { ' + ['worker_dispatch', 'workspace_inspect', 'flash_inspect', 'agy_research']
      .filter(name => planningEnabledTools(mode).includes(name))
      .map(name => name + ' = { approval_mode = "approve" }').join(', ') + ' }'
    // Plan and Build share the same long per-tool bound now: a review and an approval wait may both
    // outlast the short worker ceiling, and the parent turn's own deadline still bounds every call.
    + ', tool_timeout_sec = ' + PLANNING_MCP_TOOL_TIMEOUT_SEC
    + ', startup_timeout_sec = ' + PLANNING_MCP_STARTUP_TIMEOUT_SEC + ' }';
}

/** One TOML literal string (single-quoted) for a path that may contain `\`. */
function tomlLiteral(value) {
  return "'" + String(value).replace(/'/g, '') + "'";
}

/**
 * The exact argv the adapter starts. Global `-c` overrides must precede the
 * subcommand, and `--stdio` is the documented transport (the default). The base
 * overrides always precede the optional planning override so the nested
 * `mcp_servers.wayfarer_plan` table is merged from a fresh `mcp_servers` table.
 */
function buildArgs(planningTools, executionPolicy) {
  const args = [];
  // Only a validated backend policy reaches this path during a run. Owned MCP
  // config is overlaid without clearing inherited servers, hooks or features.
  if (!validExecutionPolicy(executionPolicy)) {
    for (const [key, value] of ISOLATION_OVERRIDES) args.push('-c', `${key}=${value}`);
  }
  const planning = validPlanningTools(planningTools);
  if (planning) {
    args.push('-c', 'mcp_servers.' + MCP_SERVER_NAME + '=' + planningMcpOverride(planning.mode));
  }
  args.push('app-server', '--stdio');
  return args;
}

/**
 * The exact environment for the spawned app-server. The trusted-backend value
 * (`gitEnv`) is preserved whole; only the owned planning variables are merged on
 * top, and only when the seam validated. The token therefore reaches the owned
 * MCP server's env and nowhere else.
 */
function buildSpawnEnv(baseEnv, planningTools) {
  const env = baseEnv ?? process.env;
  const planning = validPlanningTools(planningTools);
  if (!planning) return env;
  // The mode is carried out of band and is set to the trusted value for BOTH seams: a stale ambient
  // `WAYFARER_PLAN_MODE` (say a leftover Build) must never leak the Build surface into a Plan turn,
  // and a Build seam must never silently fall back to the Plan surface. The literal `env` entry in
  // `planningMcpOverride` pins it for the child as well; this env is the passthrough path.
  return { ...env, [SEAM_ENV.url]: planning.url, [SEAM_ENV.token]: planning.token,
    [SEAM_ENV.mode]: planning.mode };
}

module.exports = {
  ISOLATION_OVERRIDES,
  PLANNING_MCP_ENABLED_TOOLS,
  PLANNING_MCP_BUILD_ENABLED_TOOLS,
  planningEnabledTools,
  PLANNING_MCP_TOOL_TIMEOUT_SEC,
  PLANNING_MCP_STARTUP_TIMEOUT_SEC,
  validPlanningTools,
  planningMcpOverride,
  buildArgs,
  buildSpawnEnv,
};
