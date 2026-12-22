'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createQuotaPolicy, POLICY } = require('../src/chat/cockpit-policy.cjs');

const T0 = Date.parse('2026-09-10T22:00:00Z');
const RESET = T0 + 3600000;

function clock(start = T0) {
  let value = start;
  return { policy: createQuotaPolicy({ now: () => value }), set: (next) => (value = next) };
}

function codexResources(primaryUsed = 10, overrides = {}) {
  const at = overrides.at ?? T0;
  const reset = overrides.resetsAt ?? RESET;
  return {
    at,
    codex: {
      limits: overrides.noLimit
        ? []
        : [
            {
              id: overrides.id ?? 'codex',
              at,
              primary: { usedPercent: primaryUsed, windowMinutes: 10080, resetsAt: reset },
              secondary: { usedPercent: overrides.secondaryUsed ?? 10, windowMinutes: 300, resetsAt: reset },
            },
          ],
    },
    claude: {
      quota: {
        status: 'observed',
        at,
        windows: {
          five_hour: { usedPercent: 10, resetsAt: reset },
          seven_day: { usedPercent: 10, resetsAt: reset },
        },
      },
    },
  };
}

function claudeResources(fiveHourUsed = 10, overrides = {}) {
  const at = overrides.at ?? T0;
  const reset = overrides.resetsAt ?? RESET;
  return {
    at,
    codex: {
      limits: [
        {
          id: 'codex',
          at,
          primary: { usedPercent: 10, windowMinutes: 10080, resetsAt: reset },
          secondary: { usedPercent: 10, windowMinutes: 300, resetsAt: reset },
        },
      ],
    },
    claude: {
      quota: {
        status: 'observed',
        at,
        windows: {
          five_hour: { usedPercent: fiveHourUsed, resetsAt: reset },
          seven_day: { usedPercent: overrides.sevenDayUsed ?? 10, resetsAt: reset },
        },
      },
    },
  };
}

function auto(policy, resources, overrides = {}) {
  const provider = overrides.provider ?? 'codex';
  return policy.decide({
    mode: 'auto',
    requested: { provider, model: overrides.model ?? (provider === 'claude' ? 'claude-fable-5-1' : 'gpt-6-sol') },
    resources,
    capabilities: overrides.capabilities ?? { dsh: overrides.dsh ?? true },
    allowEdits: overrides.allowEdits ?? true,
    fallbackUsed: overrides.fallbackUsed ?? false,
    ...(overrides.attempt === undefined ? {} : { attempt: overrides.attempt }),
  });
}

/** Both frontier windows in one observation, with independent freshness and reset times. */
function usageResources({ codex = 10, claude = 10, codexAt = T0, claudeAt = T0, codexReset = RESET, claudeReset = RESET } = {}) {
  return {
    at: codexAt,
    codex: {
      limits: [{
        id: 'codex',
        at: codexAt,
        primary: { usedPercent: codex, windowMinutes: 10080, resetsAt: codexReset },
        secondary: { usedPercent: 10, windowMinutes: 300, resetsAt: codexReset },
      }],
    },
    claude: {
      quota: {
        status: 'observed',
        at: claudeAt,
        windows: {
          five_hour: { usedPercent: claude, resetsAt: claudeReset },
          seven_day: { usedPercent: 10, resetsAt: claudeReset },
        },
      },
    },
  };
}

/** Declared frontier and worker capabilities; a shift target must be declared capable. */
const frontiers = (extra = {}) => ({ codex: true, claude: true, dsh: true, ...extra });

test('exports the frozen API and sanitized snapshot metadata', () => {
  const policy = createQuotaPolicy({ now: () => T0 });
  const snapshot = policy.snapshot();
  assert.deepEqual(snapshot.policy, POLICY);
  assert.deepEqual(
    [snapshot.threshold, snapshot.recovery, snapshot.maxAgeMs, snapshot.cooldownMs],
    [85, 75, 300000, 60000],
  );
  assert.equal(snapshot.lastDecision, null);
  assert.deepEqual(Object.keys(auto(policy, codexResources(10))).sort(), [
    'action',
    'allowEdits',
    'evidence',
    'model',
    'provider',
    'reason',
    'retryAt',
  ]);
});

