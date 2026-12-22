'use strict';
// Fail-closed tool checks applied before any native permission is granted:
// protected targets (credentials, runtime state), permission-update shape and
// the argument validation of the owned planning tools.

const path = require('node:path');
const { isObject, isPlainObject } = require('../../shared/validate.cjs');
const { absoluteRoot } = require('./execution-policy.cjs');
const { isReadOnlyInspectionCommand } = require('./plan-shell-policy.cjs');
const { NATIVE_SHELL_TOOLS, PLANNING_MCP_WORKER_TOOL, PLANNING_MCP_WORKSPACE_TOOL } = require('./tools.cjs');

function normalizedTarget(value, cwd = '') {
  const text = String(value).replace(/\\/g, '/').replace(/^\/\/\?\//, '');
  const base = String(cwd).replace(/\\/g, '/');
  return path.posix.normalize(/^(?:[a-z]:\/|\/)/i.test(text) ? text : base + '/' + text).toLowerCase();
}

/**
 * Why a call must be refused outright, or null. Besides the configured protected roots this holds a
 * fixed floor that no policy can switch off: credential stores, Wayfarer's own runtime state, and
 * the installation-specific branches and live audio/video applications an agent must never disturb.
 */
function protectedTargetReason(toolName, toolInput, context, policy, cwd, readOnly = false) {
  const input = isObject(toolInput) ? toolInput : {};
  const roots = policy.protectedRoots.map(root => normalizedTarget(root));
  readOnly = readOnly || ['Read', 'Grep', 'Glob', 'ListMcpResources', 'ReadMcpResource'].includes(toolName)
    || (NATIVE_SHELL_TOOLS.has(toolName) && isReadOnlyInspectionCommand(input.command));
  const protectedPath = value => {
    const normalized = normalizedTarget(value, cwd);
    return /(?:^|\/)data\/agent_config\.jsonc?(?:$|[/:])/.test(normalized)
      || /(?:^|\/)(?:\.selective-bridge-state|\.ssh|\.aws|\.handoff-runtime|\.env(?:\.[^/]*)?|credentials(?:\.[^/]*)?|auth\.json)(?:\/|$)/.test(normalized)
      || (!readOnly && (/(?:^|\/)(?:feat-resolume|feat\/resolume)(?:\/|$)/.test(normalized)
        || roots.some(root => normalized === root || normalized.startsWith(root.replace(/\/$/, '') + '/'))));
  };
  // Targets only, never replacement source or question text.
  const targets = [context.blockedPath, context.cwd || cwd];
  if (toolName === 'Glob') targets.push(input.pattern);
  for (const key of ['file_path', 'path', 'paths', 'directory', 'cwd', 'notebook_path']) {
    if (Array.isArray(input[key])) targets.push(...input[key]);
    else targets.push(input[key]);
  }
  if (targets.some(target => typeof target === 'string' && protectedPath(target))) {
    return 'The target is protected by the backend execution policy.';
  }
  // Explicit command targets only; not a shell parser or syscall sandbox.
  const command = typeof input.command === 'string' ? input.command.replace(/\\/g, '/') : '';
  const lower = command.toLowerCase();
  if (/(?:^|[\/\s"'=])(?:data\/agent_config\.jsonc?|\.selective-bridge-state)(?:$|[\/\s"';:])/.test(lower)
    || (!readOnly && roots.some(root => lower.includes(root + '/') || lower.endsWith(root)
      || [String.fromCharCode(34), String.fromCharCode(39), ' ', ';', ')'].some(end => lower.includes(root + end))))
    || command.split(/[\s"';|&]+/).some(part => part && protectedPath(part))) {
    return 'The command explicitly references a protected target.';
  }
  if (/^mcp__.*(?:ableton|resolume|live_daw|maestralink)/i.test(toolName)
    || /\b(?:taskkill|stop-process|start-process|start|open|kill|pkill)\b.*\b(?:ableton|resolume|maestralink)\b/i.test(command)
    || /(?:^|[\s"'\/])(?:ableton|resolume|maestralink)\.exe(?:$|[\s"'])/i.test(command)) {
    return 'Live DAW and user runtime operations are outside this session policy.';
  }
  return null;
}

function validPermissionUpdates(updates, planMode) {
  if (!Array.isArray(updates)) return false;
  if (planMode && updates.length) return false; // Plan approvals are per call, never blanket rule grants.
  return updates.every(update => {
    if (!isPlainObject(update) || !['userSettings', 'projectSettings', 'localSettings', 'session', 'cliArg'].includes(update.destination)) return false;
    if (['addDirectories', 'removeDirectories'].includes(update.type)) {
      return Array.isArray(update.directories) && update.directories.every(absoluteRoot);
    }
    if (update.type === 'setMode') return update.mode === 'plan' || (!planMode && update.mode === 'default');
    if (!['addRules', 'replaceRules', 'removeRules'].includes(update.type)
      || !['allow', 'deny', 'ask'].includes(update.behavior) || !Array.isArray(update.rules)) return false;
    return update.rules.every(rule => isPlainObject(rule) && typeof rule.toolName === 'string' && rule.toolName.length > 0
      && (rule.ruleContent === undefined || typeof rule.ruleContent === 'string'));
  });
}

function ownedToolInputError(toolName, input, build) {
  if (toolName === PLANNING_MCP_WORKER_TOOL) {
    if (!isPlainObject(input) || typeof input.task !== 'string' || !input.task.trim()
      || !(build ? ['research', 'inspect', 'implement', 'test'] : ['research', 'inspect']).includes(input.kind)
      || (input.expectedDeliverable !== undefined && typeof input.expectedDeliverable !== 'string')
      || (input.workspaceId !== undefined && (typeof input.workspaceId !== 'string' || !input.workspaceId.trim()
        || input.workspaceId.length > 256 || /[\\/\x00-\x1f]/.test(input.workspaceId)))) {
      return 'worker_dispatch requires a task and a permitted kind; Plan allows research/inspect only.';
    }
  }
  if (toolName === PLANNING_MCP_WORKSPACE_TOOL) {
    if (!isPlainObject(input) || typeof input.path !== 'string' || !input.path.trim()
      || (input.depth !== undefined && (!Number.isInteger(input.depth) || input.depth < 0 || input.depth > 2))
      || (input.cursor !== undefined && typeof input.cursor !== 'string')) {
      return 'workspace_inspect requires path, optional depth 0..2 and optional cursor.';
    }
  }
  return null;
}

module.exports = { protectedTargetReason, validPermissionUpdates, ownedToolInputError };
