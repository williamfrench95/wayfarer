'use strict';
// Token usage and provider billing normalization from SDK messages. Only
// bounded numbers and a closed vocabulary are kept; nothing free-form passes.

const { isObject } = require('../../shared/validate.cjs');

// Per-turn billing evidence. The SDK's `SDKRateLimitInfo.status`/`rateLimitType` are the only
// allowlisted values, and the paid-vs-included decision reads ONLY the two explicit overage
// booleans. `overageStatus: 'allowed'` and `rateLimitType: 'seven_day_overage_included'` name the
// included Fable allowance, not actual paid use, so neither is ever used to infer credits.
const RATE_LIMIT_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);

const RATE_LIMIT_TYPES = new Set([
  'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage',
]);

const CREDITS_SUMMARY = 'Using usage credits';
const RATE_LIMIT_REJECTED = /reject|denied|deny|blocked|exceeded|exhausted|over.?limit|limit.?reached|rate.?limited|no.?quota/i;

function numberOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function pickNumber(usage, keys) {
  for (const key of keys) {
    const value = numberOrNull(usage[key]);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Normalize Claude/Agent SDK usage into the cockpit adapter vocabulary.
 * Input and output are the only required pair; an unmeasured count stays null.
 *
 * Anthropic reports `input_tokens` as the *uncached* input only, with
 * `cache_read` and `cache_creation` as additional disjoint counters. The cockpit
 * broker's generic `tokensOf` expects `input_tokens` to be the whole prompt and
 * derives `total` as input + output, so this adapter publishes the inclusive
 * prompt count whenever the cache counters are known, and keeps `cached_tokens`
 * as the cache-read subset of it. An OpenAI-shaped `prompt_tokens` already
 * contains its cached tokens and is passed through unchanged.
 */
function normalizeUsage(usage) {
  if (!isObject(usage)) return null;
  const anthropicInput = numberOrNull(usage.input_tokens);
  const promptInput = numberOrNull(usage.prompt_tokens);
  const output = pickNumber(usage, ['output_tokens', 'completion_tokens']);
  const cached = pickNumber(usage, ['cached_tokens', 'cache_read_input_tokens', 'cache_read_tokens']);
  const cacheCreation = pickNumber(usage, [
    'cache_creation_tokens', 'cache_creation_input_tokens', 'cache_write_input_tokens', 'cache_write_tokens',
  ]);
  if (anthropicInput === null && promptInput === null && output === null && cached === null && cacheCreation === null) return null;
  const cacheIsAdditional = anthropicInput !== null || promptInput === null;
  const input = anthropicInput === null
    ? promptInput
    : anthropicInput + (cacheIsAdditional ? (cached ?? 0) + (cacheCreation ?? 0) : 0);
  const total = input === null && output === null ? null : (input ?? 0) + (output ?? 0);
  return {
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    cache_creation_tokens: cacheCreation,
    total_tokens: total,
  };
}

/**
 * Normalize one SDK `SDKRateLimitInfo` into the bounded billing-evidence object the cockpit
 * persists as `providerUsage`. Only the allowlisted metadata leaves the adapter:
 *   `{ status, limitType, usageMode, usedPercent?, resetsAt? }`.
 *
 * `usageMode` is derived ONLY from the explicit `isUsingOverage` / `overageInUse` booleans — a
 * `true` on either is real paid credit use, an explicit `false` on either (with no `true`) is the
 * included allowance, and an omitted pair is unknown. `overageStatus` and
 * `rateLimitType: 'seven_day_overage_included'` describe the included Fable allowance, so they are
 * never read for this decision. The native Claude executable's `rate_limit_event` carries
 * `utilization` as a FRACTION 0..1 of the window (the T9o header data the F4e side multiplies back
 * to account `/usage` percent form); a value above 1 is not this payload shape, so it is omitted
 * rather than guessed. `resetsAt` is epoch SECONDS there, so it is converted to epoch milliseconds
 * for the cockpit clock; an already-millisecond value passes through, and a non-numeric or
 * non-positive value is omitted.
 */
function normalizeProviderUsage(info) {
  if (!isObject(info)) return null;
  const status = typeof info.status === 'string' && RATE_LIMIT_STATUSES.has(info.status) ? info.status : null;
  const limitType = typeof info.rateLimitType === 'string' && RATE_LIMIT_TYPES.has(info.rateLimitType)
    ? info.rateLimitType : null;
  const usingOverage = typeof info.isUsingOverage === 'boolean' ? info.isUsingOverage : null;
  const overageInUse = typeof info.overageInUse === 'boolean' ? info.overageInUse : null;
  const flags = [usingOverage, overageInUse].filter(value => value !== null);
  let usageMode = 'unknown';
  if (flags.includes(true)) usageMode = 'credits';
  else if (flags.includes(false)) usageMode = 'included';
  const usage = { status, limitType, usageMode };
  if (typeof info.utilization === 'number' && Number.isFinite(info.utilization)
    && info.utilization >= 0 && info.utilization <= 1) {
    usage.usedPercent = Math.round(info.utilization * 1000) / 10;
  }
  if (typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0) {
    // Native rate_limit_event resetsAt is epoch seconds; the cockpit clock uses epoch
    // milliseconds. An already-millisecond value (>= 1e12) is left as-is.
    usage.resetsAt = info.resetsAt >= 1e12 ? Math.floor(info.resetsAt) : Math.floor(info.resetsAt * 1000);
  }
  return usage;
}

module.exports = { CREDITS_SUMMARY, RATE_LIMIT_REJECTED, normalizeUsage, normalizeProviderUsage };
