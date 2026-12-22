'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeCodexEvent,
  normalizeClaudeMessage,
  normalizeClaudeQuota,
  normalizeClaudeExtraUsage,
  normalizeAgyUsage,
} = require('../src/telemetry/resource-parsers.cjs');

const ISO_AT = '2026-09-10T12:30:00.000Z';
const ISO_AT_MS = Date.parse(ISO_AT);

test('codex: normalizes a full token_count event', () => {
  const record = {
    timestamp: ISO_AT,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 1200,
          cached_input_tokens: 800,
          output_tokens: 340,
          total_tokens: 1540,
        },
      },
      rate_limits: {
        limit_id: 'codex',
        limit_name: 'Codex',
        primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1790000000 },
        secondary: { used_percent: 0, window_minutes: 10080, resets_at: 1790600000 },
      },
    },
  };

  assert.deepEqual(normalizeCodexEvent(record), {
    at: ISO_AT_MS,
    usage: { input: 1200, cached: 800, output: 340, total: 1540 },
    limit: {
      id: 'codex',
      name: 'Codex',
      primary: {
        usedPercent: 12.5,
        remainingPercent: 87.5,
        windowMinutes: 300,
        resetsAt: 1790000000000,
      },
      secondary: {
        usedPercent: 0,
        remainingPercent: 100,
        windowMinutes: 10080,
        resetsAt: 1790600000000,
      },
    },
  });
});

test('codex: accepts epoch-seconds timestamp and preserves zero counters', () => {
  const result = normalizeCodexEvent({
    timestamp: 1790000000,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
        },
      },
    },
  });

  assert.equal(result.at, 1790000000000);
  assert.deepEqual(result.usage, { input: 0, cached: 0, output: 0, total: 0 });
  assert.equal(result.limit, null);
});

test('codex: unknown usage fields stay null and are never treated as zero', () => {
  const result = normalizeCodexEvent({
    timestamp: ISO_AT,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 12 } },
    },
  });

  assert.deepEqual(result.usage, { input: 12, cached: null, output: null, total: null });
});

test('codex: derived total excludes the cached input subset', () => {
  const derived = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 2 } },
    },
  });
  assert.deepEqual(derived.usage, { input: 10, cached: 5, output: 2, total: 12 });

  const withoutCached = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 10, output_tokens: 2 } },
    },
  });
  assert.deepEqual(withoutCached.usage, { input: 10, cached: null, output: 2, total: 12 });
});

test('codex: ignores malformed counters', () => {
  const malformed = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: -1,
          cached_input_tokens: '800',
          output_tokens: Number.NaN,
        },
      },
    },
  });
  assert.equal(malformed.usage, null);
});

test('codex: malformed percentage discards its window only', () => {
  const result = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        limit_name: 'Codex',
        primary: { used_percent: 150, window_minutes: 300, resets_at: 1790000000 },
        secondary: { used_percent: 40.25, window_minutes: 10080, resets_at: 1790600000 },
      },
    },
  });

  assert.deepEqual(result.limit, {
    id: 'codex',
    name: 'Codex',
    primary: null,
    secondary: {
      usedPercent: 40.25,
      remainingPercent: 59.75,
      windowMinutes: 10080,
      resetsAt: 1790600000000,
    },
  });
});

test('codex: unknown window fields stay null instead of zero', () => {
  const result = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 5 } },
    },
  });

  assert.deepEqual(result.limit.primary, {
    usedPercent: 5,
    remainingPercent: 95,
    windowMinutes: null,
    resetsAt: null,
  });
  assert.equal(result.limit.secondary, null);
});

test('codex: non-token_count payload and malformed input are inert', () => {
  assert.deepEqual(normalizeCodexEvent(null), { at: null, usage: null, limit: null });
  assert.deepEqual(
    normalizeCodexEvent({
      timestamp: 'not-a-date',
      type: 'event_msg',
      payload: { type: 'other' },
    }),
    { at: null, usage: null, limit: null },
  );
});