test('manual requests are never remapped', () => {
  const result = createQuotaPolicy({ now: () => T0 }).decide({
    mode: 'manual',
    requested: { provider: 'codex', model: 'gpt-6-sol' },
    resources: codexResources(99),
    capabilities: { dsh: true },
    allowEdits: false,
    fallbackUsed: false,
  });
  assert.deepEqual(result, {
    action: 'dispatch',
    provider: 'codex',
    model: 'gpt-6-sol',
    reason: 'manual',
    evidence: ['request:preserved'],
    retryAt: null,
    allowEdits: false,
  });
});

test('threshold, Codex weekly, secondary 300-minute bucket, and Spark handling', () => {
  const boundary = auto(createQuotaPolicy({ now: () => T0 }), codexResources(85));
  assert.deepEqual([boundary.provider, boundary.model, boundary.reason], ['dsh', 'deepseek-flash', 'quota_pressure']);
  assert.equal(auto(createQuotaPolicy({ now: () => T0 }), codexResources(84)).provider, 'codex');
  const secondary = auto(createQuotaPolicy({ now: () => T0 }), codexResources(10, { secondaryUsed: 86 }));
  assert.equal(secondary.provider, 'dsh');
  assert.match(secondary.evidence.join(' '), /codex\.secondary:valid 86%/);
  const spark = auto(createQuotaPolicy({ now: () => T0 }), codexResources(99, { id: 'codex-spark' }));
  assert.deepEqual([spark.provider, spark.reason], ['codex', 'quota_unknown']);
});

test('Claude five-hour and seven-day windows both participate', () => {
  const fiveHour = auto(createQuotaPolicy({ now: () => T0 }), claudeResources(85), { provider: 'claude' });
  assert.equal(fiveHour.provider, 'dsh');
  const sevenDay = auto(createQuotaPolicy({ now: () => T0 }), claudeResources(10, { sevenDayUsed: 86 }), {
    provider: 'claude',
  });
  assert.equal(sevenDay.provider, 'dsh');
  assert.match(sevenDay.evidence.join(' '), /claude\.seven_day:valid 86%/);
});

test('stale, missing, and reset windows remain unknown rather than zero', () => {
  const runtime = clock(T0);
  runtime.set(T0 + POLICY.maxAgeMs + 1);
  const stale = auto(runtime.policy, codexResources(99));
  const missing = auto(createQuotaPolicy({ now: () => T0 }), codexResources(99, { noLimit: true }));
  const reset = auto(createQuotaPolicy({ now: () => T0 }), codexResources(99, { resetsAt: T0 }));
  for (const result of [stale, missing, reset]) assert.deepEqual([result.provider, result.reason], ['codex', 'quota_unknown']);
});

test('hysteresis and cooldown hold pressure before recovery', () => {
  const runtime = clock(T0);
  assert.equal(auto(runtime.policy, codexResources(86)).provider, 'dsh');
  runtime.set(T0 + 10000);
  assert.equal(auto(runtime.policy, codexResources(80)).provider, 'dsh');
  runtime.set(T0 + 30000);
  const held = auto(runtime.policy, codexResources(50));
  assert.equal(held.provider, 'dsh');
  assert.match(held.evidence.join(' '), /cooldown:pressure-held/);
  runtime.set(T0 + POLICY.cooldownMs + 1);
  const recovered = auto(runtime.policy, codexResources(50));
  assert.deepEqual([recovered.provider, recovered.reason], ['codex', 'quota_recovered']);
});

test('fresh pressure without DSH readiness pauses instead of claiming a live route', () => {
  const result = auto(createQuotaPolicy({ now: () => T0 }), codexResources(90), { dsh: false });
  assert.deepEqual(
    [result.action, result.provider, result.model, result.reason, result.allowEdits],
    ['pause', 'codex', 'gpt-6-sol', 'dsh_unavailable', false],
  );
});

