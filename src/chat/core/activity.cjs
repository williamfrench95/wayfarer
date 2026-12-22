'use strict';

// The allowlisted activity events an attempt records and publishes.

const { scrubSecrets } = require('../../shared/redaction.cjs');
const { GIT_TRUST_MESSAGES, diagnosticOf } = require('./errors.cjs');
const { isUuid } = require('./values.cjs');

// Live attempt telemetry: an optional interactive adapter may publish bounded lifecycle events
// through an `onTrajectory(event)` callback. The adapter normalizes its own stream, and the cockpit
// validates and allowlists every field again here before anything is stored. Aggregate telemetry
// stays content-free (phase/tool/status/model/timing); the only content a stored event may carry is
// the optional chat-only `summary`/`detail` preview and the `providerUsage` billing record, all of
// which are bounded, control-character-stripped and best-effort secret-scrubbed — never a prompt, a
// raw provider object, a private reasoning signature or an arbitrary tool argument. The record stays
// small enough to travel through the existing activeTurn polling instead of a new push channel.
const ACTIVITY_LIMIT = 100;

const ACTIVITY_PHASES = new Set(['starting', 'thinking', 'tool', 'running', 'waiting', 'delegated', 'completed']);

const ACTIVITY_STATUSES = new Set(['start', 'end', 'ok', 'completed', 'running', 'waiting', 'thinking',
  'starting', 'error', 'quota', 'rejected', 'cancelled', 'canceled', 'timeout', 'interrupted']);

// A terminal event is the only one that may carry an outcome, and only these describe a run.
const ACTIVITY_OUTCOMES = new Set(['ok', 'error', 'quota', 'rejected']);

const ACTIVITY_MODEL_LIMIT = 128;

// A tool name, a tool id and a model name are opaque tokens: free text, a path-like value,
// control characters and anything oversized are refused instead of being republished as metadata.
const ACTIVITY_TOKEN_RE = /^[A-Za-z0-9_.:@+-]{1,128}$/;

// The three optional chat-only activity fields a live provider event may carry. They are bounded
// free text (a tool label, a reasoning summary, a bounded command/result preview) plus a parent
// linkage token; every one is re-scrubbed here, so an adapter can never leak a credential through
// a preview no matter what it published.
const ACTIVITY_SUMMARY_LIMIT = 300;

const ACTIVITY_DETAIL_LIMIT = 2000;
const ACTIVITY_PARENT_LIMIT = 128;

// The provider an activity row actually came from, and the child chat a parent delegation owns.
// Both are opaque bounded tokens: the provider is a short label and the child link is a UUID, so a
// hand-written event can never fabricate an unbounded id or relabel the parent's own provider.
const ACTIVITY_PROVIDER_LIMIT = 40;

const ACTIVITY_CHILD_LIMIT = 36;

// The bounded per-turn billing evidence an activity event may carry. Only these status/limit-type
// values and the three usage modes survive; `usedPercent` is a percent inside the documented
// 0-100 window and `resetsAt` is a positive finite number. Everything else in the raw payload is
// dropped, so an SDK rate-limit object can never be republished whole.
const PROVIDER_USAGE_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);

const PROVIDER_USAGE_LIMIT_TYPES = new Set([
  'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage',
]);

const PROVIDER_USAGE_MODES = new Set(['credits', 'included', 'unknown']);

// Transcript history is never evicted. Prompt and response windows remain bounded
// separately; admission reserves room for the user message and eventual answer.

// --- Live attempt telemetry ---------------------------------------------------------------------
// An attempt entry is the only place activity is recorded, and every stored field is copied
// explicitly from a validated event: an unknown key (a prompt, a tool input, a raw event, a path)
// has no route into the record at all.

/** One bounded opaque token, or null: a name, an id or a model, never free text or a path. */
const activityToken = (value, limit) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, limit);
  return trimmed && ACTIVITY_TOKEN_RE.test(trimmed) ? trimmed : null;
};

