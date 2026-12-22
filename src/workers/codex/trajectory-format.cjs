'use strict';
const { scrubSecrets } = require('../../shared/redaction.cjs');

// Live trajectory telemetry bounds. There is deliberately NO per-run event cap: a long turn keeps
// publishing its newest lifecycle events, and the cockpit consumer keeps a bounded ring buffer of
// the latest ones. The token limits bound the opaque identifiers; the text limits bound the
// chat-only preview fields.
const TRAJECTORY_HEARTBEAT_MS = 15000;
const TRAJECTORY_TOOL_LIMIT = 64;
const TRAJECTORY_ID_LIMIT = 128;
const TRAJECTORY_MODEL_LIMIT = 128;
const TRAJECTORY_SUMMARY_LIMIT = 300;
const TRAJECTORY_DETAIL_LIMIT = 2000;
const TRAJECTORY_PARENT_LIMIT = 128;
const TRAJECTORY_OUTCOMES = new Set(['ok', 'error', 'quota', 'rejected']);
// A tool name, a tool id, a model name and a parent linkage are opaque tokens. Only the app-server
// item's own short token survives; free text, a path and control characters become null.
const TRAJECTORY_TOKEN_RE = /^[A-Za-z0-9_.:@+-]{1,128}$/;

/** One bounded opaque token, or null: a tool name/id, a model or a parent linkage. */
function trajectoryToken(value, limit) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, limit);
  return trimmed && TRAJECTORY_TOKEN_RE.test(trimmed) ? trimmed : null;
}

/** Like `trajectoryToken`, but an oversized linkage value is refused, never truncated to fit. */
function strictTrajectoryToken(value, limit) {
  if (typeof value !== 'string' || value.trim().length > limit) return null;
  return trajectoryToken(value, limit);
}

/** One bounded, secret-scrubbed preview string, or null; control characters are dropped. */
function trajectoryText(value, limit) {
  if (typeof value !== 'string') return null;
  const cleaned = scrubSecrets(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')).trim();
  return cleaned ? cleaned.slice(0, limit) : null;
}

module.exports = {
  TRAJECTORY_HEARTBEAT_MS,
  TRAJECTORY_TOOL_LIMIT,
  TRAJECTORY_ID_LIMIT,
  TRAJECTORY_MODEL_LIMIT,
  TRAJECTORY_SUMMARY_LIMIT,
  TRAJECTORY_DETAIL_LIMIT,
  TRAJECTORY_PARENT_LIMIT,
  TRAJECTORY_OUTCOMES,
  trajectoryToken,
  strictTrajectoryToken,
  trajectoryText,
};