test('classified 429 allows one replay-safe DSH attempt with bounded retry metadata', () => {
  const runtime = clock(T0);
  const first = auto(runtime.policy, codexResources(10), {
    attempt: { httpStatus: 429, quota: true, retryAfterMs: 2000, hasOutput: false, sideEffectsPossible: false },
  });
  assert.deepEqual(
    [first.action, first.provider, first.model, first.allowEdits, first.reason, first.retryAt],
    ['dispatch', 'dsh', 'deepseek-flash', true, 'quota_fallback', T0 + 2000],
  );
  const second = auto(runtime.policy, codexResources(10), {
    fallbackUsed: true,
    attempt: { httpStatus: 429, retryAfterMs: 2000 },
  });
  assert.deepEqual([second.action, second.provider, second.reason, second.retryAt], ['pause', 'codex', 'fallback_exhausted', T0 + 2000]);
  const capped = auto(createQuotaPolicy({ now: () => T0 }), codexResources(10), {
    attempt: { httpStatus: 429, retryAfterMs: Number.MAX_SAFE_INTEGER },
  });
  assert.equal(capped.retryAt, T0 + POLICY.retryCapMs);
  const invalid = auto(createQuotaPolicy({ now: () => T0 }), codexResources(10), {
    attempt: { httpStatus: 429, retryAfterMs: Number.NaN },
  });
  assert.equal(invalid.retryAt, null);
});

test('output, side effects, manual 429, auth, model, and generic errors never fall back', () => {
  for (const attempt of [
    { httpStatus: 429, hasOutput: true, sideEffectsPossible: false },
    { httpStatus: 429, hasOutput: false, sideEffectsPossible: true },
  ]) {
    const result = auto(createQuotaPolicy({ now: () => T0 }), codexResources(10), { attempt });
    assert.deepEqual([result.action, result.reason, result.allowEdits], ['pause', 'review_required', false]);
  }
  const manual = createQuotaPolicy({ now: () => T0 }).decide({
    mode: 'manual',
    requested: { provider: 'codex', model: 'gpt-6-sol' },
    resources: codexResources(10),
    capabilities: { dsh: true },
    allowEdits: true,
    attempt: { httpStatus: 429, quota: true, retryAfterMs: 1000 },
    fallbackUsed: false,
  });
  assert.deepEqual([manual.action, manual.provider, manual.reason, manual.retryAt], ['pause', 'codex', 'quota_exhausted', T0 + 1000]);
  for (const [httpStatus, reason] of [
    [401, 'no_fallback_auth'],
    [400, 'no_fallback_model'],
    [500, 'provider_error'],
  ]) {
    const result = auto(createQuotaPolicy({ now: () => T0 }), codexResources(10), { attempt: { httpStatus } });
    assert.deepEqual([result.action, result.reason], ['pause', reason]);
  }
});

test('unknown/stale quota stays requested and snapshot never carries chat text', () => {
  // Without any prior pressure an inconclusive observation stays on the requested provider.
  const stale = auto(createQuotaPolicy({ now: () => T0 }), codexResources(90, { at: T0 - POLICY.maxAgeMs - 1 }));
  assert.deepEqual([stale.provider, stale.reason], ['codex', 'quota_unknown']);

  const policy = createQuotaPolicy({ now: () => T0 });
  policy.decide({
    mode: 'auto',
    prompt: 'PRIVATE_PROMPT',
    requested: { provider: 'codex', model: 'gpt-6-sol' },
    resources: { ...codexResources(90), privateText: 'SECRET_RESOURCE_TEXT' },
    capabilities: { dsh: false },
    allowEdits: true,
    fallbackUsed: false,
  });
  const snapshot = policy.snapshot();
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_PROMPT|SECRET_RESOURCE_TEXT/);
  assert.equal(snapshot.observations.codex.state, 'pressure');
  assert.equal(snapshot.lastDecision.reason, 'dsh_unavailable');
});

test('usage-adaptive routing shifts Codex 94% to a healthy Claude 69% before DSH, and back', () => {
  const shifted = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 94, claude: 69 }),
    { capabilities: frontiers() });
  assert.deepEqual([shifted.action, shifted.provider, shifted.model, shifted.reason],
    ['dispatch', 'claude', 'claude-fable-5-2', 'quota_shift']);
  assert.match(shifted.evidence.join(' '), /codex\.primary:valid 94%/);
  assert.match(shifted.evidence.join(' '), /shift:claude/);

  const reverse = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 69, claude: 94 }), {
    provider: 'claude', capabilities: frontiers({ models: { codex: 'gpt-6-sol', claude: 'claude-opus-5' } }) });
  assert.deepEqual([reverse.provider, reverse.model, reverse.reason], ['codex', 'gpt-6-sol', 'quota_shift']);

  const both = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 94, claude: 94 }),
    { capabilities: frontiers() });
  assert.deepEqual([both.provider, both.model, both.reason], ['dsh', 'deepseek-flash', 'quota_pressure']);
});