test('codex: requires record.type event_msg but still reads the timestamp', () => {
  const base = {
    timestamp: ISO_AT,
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, total_tokens: 2 } },
      rate_limits: { limit_id: 'codex', primary: { used_percent: 5, window_minutes: 300, resets_at: 1790000000 } },
    },
  };

  assert.deepEqual(normalizeCodexEvent(base), { at: ISO_AT_MS, usage: null, limit: null });
  assert.equal(normalizeCodexEvent({ ...base, type: 'turn_context' }).usage, null);
});

test('codex: normalizes rate_limits payloads with direct or nested limits', () => {
  const direct = normalizeCodexEvent({
    timestamp: ISO_AT,
    type: 'event_msg',
    payload: {
      type: 'rate_limits',
      limit_id: 'codex',
      limit_name: 'Codex',
      primary: { used_percent: 10, window_minutes: 300, resets_at: 1790000000 },
      secondary: { used_percent: 25, window_minutes: 10080, resets_at: 1790600000 },
    },
  });

  assert.deepEqual(direct, {
    at: ISO_AT_MS,
    usage: null,
    limit: {
      id: 'codex',
      name: 'Codex',
      primary: {
        usedPercent: 10,
        remainingPercent: 90,
        windowMinutes: 300,
        resetsAt: 1790000000000,
      },
      secondary: {
        usedPercent: 25,
        remainingPercent: 75,
        windowMinutes: 10080,
        resetsAt: 1790600000000,
      },
    },
  });

  const nested = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'rate_limits',
      rate_limits: { limit_id: 'codex', primary: { used_percent: 1, window_minutes: 60, resets_at: 1790000000 } },
    },
  });
  assert.equal(nested.limit.primary.usedPercent, 1);
  assert.equal(nested.limit.secondary, null);
});

test('codex: fractions are rejected for counters and window minutes', () => {
  const usage = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 12.5, cached_input_tokens: 0, output_tokens: 1 } },
    },
  });
  assert.deepEqual(usage.usage, { input: null, cached: 0, output: 1, total: null });

  const window = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 12.5, window_minutes: 60.5, resets_at: 1790000000 } },
    },
  });
  assert.deepEqual(window.limit.primary, {
    usedPercent: 12.5,
    remainingPercent: 87.5,
    windowMinutes: null,
    resetsAt: 1790000000000,
  });
});

test('codex: non-positive timestamps and resets resolve to null', () => {
  const result = normalizeCodexEvent({
    timestamp: 0,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 5, window_minutes: 60, resets_at: -1 } },
    },
  });

  assert.equal(result.at, null);
  assert.equal(result.limit.primary.resetsAt, null);
  assert.equal(normalizeCodexEvent({ timestamp: ISO_AT, type: 'event_msg', payload: { type: 'token_count' } }).at, ISO_AT_MS);
});

test('claude message: normalizes usage and sums cache buckets into total', () => {
  const result = normalizeClaudeMessage({
    type: 'assistant',
    timestamp: ISO_AT,
    message: {
      id: 'msg_01',
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 60,
      },
    },
  });

  assert.deepEqual(result, {
    id: 'msg_01',
    model: 'claude-sonnet-4-5',
    at: ISO_AT_MS,
    input: 100,
    output: 40,
    cached: 900,
    cacheWrite: 60,
    total: 1100,
  });
});

test('claude message: zero counts are valid', () => {
  const result = normalizeClaudeMessage({
    type: 'assistant',
    timestamp: 1790000000,
    message: {
      id: 'msg_zero',
      model: 'claude-haiku-4-5',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });

  assert.equal(result.at, 1790000000000);
  assert.equal(result.total, 0);
});

test('claude message: nested iteration usage is ignored for accounting', () => {
  const withNested = normalizeClaudeMessage({
    type: 'assistant',
    message: {
      id: 'msg_nested',
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
        iterations: [
          { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 },
          { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 },
        ],
      },
    },
  });

  assert.equal(withNested.total, 16);
  assert.equal(withNested.input, 10);
  assert.equal(withNested.cached, 3);
});

