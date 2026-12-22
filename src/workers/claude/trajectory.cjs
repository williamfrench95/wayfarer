'use strict';
// Opt-in live trajectory telemetry. Aggregate fields stay content-free; the
// optional summary/detail previews are bounded and best-effort redacted. An
// event never carries a prompt, full tool arguments, private reasoning, a
// signature, a raw SDK message or a credential, and a throwing `onTrajectory`
// can never fail the run.

const { looksLikeCredentialReference, scrubSecrets } = require('../../shared/redaction.cjs');
const { isObject } = require('../../shared/validate.cjs');

// Live trajectory telemetry: the bounds every published event obeys. There is
// deliberately NO per-run event cap here — a long run keeps publishing the
// newest lifecycle events, and the cockpit consumer keeps a bounded ring buffer
// of the latest ones. `TRAJECTORY_EVENT_LIMIT` is retained only as the reference
// ring-buffer size a consumer should keep. The token limits bound the opaque
// identifiers, and the text limits bound the two chat-only preview fields.
const TRAJECTORY_EVENT_LIMIT = 512;
const TRAJECTORY_HEARTBEAT_MS = 15000;
const TRAJECTORY_TOOL_LIMIT = 64;
const TRAJECTORY_ID_LIMIT = 128;
const TRAJECTORY_MODEL_LIMIT = 128;
const TRAJECTORY_SUMMARY_LIMIT = 300;
const TRAJECTORY_DETAIL_LIMIT = 2000;
const TRAJECTORY_PARENT_LIMIT = 128;

const TRAJECTORY_PHASES = Object.freeze([
  'starting', 'thinking', 'tool', 'running', 'waiting', 'completed',
]);

const TRAJECTORY_OUTCOMES = new Set(['ok', 'error', 'quota', 'rejected']);

// A tool lifecycle event carries exactly one of these statuses; `error` is a real user tool_result
// that failed, never a guess.
const TRAJECTORY_TOOL_STATUSES = new Set(['start', 'end', 'error']);

// Only SDK-shaped identifiers survive normalization: free text, a path-like
// value, control characters or an oversized value become null rather than
// being republished as telemetry.
const TRAJECTORY_TOKEN_RE = /^[A-Za-z0-9_.:@+-]{1,128}$/;

/**
 * Normalize one identifier for a trajectory event.
 *
 * Tool names, tool ids and model names are the only SDK-provided strings a
 * trajectory event ever carries. Anything that is not a short opaque token —
 * free text, a path, control characters, an oversized value — becomes null, so
 * telemetry can never smuggle content or a filesystem location out of a run.
 */
function normalizeTrajectoryToken(value, limit) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, limit);
  if (!trimmed || !TRAJECTORY_TOKEN_RE.test(trimmed)) return null;
  return trimmed;
}

/** Like `normalizeTrajectoryToken`, but an oversized linkage value is refused, never truncated. */
function strictTrajectoryToken(value, limit) {
  if (typeof value !== 'string' || value.trim().length > limit) return null;
  return normalizeTrajectoryToken(value, limit);
}