test('stale, expired-reset and undeclared other frontiers are never treated as spare capacity', () => {
  const stale = auto(createQuotaPolicy({ now: () => T0 }),
    usageResources({ codex: 94, claude: 10, claudeAt: T0 - POLICY.maxAgeMs - 1 }), { capabilities: frontiers() });
  assert.deepEqual([stale.provider, stale.reason], ['dsh', 'quota_pressure']);

  const reset = auto(createQuotaPolicy({ now: () => T0 }),
    usageResources({ codex: 94, claude: 10, claudeReset: T0 }), { capabilities: frontiers() });
  assert.deepEqual([reset.provider, reset.reason], ['dsh', 'quota_pressure']);

  const noCli = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 94, claude: 10 }),
    { capabilities: { codex: false, claude: false, dsh: true } });
  assert.deepEqual([noCli.provider, noCli.reason], ['dsh', 'quota_pressure']);

  const nothing = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 94, claude: 10 }),
    { capabilities: { codex: false, claude: false, dsh: false } });
  assert.deepEqual([nothing.action, nothing.reason], ['pause', 'dsh_unavailable']);
});

test('known pressure survives stale, expired-reset and partial evidence until a fresh recovery', () => {
  // A prior 94% that only went stale is not fresh evidence of recovery: pressure is preserved.
  const staleRuntime = clock(T0);
  assert.equal(auto(staleRuntime.policy, usageResources({ codex: 94, claude: 10 }), { capabilities: frontiers() }).provider, 'claude');
  staleRuntime.set(T0 + 10000);
  const stale = auto(staleRuntime.policy, usageResources({ codex: 94, claude: 10, codexAt: T0 - POLICY.maxAgeMs - 1 }),
    { capabilities: frontiers({ claude: false }) });
  assert.deepEqual([stale.action, stale.provider, stale.reason], ['dispatch', 'dsh', 'quota_pressure']);
  assert.match(stale.evidence.join(' '), /codex\.primary:stale/);
  assert.equal(staleRuntime.policy.snapshot().observations.codex.state, 'pressure');

  // An expired reset with no fresh sample is equally inconclusive.
  const resetRuntime = clock(T0);
  assert.equal(auto(resetRuntime.policy, usageResources({ codex: 94, claude: 10 }), { capabilities: frontiers() }).provider, 'claude');
  resetRuntime.set(T0 + 10000);
  const expired = auto(resetRuntime.policy, usageResources({ codex: 94, claude: 10, codexReset: T0 + 10000 }),
    { capabilities: frontiers({ claude: false }) });
  assert.deepEqual([expired.action, expired.provider, expired.reason], ['dispatch', 'dsh', 'quota_pressure']);
  assert.match(expired.evidence.join(' '), /codex\.primary:reset/);
  assert.equal(resetRuntime.policy.snapshot().observations.codex.state, 'pressure');

  // A fresh inactive 0% next to a stale, previously high weekly window is not a healthy frontier.
  const mixedRuntime = clock(T0);
  assert.equal(auto(mixedRuntime.policy, usageResources({ codex: 10, claude: 94 }), { provider: 'claude', capabilities: frontiers() }).provider, 'codex');
  mixedRuntime.set(T0 + 1000);
  const mixed = auto(mixedRuntime.policy, {
    at: T0,
    codex: { limits: [{ id: 'codex', at: T0, primary: { usedPercent: 10, resetsAt: RESET }, secondary: { usedPercent: 10, resetsAt: RESET } }] },
    claude: { quota: { status: 'observed', at: T0, windows: {
      five_hour: { usedPercent: 0, resetsAt: null, at: T0 },
      seven_day: { usedPercent: 94, resetsAt: RESET, at: T0 - POLICY.maxAgeMs - 1 } } } },
  }, { provider: 'claude', capabilities: frontiers() });
  assert.notEqual(mixed.reason, 'quota_recovered');
  assert.deepEqual([mixed.provider, mixed.reason], ['codex', 'quota_shift']);
  assert.match(mixed.evidence.join(' '), /claude\.five_hour:inactive 0%/);
  assert.match(mixed.evidence.join(' '), /claude\.seven_day:stale/);
  assert.equal(mixedRuntime.policy.snapshot().observations.claude.state, 'pressure');

  // Only a full fresh sample below recovery releases it, and only after the pressure cooldown.
  const freshRuntime = clock(T0);
  assert.equal(auto(freshRuntime.policy, usageResources({ codex: 94, claude: 10 })).provider, 'dsh');
  freshRuntime.set(T0 + 10000);
  const held = auto(freshRuntime.policy, usageResources({ codex: 40, claude: 10 }));
  assert.deepEqual([held.provider, held.reason], ['dsh', 'quota_pressure']);
  assert.match(held.evidence.join(' '), /cooldown:pressure-held/);
  freshRuntime.set(T0 + POLICY.cooldownMs + 1);
  const recovered = auto(freshRuntime.policy, usageResources({ codex: 40, claude: 10 }));
  assert.deepEqual([recovered.provider, recovered.reason], ['codex', 'quota_recovered']);
});