test('claude message: missing identity returns null (caller dedups on id)', () => {
  const base = {
    type: 'assistant',
    message: {
      id: 'msg_01',
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 1,
      },
    },
  };

  assert.equal(normalizeClaudeMessage({ ...base, type: 'user' }), null);
  assert.equal(normalizeClaudeMessage({ ...base, message: { ...base.message, id: undefined } }), null);
  assert.equal(normalizeClaudeMessage({ ...base, message: { ...base.message, model: '' } }), null);
  assert.equal(normalizeClaudeMessage(null), null);
});

test('claude message: invalid counters return null while bad timestamp only nulls at', () => {
  const base = {
    type: 'assistant',
    timestamp: 'nope',
    message: {
      id: 'msg_01',
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 1,
      },
    },
  };

  for (const bad of [-1, 1.5, '1', Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
    assert.equal(
      normalizeClaudeMessage({
        ...base,
        message: { ...base.message, usage: { ...base.message.usage, input_tokens: bad } },
      }),
      null,
      `expected ${String(bad)} to be rejected`,
    );
  }

  const result = normalizeClaudeMessage(base);
  assert.equal(result.at, null);
  assert.equal(result.total, 4);
});

test('claude message: non-positive timestamp nulls only at', () => {
  const result = normalizeClaudeMessage({
    type: 'assistant',
    timestamp: 0,
    message: {
      id: 'msg_01',
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 4,
      },
    },
  });

  assert.equal(result.at, null);
  assert.equal(result.total, 10);
});

test('claude quota: normalizes valid windows and nulls unknown ones', () => {
  const result = normalizeClaudeQuota(
    {
      five_hour: { utilization: 12.5, resets_at: ISO_AT },
      seven_day: { utilization: 0, resets_at: '2026-09-17T12:30:00.000Z' },
      seven_day_sonnet: { utilization: 99, resets_at: '2026-09-17T12:30:00.000Z' },
    },
    ISO_AT_MS,
  );

  assert.deepEqual(result, {
    five_hour: { usedPercent: 12.5, remainingPercent: 87.5, resetsAt: ISO_AT_MS },
    seven_day: {
      usedPercent: 0,
      remainingPercent: 100,
      resetsAt: Date.parse('2026-09-17T12:30:00.000Z'),
    },
    seven_day_sonnet: {
      usedPercent: 99,
      remainingPercent: 1,
      resetsAt: Date.parse('2026-09-17T12:30:00.000Z'),
    },
  });
});

test('claude quota: invalid or missing windows stay null', () => {
  const result = normalizeClaudeQuota({
    five_hour: { utilization: -1, resets_at: ISO_AT },
    seven_day: { utilization: '50', resets_at: ISO_AT },
    seven_day_sonnet: { utilization: 101, resets_at: ISO_AT },
  });

  assert.deepEqual(result, { five_hour: null, seven_day: null, seven_day_sonnet: null });
  assert.deepEqual(normalizeClaudeQuota(null), {
    five_hour: null,
    seven_day: null,
    seven_day_sonnet: null,
  });
});

test('claude quota: accepts used_percentage with Unix-seconds resets', () => {
  const result = normalizeClaudeQuota({
    five_hour: { used_percentage: 12.5, resets_at: 1790000000 },
    seven_day: { used_percentage: 0, resets_at: 1790600000 },
  });

  assert.deepEqual(result, {
    five_hour: { usedPercent: 12.5, remainingPercent: 87.5, resetsAt: 1790000000000 },
    seven_day: { usedPercent: 0, remainingPercent: 100, resetsAt: 1790600000000 },
    seven_day_sonnet: null,
  });
});

test('claude quota: utilization wins over used_percentage when both exist', () => {
  const result = normalizeClaudeQuota({
    five_hour: { utilization: 20, used_percentage: 80, resets_at: 1790000000 },
  });

  assert.equal(result.five_hour.usedPercent, 20);
  assert.equal(result.five_hour.remainingPercent, 80);
});