/** One bounded, secret-scrubbed free-text field, or null: control characters are dropped. */
const activityText = (value, limit) => {
  if (typeof value !== 'string') return null;
  const cleaned = scrubSecrets(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')).trim();
  return cleaned ? cleaned.slice(0, limit) : null;
};

/**
 * One validated billing-evidence record, or null. `usageMode` is the required anchor; every other
 * field is re-derived from its own allowlist, so a hostile adapter (or a hand-edited store) can
 * never smuggle a raw rate-limit payload, a status string or an out-of-range percentage through.
 */
function providerUsageOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const usageMode = safeField(value, 'usageMode');
  if (!PROVIDER_USAGE_MODES.has(usageMode)) return null;
  const usage = { status: null, limitType: null, usageMode };
  const status = safeField(value, 'status');
  if (PROVIDER_USAGE_STATUSES.has(status)) usage.status = status;
  const limitType = safeField(value, 'limitType');
  if (PROVIDER_USAGE_LIMIT_TYPES.has(limitType)) usage.limitType = limitType;
  const usedPercent = safeField(value, 'usedPercent');
  if (Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100) {
    usage.usedPercent = Math.round(usedPercent * 10) / 10;
  }
  const resetsAt = safeField(value, 'resetsAt');
  if (Number.isFinite(resetsAt) && resetsAt > 0) usage.resetsAt = Math.floor(resetsAt);
  return usage;
}

/**
 * One field read in isolation. An adapter can hand the listener an object literal whose getter
 * throws; a read that faults contributes nothing and never takes the rest of the record with it.
 */
function safeField(source, key) {
  try { return source[key]; } catch { return undefined; }
}

