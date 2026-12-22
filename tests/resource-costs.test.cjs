'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { PRICING, deepseekUsage, priceUsage } = require('../src/telemetry/resource-costs.cjs');

const PRICED_MODEL = 'deepseek-v4-flash';
const at = (iso) => Date.parse(iso);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} !== ${expected}`);

function bridgeUsage(overrides = {}) {
  return {
    model: PRICED_MODEL,
    usage: {
      input_tokens: 1000000,
      output_tokens: 100000,
      input_tokens_details: { cached_tokens: 250000 },
      ...overrides.usage,
    },
    ...(overrides.model === undefined ? {} : { model: overrides.model }),
  };
}

test('pricing table exposes the verified USD rate pair', () => {
  assert.equal(PRICING.currency, 'USD');
  assert.equal(PRICING.verifiedAt, '2026-09-10T21:00:00Z');
  assert.deepEqual(PRICING.peak, { cached: 0.006, input: 0.30, output: 1.20 });
  assert.deepEqual(PRICING.offPeak, { cached: 0.003, input: 0.15, output: 0.60 });
});

test('token usage normalization keeps cached out of the total', () => {
  const usage = deepseekUsage(bridgeUsage());
  assert.deepEqual(usage, {
    model: PRICED_MODEL,
    input: 1000000,
    output: 100000,
    cached: 250000,
    uncached: 750000,
    total: 1100000,
  });
});

test('token usage accepts prompt/completion and prompt-cache field variants', () => {
  const usage = deepseekUsage({
    model: 'deepseek-flash',
    usage: {
      prompt_tokens: 500,
      completion_tokens: 25,
      prompt_cache_hit_tokens: 200,
      prompt_cache_miss_tokens: 300,
    },
  });

  assert.deepEqual(usage, {
    model: 'deepseek-flash',
    input: 500,
    output: 25,
    cached: 200,
    uncached: 300,
    total: 525,
  });
});

test('token usage validation rejects malformed counters and models', () => {
  for (const usage of [
    { input_tokens: -1, output_tokens: 1 },
    { input_tokens: 1.5, output_tokens: 1 },
    { input_tokens: '10', output_tokens: 1 },
    { input_tokens: 10, output_tokens: Number.NaN },
    { input_tokens: 10 },
    {},
  ]) {
    assert.equal(deepseekUsage({ model: PRICED_MODEL, usage }), null, JSON.stringify(usage));
  }
  assert.equal(deepseekUsage({ model: 'gpt-5', usage: { input_tokens: 10, output_tokens: 1 } }), null);
  assert.equal(deepseekUsage({ usage: { input_tokens: 10, output_tokens: 1 } }), null);
  assert.equal(deepseekUsage(null), null);
});

test('token usage rejects an inconsistent cache-miss report', () => {
  const inconsistent = {
    model: PRICED_MODEL,
    usage: { input_tokens: 100, output_tokens: 5, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 10 },
  };
  assert.equal(deepseekUsage(inconsistent), null);

  const consistent = {
    model: PRICED_MODEL,
    usage: { input_tokens: 100, output_tokens: 5, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 },
  };
  assert.equal(deepseekUsage(consistent).uncached, 60);
});

test('unreported or impossible cache stays unknown and unpriced', () => {
  const unreported = deepseekUsage({
    model: PRICED_MODEL,
    usage: { input_tokens: 100, output_tokens: 5 },
  });
  assert.equal(unreported.cached, null);
  assert.equal(unreported.uncached, null);
  assert.equal(priceUsage(unreported, at('2026-09-10T02:00:00Z')), null);

  const impossible = deepseekUsage({
    model: PRICED_MODEL,
    usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 500 } },
  });
  assert.equal(impossible.cached, null);
  assert.equal(priceUsage(impossible, at('2026-09-10T02:00:00Z')), null);
});

test('peak boundaries follow Mon-Fri 01-04 and 06-10 UTC', () => {
  const usage = deepseekUsage(bridgeUsage());
  const tier = (iso) => priceUsage(usage, at(iso)).tier;

  assert.equal(tier('2026-09-10T00:59:59Z'), 'offPeak');
  assert.equal(tier('2026-09-10T01:00:00Z'), 'peak');
  assert.equal(tier('2026-09-10T03:59:59Z'), 'peak');
  assert.equal(tier('2026-09-10T04:00:00Z'), 'offPeak');
  assert.equal(tier('2026-09-10T05:59:59Z'), 'offPeak');
  assert.equal(tier('2026-09-10T06:00:00Z'), 'peak');
  assert.equal(tier('2026-09-10T09:59:59Z'), 'peak');
  assert.equal(tier('2026-09-10T10:00:00Z'), 'offPeak');
  assert.equal(tier('2026-09-14T01:00:00Z'), 'peak');
});

test('weekend stays off-peak even inside peak hours', () => {
  const usage = deepseekUsage(bridgeUsage());

  assert.equal(priceUsage(usage, at('2026-09-12T02:00:00Z')).tier, 'offPeak');
  assert.equal(priceUsage(usage, at('2026-09-13T07:00:00Z')).tier, 'offPeak');
});

test('peak and off-peak estimates price cache, uncached input, and output separately', () => {
  const usage = deepseekUsage(bridgeUsage());

  const peak = priceUsage(usage, at('2026-09-10T02:00:00Z'));
  near(peak.usd, (250000 * 0.006 + 750000 * 0.3 + 100000 * 1.2) / 1e6);
  assert.equal(peak.tier, 'peak');
  assert.equal(peak.pricingVerifiedAt, PRICING.verifiedAt);

  const offPeak = priceUsage(usage, at('2026-09-10T05:00:00Z'));
  near(offPeak.usd, (250000 * 0.003 + 750000 * 0.15 + 100000 * 0.6) / 1e6);
  assert.equal(offPeak.tier, 'offPeak');
});

test('unknown models and historical usage stay unpriced', () => {
  const unknownModel = deepseekUsage({
    model: 'deepseek-v4-pro',
    usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 40 } },
  });
  assert.ok(unknownModel);
  assert.equal(priceUsage(unknownModel, at('2026-09-10T02:00:00Z')), null);

  const usage = deepseekUsage(bridgeUsage());
  assert.equal(priceUsage(usage, at('2026-09-09T23:59:59Z')), null);
  assert.equal(priceUsage(usage, at('2026-09-10T00:00:00Z')).tier, 'offPeak');
});

test('pricing requires a complete, consistent normalized record', () => {
  const usage = deepseekUsage(bridgeUsage());
  assert.equal(priceUsage({ ...usage, uncached: null }, at('2026-09-10T02:00:00Z')), null);
  assert.equal(priceUsage({ ...usage, cached: usage.cached + 1 }, at('2026-09-10T02:00:00Z')), null);
  assert.equal(priceUsage({ ...usage, output: -1 }, at('2026-09-10T02:00:00Z')), null);
  assert.equal(priceUsage(usage, Number.NaN), null);
});