test('an inactive Claude window (fresh zero, no reset) is usable without an invented reset', () => {
  const inactive = {
    at: T0,
    codex: { limits: [{ id: 'codex', at: T0, primary: { usedPercent: 94, resetsAt: RESET }, secondary: { usedPercent: 10, resetsAt: RESET } }] },
    claude: { quota: { status: 'observed', at: T0,
      windows: { five_hour: { usedPercent: 0, resetsAt: null }, seven_day: { usedPercent: 0, resetsAt: null } } } },
  };
  const shifted = auto(createQuotaPolicy({ now: () => T0 }), inactive, { capabilities: frontiers() });
  assert.deepEqual([shifted.provider, shifted.model, shifted.reason], ['claude', 'claude-fable-5-2', 'quota_shift']);
  assert.match(shifted.evidence.join(' '), /claude\.five_hour:inactive 0%/);
});

test('a quota rejection cools that frontier down and the next turn avoids it until RetryAfter', () => {
  const runtime = clock(T0);
  const resources = usageResources({ codex: 10, claude: 69 });
  const refused = auto(runtime.policy, resources, { capabilities: frontiers(),
    attempt: { httpStatus: 429, quota: true, retryAfterMs: 120000, hasOutput: false, sideEffectsPossible: false } });
  assert.deepEqual([refused.provider, refused.model, refused.reason, refused.retryAt],
    ['claude', 'claude-fable-5-2', 'quota_shift', T0 + 120000]);

  runtime.set(T0 + 61000);
  const next = auto(runtime.policy, resources, { capabilities: frontiers() });
  assert.deepEqual([next.provider, next.reason], ['claude', 'quota_shift']);
  assert.match(next.evidence.join(' '), /cooldown:codex/);

  runtime.set(T0 + 120001);
  const retried = auto(runtime.policy, resources, { capabilities: frontiers() });
  assert.deepEqual([retried.provider, retried.reason], ['codex', 'quota_recovered']);
});

test('the 429 route walks Codex to Claude to DSH and never replays a provider', () => {
  const runtime = clock(T0);
  const resources = usageResources({ codex: 10, claude: 10 });
  const first = auto(runtime.policy, resources, { capabilities: frontiers(),
    attempt: { httpStatus: 429, hasOutput: false, sideEffectsPossible: false } });
  assert.deepEqual([first.provider, first.reason], ['claude', 'quota_shift']);
  const second = auto(runtime.policy, resources, { provider: 'claude', model: 'claude-fable-5-1',
    capabilities: frontiers(), attempt: { httpStatus: 429, hasOutput: false, sideEffectsPossible: false } });
  assert.deepEqual([second.provider, second.reason], ['dsh', 'quota_fallback']);
  const third = auto(runtime.policy, resources, { provider: 'dsh', model: 'deepseek-flash', capabilities: frontiers(),
    fallbackUsed: true, attempt: { httpStatus: 429, hasOutput: false, sideEffectsPossible: false } });
  assert.deepEqual([third.action, third.reason], ['pause', 'quota_exhausted']);
});

test('partial output, tool side effects, non-quota failures and manual pins never shift', () => {
  for (const attempt of [{ httpStatus: 429, hasOutput: true }, { httpStatus: 429, sideEffectsPossible: true }]) {
    const result = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 10, claude: 69 }),
      { capabilities: frontiers(), attempt });
    assert.deepEqual([result.action, result.provider, result.reason], ['pause', 'codex', 'review_required']);
  }
  const auth = auto(createQuotaPolicy({ now: () => T0 }), usageResources({ codex: 10, claude: 69 }),
    { capabilities: frontiers(), attempt: { httpStatus: 401 } });
  assert.deepEqual([auth.action, auth.reason], ['pause', 'no_fallback_auth']);

  const manual = createQuotaPolicy({ now: () => T0 }).decide({
    mode: 'manual', requested: { provider: 'codex', model: 'gpt-6-sol' },
    resources: usageResources({ codex: 94, claude: 10 }),
    capabilities: frontiers(), allowEdits: false, fallbackUsed: false,
  });
  assert.deepEqual([manual.provider, manual.model, manual.reason], ['codex', 'gpt-6-sol', 'manual']);
});