test('claude quota: unknown resets_at stays null instead of defaulting to now', () => {
  const result = normalizeClaudeQuota(
    { five_hour: { utilization: 25, resets_at: 'not-a-date' } },
    ISO_AT_MS,
  );

  assert.deepEqual(result.five_hour, {
    usedPercent: 25,
    remainingPercent: 75,
    resetsAt: null,
  });
});

test('parsers are pure and do not mutate their inputs', () => {
  const codex = {
    timestamp: ISO_AT,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 1, cached_input_tokens: 2, output_tokens: 3, total_tokens: 6 } },
      rate_limits: { limit_id: 'codex', primary: { used_percent: 1, window_minutes: 60, resets_at: 1790000000 } },
    },
  };
  const claude = {
    type: 'assistant',
    timestamp: ISO_AT,
    message: {
      id: 'msg_01',
      model: 'claude-sonnet-4-5',
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
    },
  };
  const quota = { five_hour: { utilization: 10, resets_at: ISO_AT } };

  const codexSnapshot = structuredClone(codex);
  const claudeSnapshot = structuredClone(claude);
  const quotaSnapshot = structuredClone(quota);

  normalizeCodexEvent(codex);
  normalizeClaudeMessage(claude);
  normalizeClaudeQuota(quota, ISO_AT_MS);

  assert.deepEqual(codex, codexSnapshot);
  assert.deepEqual(claude, claudeSnapshot);
  assert.deepEqual(quota, quotaSnapshot);
});

test('codex: accepts camelCase account-snapshot window and limit keys', () => {
  const result = normalizeCodexEvent({
    timestamp: ISO_AT,
    type: 'event_msg',
    payload: {
      type: 'rate_limits',
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1790000000 },
      secondary: { usedPercent: 40, windowMinutes: 300, resetsAt: 1790600000 },
    },
  });

  assert.deepEqual(result.limit, {
    id: 'codex',
    name: 'Codex',
    primary: { usedPercent: 1, remainingPercent: 99, windowMinutes: 10080, resetsAt: 1790000000000 },
    secondary: { usedPercent: 40, remainingPercent: 60, windowMinutes: 300, resetsAt: 1790600000000 },
  });
});

test('codex: drops the zero-duration header sentinel but keeps a malformed zero-minute reading', () => {
  const at = 1790000000;
  const sentinel = normalizeCodexEvent({
    timestamp: ISO_AT,
    type: 'event_msg',
    payload: {
      type: 'rate_limits',
      limit_id: 'codex',
      primary: { used_percent: 0, window_minutes: 10080, resets_at: at + 604800 },
      secondary: { used_percent: 0, window_minutes: 0, resets_at: at + 60 },
    },
  });
  assert.deepEqual(sentinel.limit.primary, {
    usedPercent: 0,
    remainingPercent: 100,
    windowMinutes: 10080,
    resetsAt: (at + 604800) * 1000,
  });
  assert.equal(sentinel.limit.secondary, null);

  // A zero-minute window carrying a real reading is not the sentinel and is never silently dropped.
  const malformed = normalizeCodexEvent({
    type: 'event_msg',
    payload: { type: 'rate_limits', primary: { used_percent: 40, window_minutes: 0, resets_at: at } },
  });
  assert.deepEqual(malformed.limit.primary, {
    usedPercent: 40,
    remainingPercent: 60,
    windowMinutes: 0,
    resetsAt: at * 1000,
  });
});

test('claude quota: preserves every explicitly named numeric window', () => {
  const result = normalizeClaudeQuota({
    five_hour: { utilization: 10, resets_at: 1790000000 },
    seven_day: { utilization: 20, resets_at: 1790000000 },
    seven_day_sonnet: { utilization: 30, resets_at: 1790000000 },
    seven_day_opus: { utilization: 40, resets_at: 1790000000 },
    seven_day_fable: { utilization: 50, resets_at: 1790000000 },
    extra_usage: { utilization: 60, resets_at: 1790000000 },
    status: 'ok',
  });

  assert.equal(result.five_hour.usedPercent, 10);
  assert.equal(result.seven_day.usedPercent, 20);
  assert.equal(result.seven_day_sonnet.usedPercent, 30);
  assert.equal(result.seven_day_opus.usedPercent, 40);
  assert.equal(result.seven_day_fable.usedPercent, 50);
  // Non-window keys are never read as windows, and nothing is inferred beyond what the payload names.
  assert.equal(result.extra_usage, undefined);
  assert.equal(result.status, undefined);
  assert.deepEqual(
    Object.keys(result).sort(),
    ['five_hour', 'seven_day', 'seven_day_fable', 'seven_day_opus', 'seven_day_sonnet'],
  );
});