/** One bounded, secret-scrubbed preview string, or null; control characters are dropped. */
function trajectoryText(value, limit) {
  if (typeof value !== 'string') return null;
  const cleaned = scrubSecrets(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')).trim();
  return cleaned ? cleaned.slice(0, limit) : null;
}

// The only tool inputs that may be surfaced as a short operation label. Each maps to single
// allowlisted scalar fields, so a Task/Agent prompt, a full input object or any arbitrary argument
// is never read. A tool with no mapping contributes no summary.
const TOOL_SUMMARY_FIELDS = Object.freeze({
  Read: ['file_path'],
  Glob: ['pattern', 'path'],
  Grep: ['pattern', 'path'],
  Bash: ['command'],
});

/**
 * A short, bounded, redacted operation label from a completed assistant `tool_use` block, or null.
 * Only the allowlisted scalar field for the tool is read — never the whole `input` object — and a
 * recognised credential-file operation contributes nothing.
 */
function toolOperationSummary(name, block) {
  const keys = TOOL_SUMMARY_FIELDS[name];
  if (!keys || !isObject(block) || !isObject(block.input)) return null;
  for (const key of keys) {
    const value = block.input[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    if (looksLikeCredentialReference(value)) return null;
    const label = trajectoryText(`${name} ${value.trim()}`, TRAJECTORY_SUMMARY_LIMIT);
    if (label) return label;
  }
  return null;
}

/**
 * Deliver one trajectory event. Telemetry is advisory: a throwing or rejecting
 * callback is swallowed so observing a run can never fail it.
 */
function safeOnTrajectory(onTrajectory, event) {
  try {
    const value = onTrajectory(event);
    if (value && typeof value.then === 'function') value.catch(() => { /* telemetry must not fail the run */ });
  } catch { /* telemetry must not fail the run */ }
}

/**
 * Build the trajectory emitter for one run.
 *
 * Every published event has the same fixed key set and is derived from the SDK
 * stream alone:
 *   `{ seq, phase, at, elapsedMs, heartbeat, model, tool, summary, detail,
 *      parentId, providerUsage, outcome }`
 * where `seq` is a per-run monotonic counter, `at`/`elapsedMs` are wall-clock
 * timestamps, `heartbeat` marks an inactivity tick, `model` is the model name
 * when known, `tool` is `{ name, id, status }` with `status` of
 * `start`/`end`/`error` (a `tool` event with a null status is a metadata update
 * for an already-announced call, not a new call), `summary`/`detail` carry only
 * a bounded, best-effort-redacted chat-only preview, `parentId` links subagent
 * activity, `providerUsage` is the bounded billing record and `outcome` appears
 * only on `completed`. There is no prompt, raw provider event, arbitrary tool
 * argument, reasoning signature, session transcript or credential field. A run
 * keeps publishing its newest lifecycle events for as long as it runs; the
 * consumer keeps the ring.
 */
function createTrajectoryEmitter({ onTrajectory, now }) {
  const enabled = typeof onTrajectory === 'function';
  const clock = typeof now === 'function' ? now : Date.now;
  let startedAt = null;
  let lastEventAt = null;
  let emitted = 0;

  const emit = (phase, {
    tool = null, model = null, heartbeat = false, outcome = null,
    summary = null, detail = null, parentId = null, providerUsage = null,
  } = {}) => {
    if (!enabled) return;
    const at = clock();
    emitted += 1;
    lastEventAt = at;
    if (startedAt === null) startedAt = at;
    safeOnTrajectory(onTrajectory, {
      seq: emitted,
      phase,
      at,
      elapsedMs: Math.max(0, at - startedAt),
      heartbeat: heartbeat === true,
      model: normalizeTrajectoryToken(model, TRAJECTORY_MODEL_LIMIT),
      tool: tool
        ? {
          name: normalizeTrajectoryToken(tool.name, TRAJECTORY_TOOL_LIMIT),
          id: normalizeTrajectoryToken(tool.id, TRAJECTORY_ID_LIMIT),
          // A `tool` event with no `start`/`end`/`error` status is a metadata update for an
          // already-announced call (a grounded input summary), never a new call.
          status: TRAJECTORY_TOOL_STATUSES.has(tool.status) ? tool.status : null,
        }
        : null,
      summary: trajectoryText(summary, TRAJECTORY_SUMMARY_LIMIT),
      detail: trajectoryText(detail, TRAJECTORY_DETAIL_LIMIT),
      parentId: strictTrajectoryToken(parentId, TRAJECTORY_PARENT_LIMIT),
      providerUsage,
      outcome: phase === 'completed' && TRAJECTORY_OUTCOMES.has(outcome) ? outcome : null,
    });
  };

  return {
    enabled,
    /** The run reached the query seam. */
    start(model) {
      emit('starting', { model });
    },
    /** A named lifecycle phase: starting/thinking/tool/running/waiting. */
    event(phase, options) {
      emit(phase, options);
    },
    /**
     * Inactivity tick. Only a stream/message activity that arrives at least
     * `TRAJECTORY_HEARTBEAT_MS` after the previous event publishes one, so a
     * quiet stream never floods a consumer and no timer is ever installed.
     */
    heartbeat(model) {
      if (!enabled) return;
      const at = clock();
      if (lastEventAt !== null && at - lastEventAt < TRAJECTORY_HEARTBEAT_MS) return;
      emit('running', { model, heartbeat: true });
    },
    /** Terminal phase, emitted once with the run's outcome kind. */
    complete(outcome, model) {
      emit('completed', { outcome, model });
    },
  };
}

module.exports = {
  TRAJECTORY_EVENT_LIMIT, TRAJECTORY_HEARTBEAT_MS, TRAJECTORY_SUMMARY_LIMIT, TRAJECTORY_DETAIL_LIMIT,
  TRAJECTORY_PARENT_LIMIT, TRAJECTORY_PHASES, toolOperationSummary, createTrajectoryEmitter,
};