test('an auto request is re-evaluated each turn instead of sticking to its old route', () => {
  const runtime = clock(T0);
  const pressured = auto(runtime.policy, usageResources({ codex: 94, claude: 69 }), { capabilities: frontiers() });
  assert.deepEqual([pressured.provider, pressured.reason], ['claude', 'quota_shift']);
  runtime.set(T0 + POLICY.cooldownMs + 1);
  const recovered = auto(runtime.policy, usageResources({ codex: 40, claude: 69 }), { capabilities: frontiers() });
  assert.deepEqual([recovered.provider, recovered.reason], ['codex', 'quota_recovered']);
});

/** Fresh, healthy Claude shared quota, for the Codex-focused cases below. */
function claudeHealthy(at = T0, reset = RESET) {
  return {
    quota: {
      status: 'observed',
      at,
      windows: {
        five_hour: { usedPercent: 10, resetsAt: reset },
        seven_day: { usedPercent: 10, resetsAt: reset },
      },
    },
  };
}

test('a live Codex reset releases prior pressure instead of holding a phantom secondary window', () => {
  const runtime = clock(T0);
  assert.equal(auto(runtime.policy, usageResources({ codex: 94, claude: 10 })).provider, 'dsh');

  // The account now reports a fresh weekly primary at 0% with a future reset, and the zero-duration
  // header sentinel for the secondary whose reset (near now) is already in the past.
  const reset = {
    at: T0 + 10000,
    codex: {
      limits: [{
        id: 'codex',
        at: T0 + 10000,
        primary: { usedPercent: 0, windowMinutes: 10080, resetsAt: RESET },
        secondary: { usedPercent: 0, windowMinutes: 0, resetsAt: T0 + 9000 },
      }],
    },
    claude: claudeHealthy(T0 + 10000),
  };
  runtime.set(T0 + 10000);
  const held = auto(runtime.policy, reset);
  assert.deepEqual([held.provider, held.reason], ['dsh', 'quota_pressure']);
  assert.match(held.evidence.join(' '), /cooldown:pressure-held/);

  runtime.set(T0 + POLICY.cooldownMs + 1);
  const released = auto(runtime.policy, reset);
  assert.deepEqual([released.action, released.provider, released.reason], ['dispatch', 'codex', 'quota_recovered']);
  assert.equal(runtime.policy.snapshot().observations.codex.state, 'direct');
});

test('a null secondary is not applicable only behind a present, usable main window', () => {
  const at = T0;
  const codex = (secondary) => ({
    at,
    codex: {
      limits: [{
        id: 'codex',
        at,
        primary: { usedPercent: 12, windowMinutes: 10080, resetsAt: RESET },
        ...(secondary === undefined ? {} : { secondary }),
      }],
    },
    claude: claudeHealthy(),
  });

  const absentSecondary = auto(createQuotaPolicy({ now: () => T0 }), codex(null));
  assert.deepEqual([absentSecondary.action, absentSecondary.provider, absentSecondary.reason], ['dispatch', 'codex', 'quota_recovered']);
  assert.doesNotMatch(absentSecondary.evidence.join(' '), /codex\.secondary/);

  // A stale primary cannot make the absent secondary look applicable: the missing side still holds.
  const stalePrimary = codex(null);
  stalePrimary.codex.limits[0].primary.at = T0 - POLICY.maxAgeMs - 1;
  const heldBack = auto(createQuotaPolicy({ now: () => T0 }), stalePrimary);
  assert.deepEqual([heldBack.provider, heldBack.reason], ['codex', 'quota_unknown']);

  // A present but stale real secondary is inconclusive, never spare capacity.
  const staleSecondary = auto(createQuotaPolicy({ now: () => T0 }),
    codex({ usedPercent: 40, windowMinutes: 300, resetsAt: RESET, at: T0 - POLICY.maxAgeMs - 1 }));
  assert.deepEqual([staleSecondary.provider, staleSecondary.reason], ['codex', 'quota_unknown']);
  assert.match(staleSecondary.evidence.join(' '), /codex\.secondary:stale/);

  // A fresh high secondary is real pressure.
  const highSecondary = auto(createQuotaPolicy({ now: () => T0 }),
    codex({ usedPercent: 86, windowMinutes: 300, resetsAt: RESET, at: T0 }));
  assert.deepEqual([highSecondary.action, highSecondary.provider, highSecondary.reason], ['dispatch', 'dsh', 'quota_pressure']);
  assert.match(highSecondary.evidence.join(' '), /codex\.secondary:valid 86%/);
});