test('claude quota: maps SDK model_scoped buckets onto named windows and keeps the label', () => {
  const result = normalizeClaudeQuota({
    five_hour: { utilization: 10, resets_at: 1790000000 },
    seven_day: { utilization: 20, resets_at: 1790000000 },
    model_scoped: [
      { display_name: 'Fable', utilization: 55, resets_at: 1790000000 },
      { display_name: 'Opus', utilization: 5, resets_at: 1790000000 },
      { display_name: 'Sonnet', utilization: 30, resets_at: 1790000000 },
      { display_name: '', utilization: 90, resets_at: 1790000000 },
      { display_name: 'Ghost', utilization: 'nope', resets_at: 1790000000 },
    ],
  });

  assert.deepEqual(result.seven_day_fable, {
    usedPercent: 55,
    remainingPercent: 45,
    resetsAt: 1790000000000,
    label: 'Fable',
  });
  assert.equal(result.seven_day_opus.usedPercent, 5);
  assert.equal(result.seven_day_sonnet.usedPercent, 30, 'the named key shape is preserved');
  // Malformed entries never fabricate a bucket.
  assert.equal(result.seven_day_ghost, undefined);
  assert.equal(result.model_scoped, undefined);
});

test('claude quota: never fabricates a model window the payload does not name', () => {
  const result = normalizeClaudeQuota({ five_hour: { utilization: 10, resets_at: 1790000000 } });
  assert.equal(result.seven_day_fable, undefined);
  assert.equal(result.seven_day_opus, undefined);
});

test('claude quota: normalizes the raw weekly_scoped limits shape only for model scopes', () => {
  const result = normalizeClaudeQuota({
    five_hour: { utilization: 10, resets_at: 1790000000 },
    limits: [
      { kind: 'weekly_scoped', scope: { model: { display_name: 'Fable' } }, percent: 61, resets_at: 1790600000 },
      { kind: 'weekly_scoped', scope: { model: { display_name: 'Opus' } }, percent: 5, resets_at: '2026-09-17T12:30:00.000Z' },
      // An unrelated global scope has no model label and must be ignored, whatever its order.
      { kind: 'weekly_scoped', scope: { global: {} }, percent: 90, resets_at: 1790600000 },
      { kind: 'weekly_scoped', scope: { model: { display_name: 42 } }, percent: 90, resets_at: 1790600000 },
      { kind: 'monthly', scope: { model: { display_name: 'Fable' } }, percent: 90, resets_at: 1790600000 },
      { kind: 'weekly_scoped', scope: { model: { display_name: 'Ghost' } }, percent: 'nope', resets_at: 1790600000 },
      'not-an-object',
    ],
  });

  assert.deepEqual(result.seven_day_fable, {
    usedPercent: 61,
    remainingPercent: 39,
    resetsAt: 1790600000000,
    label: 'Fable',
  });
  assert.equal(result.seven_day_opus.usedPercent, 5);
  assert.equal(result.seven_day_opus.resetsAt, Date.parse('2026-09-17T12:30:00.000Z'));
  // A malformed percent never fabricates a bucket, and the raw array is never surfaced as a window.
  assert.equal(result.seven_day_ghost, undefined);
  assert.equal(result.limits, undefined);
});

test('claude quota: seven_day_overage_included is never surfaced as a quota window', () => {
  const result = normalizeClaudeQuota({
    seven_day: { utilization: 10, resets_at: 1790000000 },
    seven_day_overage_included: { utilization: 90, resets_at: 1790000000 },
  });
  assert.equal(result.seven_day.usedPercent, 10);
  assert.equal(result.seven_day_overage_included, undefined);
});

