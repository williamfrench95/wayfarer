'use strict';

// The parent-owned planning tools: what they are called, which modes may call them, what they
// spend, how long they may run, and how the loopback seam that carries them is validated.
//
// Five modules consume this: the backend (cockpit-chat), the stdio MCP shim (cockpit-plan-mcp) and
// the Claude, Codex and reviewer runners. Each still enforces the policy on its own. What they share
// is the definition, so a tool cannot be advertised by one layer and unknown to the next.
const { isObject } = require('./validate.cjs');

const MODE = Object.freeze({ plan: 'plan', build: 'build', review: 'review' });

/** @typedef {'plan'|'build'|'review'} PlanningMode */
/**
 * @typedef {object} PlanningTool
 * @property {readonly PlanningMode[]} modes  the capabilities that may call it
 * @property {'worker'|'service'} budget      the allowance one call is charged to
 * @property {number|null} callMs             the backend's deadline; null means the turn's own
 * @property {number} transportMs             how long the shim waits for the backend's answer
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const EVERY_MODE = Object.freeze([MODE.plan, MODE.build, MODE.review]);
const TOP_LEVEL = Object.freeze([MODE.plan, MODE.build]);
const BUILD_ONLY = Object.freeze([MODE.build]);

const WORKER_CALL_MS = 180 * SECOND;
const ARTIFACT_CALL_MS = 60 * SECOND;
const DEFAULT_TRANSPORT_MS = 200 * SECOND;
// A write can wait on the user's approval for as long as the parent turn lives.
const APPROVAL_TRANSPORT_MS = 30 * MINUTE;
// A delegated run may use its full 30 minutes; the extra minute lets the runner report first.
const LONG_RUN_MS = 31 * MINUTE;

const tool = (modes, budget, callMs, transportMs = DEFAULT_TRANSPORT_MS) =>
  Object.freeze({ modes, budget, callMs, transportMs });

/** @type {Readonly<Record<string, PlanningTool>>} */
const PLANNING_TOOLS = Object.freeze({
  chat_list: tool(TOP_LEVEL, 'service', WORKER_CALL_MS),
  chat_read: tool(TOP_LEVEL, 'service', WORKER_CALL_MS),
  chat_send: tool(TOP_LEVEL, 'service', WORKER_CALL_MS),
  worker_dispatch: tool(TOP_LEVEL, 'worker', null, LONG_RUN_MS),
  workspace_inspect: tool(TOP_LEVEL, 'service', WORKER_CALL_MS),
  flash_inspect: tool(EVERY_MODE, 'worker', WORKER_CALL_MS),
  agy_research: tool(EVERY_MODE, 'worker', WORKER_CALL_MS),
  service_read: tool(TOP_LEVEL, 'service', WORKER_CALL_MS),
  open_artifact: tool(TOP_LEVEL, 'service', ARTIFACT_CALL_MS),
  claude_review: tool(TOP_LEVEL, 'worker', null, LONG_RUN_MS),
  dsh_implement: tool(BUILD_ONLY, 'worker', LONG_RUN_MS, LONG_RUN_MS),
  service_write: tool(BUILD_ONLY, 'service', null, APPROVAL_TRANSPORT_MS),
});

const RELAY_TOOLS = Object.freeze(['chat_list', 'chat_read', 'chat_send']);
const CANONICAL_ORDER = Object.freeze(Object.keys(PLANNING_TOOLS));
// Tool order is part of each provider's prompt, so an adapter keeps the order it has always
// advertised. `toolNamesFor` rejects an order that is not a permutation of the table.
const CLAUDE_ORDER = Object.freeze([...RELAY_TOOLS, 'flash_inspect', 'agy_research', 'service_read', 'open_artifact',
  'claude_review', 'dsh_implement', 'service_write', 'worker_dispatch', 'workspace_inspect']);
const CODEX_ORDER = Object.freeze([...RELAY_TOOLS, 'flash_inspect', 'agy_research', 'service_read', 'open_artifact',
  'claude_review', 'worker_dispatch', 'workspace_inspect', 'dsh_implement', 'service_write']);

/** The tools a capability of this mode may call, in the caller's advertised order. */
function toolNamesFor(mode, order = CANONICAL_ORDER) {
  if (order.length !== CANONICAL_ORDER.length || !CANONICAL_ORDER.every(name => order.includes(name))) {
    throw new Error('A planning tool order must name every planning tool exactly once.');
  }
  return Object.freeze(order.filter(name => PLANNING_TOOLS[name].modes.includes(mode)));
}

/** Anything that is not exactly Build or Review is Plan, the read-only top-level mode. */
function planningModeOf(value) {
  return value === MODE.build || value === MODE.review ? value : MODE.plan;
}

const MCP_SERVER_NAME = 'wayfarer_plan';
const MCP_SERVER_FILE = 'cockpit-plan-mcp.cjs';
const MCP_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
/** The name a tool has inside an agent that reaches it over MCP. */
const mcpToolName = name => MCP_PREFIX + name;

// The seam reaches the shim through its environment and nowhere else.
const SEAM_ENV = Object.freeze({ url: 'WAYFARER_PLAN_URL', token: 'WAYFARER_PLAN_TOKEN', mode: 'WAYFARER_PLAN_MODE' });
const MCP_TOOL_TIMEOUT_ENV = 'MCP_TOOL_TIMEOUT';

const SEAM_HOST = '127.0.0.1';
const SEAM_PATH = '/dashboard/api/chat/planning-tool';
const SEAM_URL_LIMIT = 512;
const SEAM_TOKEN_LIMIT = 4096;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/**
 * Parse a seam URL, or return null unless it is plain http to the loopback host on an explicit port
 * at the one planning path, with no credentials, query or fragment.
 * @returns {URL|null}
 */
function parseSeamUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > SEAM_URL_LIMIT || CONTROL_CHARACTER.test(text) || !URL.canParse(text)) return null;
  const url = new URL(text);
  const exact = url.protocol === 'http:' && url.hostname === SEAM_HOST && url.pathname === SEAM_PATH
    && Number(url.port) > 0;
  return exact && !url.username && !url.password && !url.search && !url.hash ? url : null;
}

/** True for a bounded, printable, space-free token: safe in a header and in an environment variable. */
function isSeamToken(value) {
  return typeof value === 'string' && value.length <= SEAM_TOKEN_LIMIT && /^[\x21-\x7e]+$/.test(value);
}

/**
 * Normalize an optional `{url, token, mode}` seam, or null when it is absent or out of policy, in
 * which case an adapter runs without planning tools rather than failing the turn.
 * @returns {Readonly<{url: string, token: string, mode: PlanningMode}>|null}
 */
function normalizeSeam(value) {
  if (!isObject(value) || !isSeamToken(value.token)) return null;
  const url = parseSeamUrl(value.url);
  return url && Object.freeze({ url: url.href, token: value.token, mode: planningModeOf(value.mode) });
}

module.exports = {
  CANONICAL_ORDER, CLAUDE_ORDER, CODEX_ORDER, MCP_PREFIX, MCP_SERVER_FILE, MCP_SERVER_NAME, MCP_TOOL_TIMEOUT_ENV,
  MODE, PLANNING_TOOLS, RELAY_TOOLS, SEAM_ENV, SEAM_HOST, SEAM_PATH, SEAM_TOKEN_LIMIT, SEAM_URL_LIMIT,
  isSeamToken, mcpToolName, normalizeSeam, parseSeamUrl, planningModeOf, toolNamesFor,
};
