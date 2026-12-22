'use strict';
// Deadlines, byte caps and grace periods for one app-server session.
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_TIMEOUT_MS = 120 * 60 * 1000;
const MIN_TIMEOUT_MS = 1000;

// Bounds. A line larger than LINE_CAP means a protocol we do not understand.
const LINE_CAP = 4 * 1024 * 1024;
// Raw protocol bytes for the whole session. The per-line and unparsed-buffer
// bounds are the tight ones; this only stops a runaway writer.
const STDOUT_CAP = 64 * 1024 * 1024;
const STDERR_CAP = 64 * 1024;
const TEXT_CAP = 1024 * 1024;
const PROMPT_CAP = 256 * 1024;
const KILL_GRACE_MS = 5000;
const INTERRUPT_GRACE_MS = 15000;
// Bound on one steering message. A steer is a short nudge to the live turn, not a second prompt,
// and the bound matches the backend's own 8000-character steering limit.
const STEER_TEXT_CAP = 8000;
// Bound on the caller-supplied correlation id that is echoed back in an accepted result.
const STEER_ID_CAP = 128;
const THREAD_TITLE_CAP = 200;
const THREAD_TITLE_TIMEOUT_MS = 1000;

function clampTimeout(value) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(requested, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  LINE_CAP,
  STDOUT_CAP,
  STDERR_CAP,
  TEXT_CAP,
  PROMPT_CAP,
  KILL_GRACE_MS,
  INTERRUPT_GRACE_MS,
  STEER_TEXT_CAP,
  STEER_ID_CAP,
  THREAD_TITLE_CAP,
  THREAD_TITLE_TIMEOUT_MS,
  clampTimeout,
};