test('claude extra_usage: normalized separately, currency allowlisted, no overage inference', () => {
  const extra = normalizeClaudeExtraUsage({
    is_enabled: true,
    monthly_limit: 5000,
    used_credits: 1200,
    utilization: 24,
    currency: 'usd',
  });
  assert.deepEqual(extra, { isEnabled: true, utilization: 24, usedCredits: 1200, monthlyLimit: 5000, currency: 'USD' });
  assert.deepEqual(Object.keys(extra).sort(), ['currency', 'isEnabled', 'monthlyLimit', 'usedCredits', 'utilization']);

  assert.equal(normalizeClaudeExtraUsage({ is_enabled: false }).isEnabled, false);
  assert.equal(normalizeClaudeExtraUsage({ is_enabled: true, currency: 'dollars' }).currency, null);
  assert.equal(normalizeClaudeExtraUsage({ currency: 'us' }), null, 'a bare malformed currency is not metadata');
  // Malformed / absent metadata stays unknown rather than a zero-credit or overage claim.
  assert.equal(normalizeClaudeExtraUsage(null), null);
  assert.equal(normalizeClaudeExtraUsage({}), null);
  assert.equal(normalizeClaudeExtraUsage({ monthly_limit: '5000' }), null, 'a malformed-only payload is unknown');
});

test('codex: camelCase percentages still reject values outside 0..100', () => {
  const result = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'rate_limits',
      limitId: 'codex',
      primary: { usedPercent: 101, windowDurationMins: 10080, resetsAt: 1790000000 },
      secondary: { usedPercent: -1, windowDurationMins: 300, resetsAt: 1790000000 },
    },
  });

  assert.equal(result.limit.primary, null);
  assert.equal(result.limit.secondary, null);
});

test('agy: preserves reported total without adding cache', () => {
  const result = normalizeAgyUsage({
    conversation_id: 'agy-1',
    status: 'SUCCESS',
    duration_seconds: 12.5,
    usage: {
      input_tokens: 63808,
      output_tokens: 3640,
      cache_read_tokens: 134296,
      total_tokens: 67448,
    },
  });

  assert.deepEqual(result, {
    id: 'agy-1',
    input: 63808,
    output: 3640,
    cached: 134296,
    thinking: null,
    total: 67448,
    durationSeconds: 12.5,
  });
  assert.notEqual(result.total, 63808 + 134296 + 3640);
});

test('agy: unreported cache and thinking stay null, missing total derives input+output', () => {
  const result = normalizeAgyUsage({
    conversation_id: 'agy-2',
    status: 'SUCCESS',
    usage: { input_tokens: 10, output_tokens: 4 },
  });

  assert.deepEqual(result, {
    id: 'agy-2',
    input: 10,
    output: 4,
    cached: null,
    thinking: null,
    total: 14,
    durationSeconds: null,
  });
});

test('agy: rejects non-success, missing identity, and invalid counters', () => {
  const base = {
    conversation_id: 'agy-3',
    status: 'SUCCESS',
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };

  assert.equal(normalizeAgyUsage({ ...base, status: 'FAILED' }), null);
  assert.equal(normalizeAgyUsage({ ...base, conversation_id: '' }), null);
  assert.equal(normalizeAgyUsage({ ...base, usage: { input_tokens: 1.5, output_tokens: 1 } }), null);
  assert.equal(normalizeAgyUsage({ ...base, usage: { input_tokens: -1, output_tokens: 1 } }), null);
  assert.equal(normalizeAgyUsage({ ...base, usage: { output_tokens: 1 } }), null);
});

test('agy: invalid cache counter becomes null instead of zero', () => {
  const result = normalizeAgyUsage({
    conversation_id: 'agy-4',
    status: 'SUCCESS',
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7, cache_read_tokens: '134296' },
  });

  assert.equal(result.cached, null);
});