test('a malformed primitive secondary stays unknown and never releases prior pressure', () => {
  const codex = (secondary) => ({
    at: T0,
    codex: {
      limits: [{
        id: 'codex',
        at: T0,
        primary: { usedPercent: 12, windowMinutes: 10080, resetsAt: RESET },
        secondary,
      }],
    },
    claude: claudeHealthy(),
  });

  // A present primitive is not "absent": it must not be read as `secondary: null`.
  for (const bad of ['bad', false, 0]) {
    const result = auto(createQuotaPolicy({ now: () => T0 }), codex(bad));
    assert.deepEqual([result.action, result.provider, result.reason], ['dispatch', 'codex', 'quota_unknown'],
      `secondary ${String(bad)} must stay unknown`);
    assert.match(result.evidence.join(' '), /codex\.secondary:unknown/);
  }

  // Explicit null is still not-applicable behind a usable primary.
  assert.equal(auto(createQuotaPolicy({ now: () => T0 }), codex(null)).reason, 'quota_recovered');

  // And after prior pressure the malformed secondary holds it instead of silently releasing it.
  const runtime = clock(T0);
  assert.equal(auto(runtime.policy, usageResources({ codex: 94, claude: 10 })).provider, 'dsh');
  runtime.set(T0 + POLICY.cooldownMs + 1);
  const malformed = {
    at: T0 + POLICY.cooldownMs + 1,
    codex: {
      limits: [{
        id: 'codex',
        at: T0 + POLICY.cooldownMs + 1,
        primary: { usedPercent: 0, windowMinutes: 10080, resetsAt: RESET },
        secondary: 'bad',
      }],
    },
    claude: claudeHealthy(T0 + POLICY.cooldownMs + 1),
  };
  const held = auto(runtime.policy, malformed);
  assert.deepEqual([held.provider, held.reason], ['dsh', 'quota_pressure']);
  assert.equal(runtime.policy.snapshot().observations.codex.state, 'pressure');
});

/** Claude resources with healthy shared windows plus one explicitly named model bucket. */
function claudeModelResources(name, used) {
  return {
    at: T0,
    codex: {
      limits: [{
        id: 'codex',
        at: T0,
        primary: { usedPercent: 10, windowMinutes: 10080, resetsAt: RESET },
        secondary: { usedPercent: 10, windowMinutes: 300, resetsAt: RESET },
      }],
    },
    claude: {
      quota: {
        status: 'observed',
        at: T0,
        windows: {
          five_hour: { usedPercent: 10, resetsAt: RESET },
          seven_day: { usedPercent: 10, resetsAt: RESET },
          ...(name === null ? {} : { [name]: { usedPercent: used, resetsAt: RESET } }),
        },
      },
    },
  };
}

test('a per-model Claude bucket binds only its own model target', () => {
  // An exhausted Fable bucket excludes the Fable target: the turn shifts to healthy Codex.
  const fableBlocked = auto(createQuotaPolicy({ now: () => T0 }), claudeModelResources('seven_day_fable', 90),
    { provider: 'claude', capabilities: frontiers() });
  assert.deepEqual([fableBlocked.provider, fableBlocked.model, fableBlocked.reason], ['codex', 'gpt-6-astra', 'quota_shift']);
  assert.match(fableBlocked.evidence.join(' '), /claude\.seven_day_fable:valid 90%/);

  // An unrelated exhausted Sonnet bucket never blocks Fable while the shared windows are healthy.
  const sonnetOnly = auto(createQuotaPolicy({ now: () => T0 }), claudeModelResources('seven_day_sonnet', 90),
    { provider: 'claude', capabilities: frontiers() });
  assert.deepEqual([sonnetOnly.provider, sonnetOnly.model, sonnetOnly.reason], ['claude', 'claude-fable-5-1', 'quota_recovered']);
  assert.doesNotMatch(sonnetOnly.evidence.join(' '), /seven_day_sonnet/);

  // A missing Fable window is unknown availability: recorded in telemetry, never a fabricated 0.
  const bare = createQuotaPolicy({ now: () => T0 });
  const absent = auto(bare, claudeModelResources(null, 0), { provider: 'claude', capabilities: frontiers() });
  assert.deepEqual([absent.provider, absent.reason], ['claude', 'quota_recovered']);
  const modelWindows = bare.snapshot().observations.claude.modelWindows;
  assert.deepEqual(modelWindows.map((window) => window.status), ['absent']);
  assert.equal(modelWindows[0].usedPercent, null);
  assert.equal(modelWindows[0].label, 'claude.model.fable');
});

