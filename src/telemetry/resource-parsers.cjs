'use strict';

/**
 * Pure telemetry normalizers for dashboard resource usage.
 *
 * Conventions shared by every function in this module:
 *   - counts must be non-negative safe integers; percentages are finite
 *     numbers inside [0, 100]
 *   - a missing or malformed value becomes null, never 0
 *   - zero is a valid value and is preserved
 *   - timestamps must resolve to a positive epoch-milliseconds value
 *   - inputs are never mutated
 */

const MS_PER_SECOND = 1000;
// Epoch seconds stay well below 1e12 until the year ~33658; real millisecond
// timestamps for the current era are above it.
const MS_THRESHOLD = 1e12;

/**
 * Convert an ISO string or epoch seconds/milliseconds to epoch milliseconds.
 * Non-positive, non-finite, and unparseable timestamps become null.
 */
function toEpochMs(value) {
  let epochMs = null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const magnitude = Math.abs(value);
    epochMs = Math.round(magnitude < MS_THRESHOLD ? value * MS_PER_SECOND : value);
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    if (/^-?\d+(\.\d+)?$/.test(text)) return toEpochMs(Number(text));
    const parsed = Date.parse(text);
    if (!Number.isFinite(parsed)) return null;
    epochMs = parsed;
  } else {
    return null;
  }
  return epochMs > 0 ? epochMs : null;
}