/** The first present alias of a field, each read behind its own guard. */
function firstSafeField(source, keys) {
  for (const key of keys) {
    const value = safeField(source, key);
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/** The tool reference an event may carry: a bare name, or a `{ name, id, status }` record. */
function activityTool(value) {
  const raw = typeof value === 'string'
    ? { name: value }
    : (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
  if (!raw) return null;
  const name = activityToken(firstSafeField(raw, ['name', 'tool', 'label']), 64);
  if (!name) return null;
  const id = activityToken(firstSafeField(raw, ['id', 'callId', 'call_id']), 128);
  return { name, ...(id ? { id } : {}) };
}

/**
 * One validated activity record, or null when the event carried nothing usable. Fields are
 * re-derived from an allowlist: `phase` (a known lifecycle phase, or `tool` when only a tool was
 * reported), `at`, an optional allowlisted `status`, tool name/id, model, the bounded chat-only
 * `summary`/`detail` previews, the `parentId` linkage for subagent activity, duration, sequence,
 * the heartbeat flag and a terminal outcome. Anything else the adapter sent is dropped here.
 */
function activityEventOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // The tool is resolved first and defensively, so a hostile tool getter costs only the tool and
  // never the phase the same event legitimately carried.
  const rawTool = safeField(value, 'tool');
  const tool = activityTool(rawTool);
  const rawPhaseField = safeField(value, 'phase');
  const rawPhase = typeof rawPhaseField === 'string' ? rawPhaseField.trim().toLowerCase() : '';
  const phase = ACTIVITY_PHASES.has(rawPhase) ? rawPhase : (tool ? 'tool' : null);
  if (!phase) return null;
  const at = safeField(value, 'at');
  const event = { phase, at: Number.isFinite(at) && at > 0 ? Math.floor(at) : Date.now() };
  // The status may lead the event or ride inside the tool record; either way it is allowlisted.
  const toolRecord = rawTool && typeof rawTool === 'object' && !Array.isArray(rawTool) ? rawTool : null;
  const leadingStatus = safeField(value, 'status');
  const nestedStatus = toolRecord ? safeField(toolRecord, 'status') : undefined;
  const status = typeof leadingStatus === 'string' ? leadingStatus.trim().toLowerCase()
    : (typeof nestedStatus === 'string' ? nestedStatus.trim().toLowerCase() : '');
  if (ACTIVITY_STATUSES.has(status)) event.status = status;
  if (tool) event.tool = tool;
  const model = activityToken(safeField(value, 'model'), ACTIVITY_MODEL_LIMIT);
  if (model) event.model = model;
  // The three optional chat-only fields, only ever copied when they survive their own bound and
  // secret scrub: a summary or a detail preview, and a parent linkage token for subagent activity.
  const summary = activityText(safeField(value, 'summary'), ACTIVITY_SUMMARY_LIMIT);
  if (summary) event.summary = summary;
  const detail = activityText(safeField(value, 'detail'), ACTIVITY_DETAIL_LIMIT);
  if (detail) event.detail = detail;
  // A linkage token is refused when it is oversized rather than truncated to fit: a cut-short id
  // names no real thread, so publishing one would be a fabricated parent rather than a grounded link.
  const rawParent = safeField(value, 'parentId');
  const parentId = typeof rawParent === 'string' && rawParent.trim().length <= ACTIVITY_PARENT_LIMIT
    ? activityToken(rawParent, ACTIVITY_PARENT_LIMIT) : null;
  if (parentId) event.parentId = parentId;
  // The actual provider that ran a delegated row, and the child chat the parent delegation owns.
  // A provider is a bounded label; a child link must be a real UUID or it is dropped rather than
  // truncated into an id that names no chat. Neither field ever rewrites the parent's own model.
  const provider = activityToken(safeField(value, 'provider'), ACTIVITY_PROVIDER_LIMIT);
  if (provider) event.provider = provider;
  const rawChild = safeField(value, 'childSessionId');
  const childSessionId = typeof rawChild === 'string' && rawChild.trim().length <= ACTIVITY_CHILD_LIMIT
    && isUuid(rawChild) ? rawChild : null;
  if (childSessionId) event.childSessionId = childSessionId;
  const providerUsage = providerUsageOf(safeField(value, 'providerUsage'));
  if (providerUsage) event.providerUsage = providerUsage;
  const durationMs = safeField(value, 'durationMs');
  if (Number.isFinite(durationMs) && durationMs >= 0) event.durationMs = Math.floor(durationMs);
  const seq = safeField(value, 'seq');
  if (Number.isFinite(seq) && seq >= 0) event.seq = Math.floor(seq);
  if (safeField(value, 'heartbeat') === true) event.heartbeat = true;
  const outcome = safeField(value, 'outcome');
  if (phase === 'completed' && ACTIVITY_OUTCOMES.has(outcome)) event.outcome = outcome;
  return event;
}

/**
 * Record one validated event on an attempt. A heartbeat is a liveness tick: it advances the
 * attempt's own `lastProgressAt` without displacing a real lifecycle event from the capped log.
 * The log keeps the newest ACTIVITY_LIMIT records, and `phase` is the newest reported phase.
 */
function recordActivity(entry, event) {
  entry.lastProgressAt = event.at;
  // The latest billing evidence is held on the attempt itself, not only in the ring: a later tool
  // row may scroll an old rate-limit row out, but the attempt keeps the newest providerUsage.
  if (event.providerUsage) entry.providerUsage = event.providerUsage;
  if (event.heartbeat === true) return;
  if (!Array.isArray(entry.activity)) entry.activity = [];
  entry.activity.push(event);
  if (entry.activity.length > ACTIVITY_LIMIT) entry.activity.splice(0, entry.activity.length - ACTIVITY_LIMIT);
  entry.phase = event.phase;
}

/** One published attempt: the capped activity log is copied, so a later append cannot rewrite a snapshot. */
function publicAttemptEntry(entry) {
  const shape = { ...entry };
  if (entry.nativeCheckpoint?.reason === 'policy_changed') shape.nativeCheckpoint = {
    reason: 'policy_changed',
    message: 'Started a clean native checkpoint from shared chat history because stored instructions use another policy. Existing native session files were preserved.',
  }; else delete shape.nativeCheckpoint;
  if (entry.providerUsage) shape.providerUsage = { ...entry.providerUsage };
  if (Array.isArray(entry.activity)) {
    shape.activity = entry.activity.map(item => (item && item.providerUsage
      ? { ...item, providerUsage: { ...item.providerUsage } } : { ...item }));
  }
  // A diagnostic is re-derived from its code alone: a hand-edited store, or an adapter that
  // invented a code or a message, can never publish prose the cockpit does not already own.
  const diagnostic = diagnosticOf(shape.diagnostic && shape.diagnostic.code);
  if (diagnostic) shape.diagnostic = diagnostic;
  else delete shape.diagnostic;
  // A git-trust notice is re-derived from its code alone, exactly like a diagnostic, so a stored
  // attempt can never publish prose the cockpit does not own. An unknown code (or a hand-edited
  // record) is dropped rather than trusted.
  if (entry.gitTrust && entry.gitTrust.available === true) shape.gitTrust = { available: true };
  else if (entry.gitTrust && GIT_TRUST_MESSAGES[entry.gitTrust.code]) {
    shape.gitTrust = { available: false, code: entry.gitTrust.code,
      message: GIT_TRUST_MESSAGES[entry.gitTrust.code] };
  } else delete shape.gitTrust;
  return shape;
}

module.exports = { ACTIVITY_LIMIT, activityText, activityEventOf, recordActivity, publicAttemptEntry };
