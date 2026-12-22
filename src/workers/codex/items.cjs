'use strict';
const { MCP_SERVER_NAME } = require('../../shared/planning-tools.cjs');
const { looksLikeCredentialReference } = require('../../shared/redaction.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { asText, firstLine } = require('./strings.cjs');

// Owned planning MCP items are reported as server.tool, e.g. `wayfarer_plan.service_read`.
const PLANNING_MCP_ITEM_PREFIX = `${MCP_SERVER_NAME}.`;

/**
 * The trajectory a ThreadItem grounds, or null when it is prose or otherwise not a tool lifecycle.
 * Only the item's own protocol fields are read: a command's text, a fileChange's target paths, an
 * MCP server/tool name, a collab tool name and its sender thread. A collab call's `prompt` field is
 * deliberately never read — a spawned subagent's prompt must never become telemetry.
 */
function describeItem(item) {
  const type = isObject(item) ? item.type : '';
  const id = isObject(item) && typeof item.id === 'string' ? item.id : null;
  if (type === 'commandExecution') {
    const command = asText(item.command);
    if (looksLikeCredentialReference(command)) {
      return { name: 'commandExecution', id, summary: 'commandExecution', detail: null, unsafe: true };
    }
    return { name: 'commandExecution', id, summary: firstLine(command) || 'commandExecution', detail: command };
  }
  if (type === 'fileChange') {
    const paths = Array.isArray(item.changes)
      ? item.changes.map(change => (isObject(change) && typeof change.path === 'string' ? change.path : null)).filter(Boolean)
      : [];
    const unsafe = paths.some(looksLikeCredentialReference);
    return { name: 'fileChange', id, summary: paths.length ? `fileChange ${paths.length} path${paths.length === 1 ? '' : 's'}` : 'fileChange',
      detail: unsafe ? null : paths.join('\n'), unsafe };
  }
  if (type === 'mcpToolCall') {
    const server = asText(item.server);
    const tool = asText(item.tool);
    return { name: 'mcpToolCall', id, summary: [server, tool].filter(Boolean).join('.') || 'mcpToolCall', detail: null };
  }
  if (type === 'dynamicToolCall') {
    return { name: 'dynamicToolCall', id, summary: asText(item.tool) || 'dynamicToolCall', detail: null };
  }
  if (type === 'collabAgentToolCall') {
    const tool = asText(item.tool);
    const parentId = typeof item.senderThreadId === 'string' && item.senderThreadId ? item.senderThreadId : null;
    return { name: 'collabAgentToolCall', id, summary: tool ? `collab ${tool}` : 'collab', detail: null, parentId };
  }
  if (type === 'webSearch') {
    return { name: 'webSearch', id, summary: asText(item.query) || 'webSearch', detail: null };
  }
  if (type === 'imageView') {
    return { name: 'imageView', id, summary: 'imageView', detail: null };
  }
  if (type === 'sleep') {
    return { name: 'sleep', id, summary: 'sleep', detail: null };
  }
  return null;
}

/**
 * True for a tool item that belongs to OUR owned planning MCP server. The child model behind a
 * planning tool is chosen by the backend that serves the shim, so these items must never be
 * attributed to the parent Codex model (mirrors the Claude adapter); a plain read-only item keeps
 * the verified model.
 */
function isPlanningMcpItem(described) {
  return Boolean(described)
    && described.name === 'mcpToolCall'
    && typeof described.summary === 'string'
    && described.summary.startsWith(PLANNING_MCP_ITEM_PREFIX);
}

/**
 * Whether a completed tool item ended in failure, from its own protocol status/flags. A shell
 * command is a failure whenever its numeric `exitCode` is nonzero, even if the item's own protocol
 * `status` still reads `completed` — a failed command must not render as done.
 */
function itemFailed(item) {
  if (!isObject(item)) return false;
  const status = asText(item.status).toLowerCase();
  if (status === 'failed' || status === 'declined') return true;
  if (item.success === false) return true;
  if (item.type === 'commandExecution' && typeof item.exitCode === 'number'
    && Number.isFinite(item.exitCode) && item.exitCode !== 0) return true;
  return !!item.error;
}

module.exports = {
  describeItem,
  isPlanningMcpItem,
  itemFailed,
};