/** Non-negative safe integer or null. Fractions are rejected. */
function safeCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Finite percentage in [0, 100] or null. Fractions are allowed. */
function percentage(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return value;
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function asString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** First value that is neither undefined nor null. */
function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * Normalize a Codex rate-limit window. Accepts both the snake_case event shape
 * and the camelCase account-snapshot shape (`usedPercent`,
 * `windowDurationMins`, `resetsAt`).
 */
function normalizeCodexWindow(raw) {
  const window = asObject(raw);
  if (window === null) return null;
  const usedPercent = percentage(firstDefined(window.used_percent, window.usedPercent, window.used_percentage));
  if (usedPercent === null) return null;
  const windowMinutes = safeCount(
    firstDefined(window.window_minutes, window.windowDurationMins, window.windowMinutes),
  );
  const resetsAt = toEpochMs(firstDefined(window.resets_at, window.resetsAt));
  // An explicit zero-duration bucket (0% used over a 0-minute window) is the header sentinel the
  // provider emits for a bucket it does not publish. It is dropped rather than surfaced, so it can
  // never read as a phantom 0% secondary whose near-now reset a caller mistakes for live capacity.
  if (usedPercent === 0 && windowMinutes === 0) return null;
  return { usedPercent, remainingPercent: 100 - usedPercent, windowMinutes, resetsAt };
}

/** Normalize Codex `token_count` usage counters. */
function normalizeCodexUsage(raw) {
  const usage = asObject(raw);
  if (usage === null) return null;

  const input = safeCount(usage.input_tokens);
  const cached = safeCount(usage.cached_input_tokens);
  const output = safeCount(usage.output_tokens);
  const explicitTotal = safeCount(usage.total_tokens);

  // cached_input_tokens is a subset of input_tokens, so it must never be added
  // on top of input. Only derive a total when input and output are both known;
  // an unknown component must not be silently treated as zero.
  const derivedTotal = input !== null && output !== null ? input + output : null;
  const total = explicitTotal !== null ? explicitTotal : derivedTotal;

  if (input === null && cached === null && output === null && total === null) return null;
  return { input, cached, output, total };
}

/** Normalize a Codex rate-limit block into `{id, name, primary, secondary}`. */
function normalizeCodexLimit(raw) {
  const rateLimits = asObject(raw);
  if (rateLimits === null) return null;
  return {
    id: asString(firstDefined(rateLimits.limit_id, rateLimits.limitId)),
    name: asString(firstDefined(rateLimits.limit_name, rateLimits.limitName)),
    primary: normalizeCodexWindow(rateLimits.primary),
    secondary: normalizeCodexWindow(rateLimits.secondary),
  };
}

/**
 * Normalize a Codex `event_msg` telemetry record. Both `token_count` payloads
 * (usage plus optional rate limits) and `rate_limits` payloads (limits carried
 * directly on the payload, or nested under `rate_limits`) are supported.
 *
 * @returns {{at: number|null, usage: object|null, limit: object|null}}
 */
function normalizeCodexEvent(record) {
  const result = { at: null, usage: null, limit: null };
  const event = asObject(record);
  if (event === null) return result;

  result.at = toEpochMs(event.timestamp);

  if (event.type !== 'event_msg') return result;

  const payload = asObject(event.payload);
  if (payload === null) return result;

  if (payload.type === 'token_count') {
    result.usage = normalizeCodexUsage(payload.info && payload.info.total_token_usage);
    result.limit = normalizeCodexLimit(payload.rate_limits);
  } else if (payload.type === 'rate_limits') {
    result.usage = normalizeCodexUsage(payload.info && payload.info.total_token_usage);
    result.limit = normalizeCodexLimit(payload.rate_limits) || normalizeCodexLimit(payload);
  }

  return result;
}

/**
 * Normalize a Claude assistant message with usage counters.
 *
 * Only the message's own usage object is read; nested per-iteration usage is
 * intentionally ignored so duplicate accounting cannot inflate the total.
 * The returned `id` is exposed for caller-side deduplication.
 *
 * @returns {{id: string, model: string, at: number|null, input: number,
 *   output: number, cached: number, cacheWrite: number, total: number}|null}
 */
function normalizeClaudeMessage(record) {
  const event = asObject(record);
  if (event === null || event.type !== 'assistant') return null;

  const message = asObject(event.message);
  if (message === null) return null;

  const id = asString(message.id);
  const model = asString(message.model);
  if (id === null || model === null) return null;

  const usage = asObject(message.usage);
  if (usage === null) return null;

  const input = safeCount(usage.input_tokens);
  const output = safeCount(usage.output_tokens);
  const cached = safeCount(usage.cache_read_input_tokens);
  const cacheWrite = safeCount(usage.cache_creation_input_tokens);
  if (input === null || output === null || cached === null || cacheWrite === null) return null;

  return {
    id,
    model,
    at: toEpochMs(event.timestamp),
    input,
    output,
    cached,
    cacheWrite,
    total: input + output + cached + cacheWrite,
  };
}

/**
 * Normalize one Claude quota window.
 *
 * Accepts the documented statusLine shape where `used_percentage` replaces
 * `utilization` and `resets_at` is Unix seconds, as well as the ISO
 * `resets_at` shape used by the quota endpoint.
 */
function normalizeClaudeQuotaWindow(raw) {
  const window = asObject(raw);
  if (window === null) return null;
  const usedPercent = percentage(
    window.utilization !== undefined && window.utilization !== null
      ? window.utilization
      : window.used_percentage,
  );
  if (usedPercent === null) return null;
  return {
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: toEpochMs(window.resets_at),
  };
}

/**
 * Normalize a Claude quota payload.
 *
 * @param {object} payload
 * @param {number} [_at] Optional epoch-ms clock context; reserved for callers
 *   that already track the observation time. Values are derived from `payload`
 *   only, so a missing window or source field stays null.
 * @returns {{five_hour: object|null, seven_day: object|null,
 *   seven_day_sonnet: object|null}}
 */
// A quota window is explicitly named in the payload: `five_hour`, `seven_day`, and any
// `seven_day_<model>` / `five_hour_<model>` bucket the provider publishes. Non-window keys such as
// `extra_usage` or `status` do not match and are ignored.
const CLAUDE_WINDOW_KEY = /^(?:five_hour|seven_day)(?:_[a-z0-9]+)*$/;
// The SDK also emits `seven_day_overage_included`, which is a rate-limit *type* and (with
// `rateLimitType: 'overage'`) is never proof that overage is actually being consumed. It is not a
// plan quota bucket, so it is not surfaced as a window.
const CLAUDE_NON_WINDOW_KEY = /overage/;
// The SDK's documented per-model bucket label (`rate_limits.model_scoped[]`), mapped to the same
// `seven_day_<model>` window naming used everywhere else.
const CLAUDE_MODEL_LABEL = /[^a-z0-9]+/g;

/** Map a server model label onto its `seven_day_<model>` window key, or null when unusable. */
function claudeModelWindowKey(label) {
  const token = label.toLowerCase().replace(CLAUDE_MODEL_LABEL, '_').replace(/^_+|_+$/g, '');
  return token === '' ? null : `seven_day_${token}`;
}

/**
 * Map one SDK `model_scoped[]` entry (`{display_name, utilization, resets_at}`) onto the named
 * `seven_day_<model>` window. The server label is retained on the window as `label`. A missing or
 * non-numeric entry yields null; nothing is inferred and no absent model is ever fabricated.
 */
function normalizeClaudeModelScoped(entry) {
  const row = asObject(entry);
  if (row === null) return null;
  const label = asString(row.display_name);
  if (label === null) return null;
  const window = normalizeClaudeQuotaWindow(row);
  if (window === null) return null;
  const key = claudeModelWindowKey(label);
  return key === null ? null : { key, window: { ...window, label } };
}

/**
 * Map one raw `/api/oauth/usage` `limits[]` entry onto the named `seven_day_<model>` window.
 *
 * The installed CLI's embedded JS (see `.dashboard-build/claude-quota-source-evidence.md`) selects
 * a per-model bucket with `e.kind === 'weekly_scoped' && typeof e.scope?.model?.display_name ===
 * 'string'`. Only that exact observed shape is normalized — `{kind:'weekly_scoped', scope:{model:{
 * display_name}}, percent, resets_at}` — with `percent` numeric and `resets_at` in seconds or ISO.
 * The model name comes from the entry's own `scope.model.display_name`, never from list order or a
 * sibling state; a wrong `kind`, a non-model/global scope, a non-string label, or a non-numeric
 * percent yields null. The server label is preserved on the window as `label`.
 */
function normalizeClaudeRawLimit(entry) {
  const row = asObject(entry);
  if (row === null || row.kind !== 'weekly_scoped') return null;
  const scope = asObject(row.scope);
  const model = scope === null ? null : asObject(scope.model);
  const label = model === null ? null : asString(model.display_name);
  if (label === null) return null;
  const usedPercent = percentage(row.percent);
  if (usedPercent === null) return null;
  const key = claudeModelWindowKey(label);
  if (key === null) return null;
  return { key, window: { usedPercent, remainingPercent: 100 - usedPercent, resetsAt: toEpochMs(row.resets_at), label } };
}

function normalizeClaudeQuota(payload, _at) {
  const quota = asObject(payload);
  const result = { five_hour: null, seven_day: null, seven_day_sonnet: null };
  if (quota === null) return result;
  // Preserve every explicitly named numeric window the payload carries, so a model bucket beyond the
  // documented trio (for example a Fable window) is not silently dropped. The three legacy keys stay
  // present so existing callers keep a stable shape. Nothing is inferred: only named keys are read.
  for (const key of Object.keys(quota)) {
    if (!CLAUDE_WINDOW_KEY.test(key) || CLAUDE_NON_WINDOW_KEY.test(key)) continue;
    const window = normalizeClaudeQuotaWindow(quota[key]);
    if (window !== null) result[key] = window;
  }
  // The raw OAuth endpoint reports per-model buckets inside `limits[]` as `weekly_scoped` entries
  // with a `scope.model.display_name`. This is the actual live source (the SDK's `model_scoped[]` is
  // a transformed projection of it), so it is read first. A real bucket already present under its
  // named key is never overwritten, and only the exact observed shape is normalized.
  if (Array.isArray(quota.limits)) {
    for (const entry of quota.limits) {
      const scoped = normalizeClaudeRawLimit(entry);
      if (scoped !== null && result[scoped.key] == null) result[scoped.key] = scoped.window;
    }
  }
  // The installed SDK documents the additive `model_scoped[]` projection
  // (`{display_name, utilization, resets_at}`), separate from the named keys. Only that documented
  // shape is read; a bucket already sourced from the raw limits above is never overwritten.
  if (Array.isArray(quota.model_scoped)) {
    for (const entry of quota.model_scoped) {
      const scoped = normalizeClaudeModelScoped(entry);
      if (scoped !== null && result[scoped.key] == null) result[scoped.key] = scoped.window;
    }
  }
  return result;
}

// Only a well-formed ISO-4217-shaped code is surfaced; anything else stays null (unknown).
const EXTRA_USAGE_CURRENCY_ALLOWLIST = /^[A-Z]{3}$/;

/**
 * Normalize the SDK's documented `rate_limits.extra_usage` credits metadata so a UI can tell credits
 * eligibility apart from actual overage. This is informational only: it never enables billing, and
 * `is_enabled` is the eligibility flag — not proof that overage is being consumed.
 */
function normalizeClaudeExtraUsage(raw) {
  const extra = asObject(raw);
  if (extra === null) return null;
  const currency =
    typeof extra.currency === 'string' && EXTRA_USAGE_CURRENCY_ALLOWLIST.test(extra.currency.trim().toUpperCase())
      ? extra.currency.trim().toUpperCase()
      : null;
  const amount = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
  const isEnabled = typeof extra.is_enabled === 'boolean' ? extra.is_enabled : null;
  const utilization = percentage(extra.utilization);
  const usedCredits = amount(extra.used_credits);
  const monthlyLimit = amount(extra.monthly_limit);
  const known =
    isEnabled !== null || utilization !== null || usedCredits !== null || monthlyLimit !== null || currency !== null;
  if (!known) return null;
  return { isEnabled, utilization, usedCredits, monthlyLimit, currency };
}

/**
 * Normalize an AGY tool-result usage envelope.
 *
 * `cache_read_tokens` is reported separately from the billed input/output
 * pair, so the reported `total_tokens` is preserved as-is and a missing total
 * is derived as input + output. Unreported cache/thinking counters stay null.
 *
 * @returns {{id: string, input: number, output: number, cached: number|null,
 *   thinking: number|null, total: number, durationSeconds: number|null}|null}
 */
function normalizeAgyUsage(value) {
  const envelope = asObject(value);
  if (envelope === null) return null;
  const id = asString(envelope.conversation_id);
  if (id === null || envelope.status !== 'SUCCESS') return null;
  const usage = asObject(envelope.usage);
  if (usage === null) return null;

  const input = safeCount(usage.input_tokens);
  const output = safeCount(usage.output_tokens);
  if (input === null || output === null) return null;

  const reportedTotal = safeCount(usage.total_tokens);
  const cached = safeCount(firstDefined(usage.cache_read_tokens, usage.cached_tokens));
  const thinking = safeCount(usage.thinking_tokens);

  return {
    id,
    input,
    output,
    cached,
    thinking,
    total: reportedTotal !== null ? reportedTotal : input + output,
    durationSeconds:
      typeof envelope.duration_seconds === 'number' && Number.isFinite(envelope.duration_seconds) && envelope.duration_seconds >= 0
        ? envelope.duration_seconds
        : null,
  };
}

module.exports = {
  normalizeCodexEvent,
  normalizeClaudeMessage,
  normalizeClaudeQuota,
  normalizeClaudeExtraUsage,
  normalizeAgyUsage,
};
