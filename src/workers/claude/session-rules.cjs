'use strict';
// Session permission rules ("Allow for session"): in-memory grants the
// backend persists per chat session and hands back on the next turn. Never
// written to native settings and never honoured in Plan.

const path = require('node:path');
const { isObject } = require('../../shared/validate.cjs');
const { NATIVE_SHELL_TOOLS } = require('./tools.cjs');

// ---- Session permission rules -------------------------------------------------
// The Claude equivalent of a Codex prefix rule. A rule is derived from the exact
// request the user is looking at: a shell command keeps its first two tokens
// (`npm test`, `git status`, `python -m`), an edit keeps its directory, and any
// other tool keeps its name. Rules are matched only for the same tool family,
// never in Plan, and live only as long as the backend keeps them for the chat.
const SESSION_RULE_KINDS = new Set(['prefix', 'directory', 'tool']);
const SESSION_RULE_LIMIT = 64;
const SESSION_RULE_VALUE_LIMIT = 400;
const SESSION_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function normalizeSessionRules(raw) {
  if (!Array.isArray(raw)) return [];
  const rules = [];
  for (const item of raw) {
    if (!isObject(item) || !SESSION_RULE_KINDS.has(item.kind)) continue;
    if (typeof item.tool !== 'string' || !item.tool.trim() || item.tool.length > 80) continue;
    if (typeof item.value !== 'string' || !item.value.trim() || item.value.length > SESSION_RULE_VALUE_LIMIT) continue;
    rules.push({ tool: item.tool, kind: item.kind, value: item.value });
    if (rules.length >= SESSION_RULE_LIMIT) break;
  }
  return rules;
}

function commandPrefixOf(command) {
  if (typeof command !== 'string') return null;
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  // A pipeline, chain or redirection makes a prefix meaningless as a grant.
  if (/[|&;<>`$]|\$\(/.test(command)) return null;
  return tokens.slice(0, 2).join(' ');
}

function sessionRuleFor(toolName, toolInput, cwd) {
  if (NATIVE_SHELL_TOOLS.has(toolName)) {
    const prefix = commandPrefixOf(toolInput?.command);
    return prefix ? { tool: toolName, kind: 'prefix', value: prefix } : null;
  }
  if (SESSION_EDIT_TOOLS.has(toolName)) {
    const target = typeof toolInput?.file_path === 'string' ? toolInput.file_path
      : typeof toolInput?.notebook_path === 'string' ? toolInput.notebook_path : null;
    if (!target) return null;
    const absolute = path.isAbsolute(target) ? target : path.resolve(cwd || process.cwd(), target);
    return { tool: toolName, kind: 'directory', value: path.dirname(absolute) };
  }
  if (typeof toolName === 'string' && toolName.trim()) return { tool: toolName, kind: 'tool', value: toolName };
  return null;
}

function sessionRuleMatches(rule, toolName, toolInput, cwd) {
  if (rule.kind === 'prefix') {
    if (!NATIVE_SHELL_TOOLS.has(toolName)) return false;
    const command = typeof toolInput?.command === 'string' ? toolInput.command.trim() : '';
    if (!command || /[|&;<>`$]|\$\(/.test(command)) return false;
    return command === rule.value || command.startsWith(rule.value + ' ');
  }
  if (rule.kind === 'directory') {
    if (!SESSION_EDIT_TOOLS.has(toolName)) return false;
    const candidate = sessionRuleFor(toolName, toolInput, cwd);
    if (!candidate) return false;
    const relative = path.relative(rule.value, candidate.value);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }
  return rule.kind === 'tool' && rule.tool === toolName && !NATIVE_SHELL_TOOLS.has(toolName) && !SESSION_EDIT_TOOLS.has(toolName);
}

function describeSessionRule(rule) {
  if (rule.kind === 'prefix') return 'Commands starting with `' + rule.value + '`';
  if (rule.kind === 'directory') return rule.tool + ' inside ' + rule.value;
  return 'The ' + rule.tool + ' tool';
}

module.exports = {
  SESSION_RULE_LIMIT, normalizeSessionRules, sessionRuleFor, sessionRuleMatches, describeSessionRule,
};