test('Claude model state is scoped: Fable pressure never poisons a later explicit Opus request', () => {
  const runtime = clock(T0);
  const fableBlocked = auto(runtime.policy, claudeModelResources('seven_day_fable', 90),
    { provider: 'claude', model: 'claude-fable-5-1', capabilities: frontiers() });
  assert.deepEqual([fableBlocked.provider, fableBlocked.reason], ['codex', 'quota_shift']);

  // The next turn is an explicit Opus request with no Opus bucket; the shared windows are healthy and
  // Opus never inherits Fable's pressure.
  runtime.set(T0 + 1000);
  const opus = auto(runtime.policy, claudeModelResources('seven_day_fable', 90),
    { provider: 'claude', model: 'claude-opus-5', capabilities: frontiers() });
  assert.deepEqual([opus.provider, opus.model, opus.reason], ['claude', 'claude-opus-5', 'quota_recovered']);
});

test('requested Claude is judged on its own model; the capabilities default sizes only the fallback', () => {
  // An explicit Fable request is judged on Fable even though the capability default is Opus.
  const fableOnOpusFallback = auto(createQuotaPolicy({ now: () => T0 }), claudeModelResources('seven_day_fable', 90),
    { provider: 'claude', model: 'claude-fable-5-1', capabilities: frontiers({ models: { claude: 'claude-opus-5' } }) });
  assert.deepEqual([fableOnOpusFallback.provider, fableOnOpusFallback.reason], ['codex', 'quota_shift']);

  // A pressured Codex falling back to Claude uses the capability default: an exhausted Opus bucket
  // leaves Claude unhealthy and the shift goes to DSH instead.
  const fallback = createQuotaPolicy({ now: () => T0 });
  const pressuredCodex = claudeModelResources('seven_day_opus', 90);
  pressuredCodex.codex.limits[0].primary.usedPercent = 94;
  const fallbackOnOpus = auto(fallback, pressuredCodex,
    { provider: 'codex', capabilities: frontiers({ models: { codex: 'gpt-6-sol', claude: 'claude-opus-5' } }) });
  assert.deepEqual([fallbackOnOpus.action, fallbackOnOpus.provider, fallbackOnOpus.reason], ['dispatch', 'dsh', 'quota_pressure']);
  const observed = fallback.snapshot().observations.claude;
  assert.equal(observed.family, 'opus');
  assert.equal(observed.state, 'pressure');
  assert.match(observed.evaluation.evidence.join(' '), /claude\.seven_day_opus:valid 90%/);
});

test('with both frontiers saturated and no DSH, a read-only auto turn shifts to AGY; an edit turn never does', () => {
  const policy = createQuotaPolicy({ now: () => T0 });
  const saturated = usageResources({ codex: 95, claude: 96 });
  const research = auto(policy, saturated, { capabilities: { codex: true, claude: true, dsh: false, agy: true }, allowEdits: false });
  assert.deepEqual([research.action, research.provider, research.model], ['dispatch', 'agy', 'gemini-4-neon-medium']);
  assert.match(research.evidence.join(' '), /agy:ready/);
  assert.equal(research.allowEdits, false);
  const edit = auto(createQuotaPolicy({ now: () => T0 }), saturated, { capabilities: { codex: true, claude: true, dsh: false, agy: true }, allowEdits: true });
  assert.notEqual(edit.provider, 'agy');
  const none = auto(createQuotaPolicy({ now: () => T0 }), saturated, { capabilities: { codex: true, claude: true, dsh: false, agy: false }, allowEdits: false });
  assert.equal(none.action, 'pause');
});
