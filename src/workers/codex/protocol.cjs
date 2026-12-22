'use strict';
// Names the adapter shares with the app-server protocol.

const CLIENT_INFO = { name: 'wayfarer-cockpit', title: 'Wayfarer', version: '1.0.0' };

// The two protocol modes the cockpit offers. `plan` is the documented default.
const MODE_PLAN = 'plan';
const MODE_DEFAULT = 'default';

// Assistant prose and Plan-mode plan bodies are both streamed text items.
const TEXT_ITEM_TYPES = new Set(['agentMessage', 'plan']);
// The app-server's refusal when a durable thread id has no persisted rollout.
// Matched loosely so a wording change still fails closed instead of silently
// creating a second thread.
const MISSING_SESSION_PATTERN = /no rollout found|no session found|thread not found/i;
// The one machine-readable code this adapter emits. It is attached ONLY to a `thread/resume` RPC
// that the server itself refused as missing, before any `turn/start`: the cockpit may recover from
// that exact condition once, and every other failure stays a plain error with no such code.
const NATIVE_SESSION_MISSING_CODE = 'native_session_missing';

const APPROVAL_ACTIONS = {
  'item/commandExecution/requestApproval': 'commandExecution',
  'item/fileChange/requestApproval': 'fileChange',
  'item/permissions/requestApproval': 'permissions',
  'applyPatchApproval': 'applyPatch',
  'execCommandApproval': 'commandExecution',
  'mcpServer/elicitation/request': 'elicitation',
};

module.exports = {
  CLIENT_INFO,
  MODE_PLAN,
  MODE_DEFAULT,
  TEXT_ITEM_TYPES,
  MISSING_SESSION_PATTERN,
  NATIVE_SESSION_MISSING_CODE,
  APPROVAL_ACTIONS,
};
