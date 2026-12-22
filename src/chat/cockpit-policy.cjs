'use strict';

// Pure cockpit job-dispatcher quota policy. No I/O and no normal proxy routing.
const POLICY = Object.freeze({ threshold: 85, recovery: 75, maxAgeMs: 300000, cooldownMs: 60000,
  quotaCooldownMs: 60000, retryCapMs: 3600000 });
const DSH = Object.freeze({ provider: 'dsh', model: 'deepseek-flash' });
// The research agent is the last resort for a read-only turn when both frontiers and DSH are
// out: it cannot edit, so it is never a target for an edit turn.
const { AGY_MODEL, CLAUDE } = require('./cockpit-models.cjs');
const AGY = Object.freeze({ provider: 'agy', model: AGY_MODEL });
const PRIMARY = new Set(['codex', 'claude']);
// The fallback model each frontier is dispatched with. The chat runtime passes the CATALOG default
// in `capabilities.models`; these are the pure module's own defaults for any other caller.
const FRONTIER_MODELS = Object.freeze({ codex: 'gpt-6-astra', claude: CLAUDE.fable });
const otherPrimary = (key) => (key === 'codex' ? 'claude' : key === 'claude' ? 'codex' : null);

const object = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null);
const list = (value) => (Array.isArray(value) ? value : object(value) ? Object.values(value) : []);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value : null);
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const percent = (value) => {
  const valueNumber = number(value);
  return valueNumber !== null && valueNumber >= 0 && valueNumber <= 100 ? valueNumber : null;
};
const epoch = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const millis = Math.abs(value) < 1e12 ? value * 1000 : value;
    return millis > 0 ? Math.round(millis) : null;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(value.trim())) return epoch(Number(value));
  const millis = Date.parse(value);
  return Number.isFinite(millis) && millis > 0 ? millis : null;
};
const keyOf = (provider) => {
  const value = text(provider)?.toLowerCase();
  if (value === 'codex' || value === 'openai') return 'codex';
  if (value === 'claude' || value === 'anthropic') return 'claude';
  if (value === 'dsh' || value === 'deepseek') return 'dsh';
  return null;
};
const retryAt = (retryAfterMs, now) => {
  const value = number(retryAfterMs);
  return value === null || value < 0 ? null : now + Math.min(Math.round(value), POLICY.retryCapMs);
};

function windowView(raw, fallbackAt, now, label) {
  const window = object(raw);
  if (window === null) return { label, status: 'unknown', valid: false, usedPercent: null, resetsAt: null, at: null };
  const usedPercent = percent(window.usedPercent ?? window.used_percent ?? window.used_percentage ?? window.utilization);
  const reset = epoch(window.resetsAt ?? window.resets_at);
  const at = epoch(window.at ?? fallbackAt);
  const minutes = number(window.windowMinutes ?? window.window_minutes ?? window.windowDurationMins);
  const fresh = at !== null && at <= now && now - at <= POLICY.maxAgeMs;
  let status = 'valid';
  // An explicit zero-duration bucket (0% used over a 0-minute window) is the header sentinel the
  // provider emits for a bucket it does not publish. It stays inactive whatever its reset says, so
  // an already-expired reset never turns it into a limiting window that holds prior pressure.
  if (usedPercent === 0 && minutes === 0) status = 'inactive';
  else if (reset !== null && reset <= now) status = 'reset';
  else if (!fresh) status = 'stale';
  else if (usedPercent === null) status = 'unknown';
  // A fresh zero with no reset is an inactive window: real evidence of low usage that still counts,
  // without the module inventing a reset time it was never given.
  else if (reset === null) status = usedPercent === 0 ? 'inactive' : 'unknown';
  return { label, status, valid: status === 'valid' || status === 'inactive', usedPercent, resetsAt: reset, at, windowMinutes: minutes };
}

function codexWindows(resources, now) {
  const codex = object(resources?.codex);
  if (codex === null) return [];
  const limits = list(codex.limits);
  const main =
    limits.find((limit) => {
      const row = object(limit);
      return row !== null && text(row.id ?? row.limitId ?? row.limit_id) === 'codex';
    }) ?? (limits.length === 0 ? codex : null);
  if (main === null) return [];
  const at = epoch(main.at ?? codex.at ?? resources.at);
  const primary = windowView(main.primary, at, now, 'codex.primary');
  // A present, authoritative, usable main window makes an absent secondary (`secondary: null`, as the
  // account response reports) "not applicable" rather than a phantom limiting window that would hold
  // prior pressure forever. Only an explicitly absent/null field qualifies: a malformed primitive
  // (`secondary: 'bad'`, `false`, `0`) is present-but-unusable evidence and must stay unknown, never
  // be read as "no such bucket" and silently release pressure.
  const secondaryAbsent = main.secondary === null || main.secondary === undefined;
  if (primary.status === 'valid' && secondaryAbsent) return [primary];
  return [primary, windowView(main.secondary, at, now, 'codex.secondary')];
}

// A `seven_day_<model>` (or `five_hour_<model>`) bucket names one model family explicitly.
const CLAUDE_MODEL_WINDOW = /^(?:five_hour|seven_day)_([a-z0-9]+(?:_[a-z0-9]+)*)$/;
const claudeWindowFamily = (key) => {
  if (typeof key !== 'string') return null;
  const match = key.match(CLAUDE_MODEL_WINDOW);
  return match ? match[1] : null;
};
// The model family a target belongs to, read straight from its own id (fable/opus/sonnet/haiku...).
const claudeModelFamily = (model) => {
  const value = text(model)?.toLowerCase();
  if (value === null) return null;
  return value.split(/[-_/]+/).find((part) => part !== 'claude' && /^[a-z][a-z0-9]*$/.test(part)) ?? null;
};

function claudeWindows(resources, now, family) {
  const claude = object(resources?.claude);
  if (claude === null) return { windows: [], modelWindows: [] };
  const quota = object(claude.quota) ?? claude;
  const source = object(quota.windows) ?? quota;
  const at = epoch(quota.at ?? claude.at ?? resources.at);
  const windows = [
    windowView(source.five_hour, at, now, 'claude.five_hour'),
    windowView(source.seven_day, at, now, 'claude.seven_day'),
  ];
  // Evaluate the shared buckets plus the target model's own explicitly named bucket(s). A model
  // window is only read when the payload actually names it, so a Fable target never invents a 0%
  // Fable window the account never published, and an unrelated exhausted bucket never blocks it.
  const modelWindows = [];
  for (const key of Object.keys(source)) {
    if (claudeWindowFamily(key) !== family) continue;
    const view = windowView(source[key], at, now, `claude.${key}`);
    modelWindows.push(view);
    windows.push(view);
  }
  // Telemetry keeps the target model's availability even when no bucket was published: an absent
  // window stays unknown, never a fabricated 0 that would read as full headroom.
  if (family !== null && modelWindows.length === 0) {
    modelWindows.push({ label: `claude.model.${family}`, status: 'absent', valid: false, usedPercent: null, resetsAt: null, at: null });
  }
  return { windows, modelWindows };
}

const evidence = (window) => `${window.label}:${window.status}${window.usedPercent === null ? '' : ` ${window.usedPercent}%`}`;

function evaluate(windows) {
  const valid = windows.filter((window) => window.valid);
  const pressure = valid.filter((window) => window.usedPercent >= POLICY.threshold);
  if (pressure.length > 0) return { kind: 'pressure', candidate: 'pressure', evidence: pressure.map(evidence) };
  // Recovery requires a fresh sample from every window. A window that is stale, reset or unknown is
  // inconclusive: it never releases known pressure and never counts as spare capacity, so a fresh
  // inactive window cannot mask a previously high limiting window that went stale.
  if (windows.length === 0 || !windows.every((window) => window.valid)) {
    return { kind: 'unknown', candidate: 'hold', evidence: windows.map(evidence) };
  }
  const recovered = valid.every((window) => window.usedPercent <= POLICY.recovery);
  return { kind: recovered ? 'recovered' : 'hysteresis', candidate: recovered ? 'release' : 'hold', evidence: valid.map(evidence) };
}

function initialState() {
  return { state: 'direct', pressureSince: null, changedAt: 0, evaluation: null };
}

function advance(state, evaluation, now) {
  state.evaluation = evaluation;
  if (evaluation.candidate === 'pressure') {
    if (state.state !== 'pressure') state.changedAt = now;
    state.state = 'pressure';
    state.pressureSince ??= now;
  } else if (evaluation.candidate === 'release') {
    const held =
      evaluation.kind === 'recovered' &&
      state.state === 'pressure' &&
      now - (state.pressureSince ?? state.changedAt) < POLICY.cooldownMs;
    if (held) state.evaluation = { ...evaluation, evidence: [...evaluation.evidence, 'cooldown:pressure-held'] };
    else {
      state.state = 'direct';
      state.pressureSince = null;
      state.changedAt = now;
    }
  }
  return state.state;
}

const clone = (value) => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)));
const decision = (action, provider, model, reason, evidenceList, allowEdits, retry = null) => ({
  action,
  provider,
  model,
  reason,
  evidence: evidenceList,
  retryAt: retry,
  allowEdits,
});

function createQuotaPolicy(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : options.now ?? Date.now;
  const states = { codex: initialState() };
  // Claude frontier health is scoped by model family: a Fable per-model bucket must not put a later
  // explicit Opus request under pressure. The state map is keyed by the family token the target model
  // itself names (or 'shared' when the model names no family).
  const claudeStates = new Map();
  const claudeStateFor = (family) => {
    const key = family ?? 'shared';
    let state = claudeStates.get(key);
    if (state === undefined) {
      state = initialState();
      claudeStates.set(key, state);
    }
    return state;
  };
  // A frontier that reported a quota rejection is avoided until its own bounded cooldown expires,
  // so a later turn never walks straight back into a provider that just refused it.
  const cooldowns = { codex: 0, claude: 0 };
  let observations = { codex: null, claude: null, dsh: null };
  let lastDecision = null;
  const now = () => number(typeof clock === 'function' ? clock() : clock) ?? Date.now();

  function decide(input = {}) {
    const at = now();
    const request = object(input.requested) ?? {};
    const provider = text(request.provider);
    const model = text(request.model);
    const mode = input.mode === 'manual' ? 'manual' : 'auto';
    const allowEdits = input.allowEdits === true;
    const capabilities = object(input.capabilities) ?? {};
    const attempt = object(input.attempt);
    const providerKey = keyOf(provider);
    const resources = object(input.resources);
    const frontierModel = (key) => text(capabilities.models?.[key]) ?? FRONTIER_MODELS[key] ?? null;
    // The model Claude would actually run this decision with: the requested model for a Claude
    // request (an explicit Opus request is judged on Opus, not the fallback), otherwise the fallback
    // model Claude would be shifted to. Shared plus that family's explicit buckets are evaluated.
    const claudeTargetModel = providerKey === 'claude' && model !== null ? model : frontierModel('claude');
    const claudeFamilyToken = claudeModelFamily(claudeTargetModel);
    const codex = { windows: codexWindows(resources, at) };
    const claude = claudeWindows(resources, at, claudeFamilyToken);
    claude.family = claudeFamilyToken;
    codex.evaluation = evaluate(codex.windows);
    claude.evaluation = evaluate(claude.windows);
    codex.state = advance(states.codex, codex.evaluation, at);
    const claudeState = claudeStateFor(claudeFamilyToken);
    claude.state = advance(claudeState, claude.evaluation, at);
    codex.evaluation = states.codex.evaluation;
    claude.evaluation = claudeState.evaluation;
    observations = { at: epoch(resources?.at), codex, claude, dsh: { ready: capabilities.dsh === true, at } };

    const finish = (result) => {
      lastDecision = { at, mode, ...result };
      return result;
    };
    const inCooldown = (key) => key !== null && at < (number(cooldowns[key]) ?? 0);
    // The frontier state for a shift target: 'claude' here is the family Claude would be dispatched
    // with (the fallback when shifting off Codex), never an unrelated model's state.
    const frontierState = (key) => (key === 'claude' ? claudeState : states[key]);
    // A frontier is a healthy shift target only with fresh, trustworthy evidence that it is under the
    // pressure threshold and a model to dispatch it with; unknown or stale data is never spare capacity.
    const frontierReady = (key) => key !== null && capabilities[key] === true && !inCooldown(key)
      && frontierState(key).state !== 'pressure' && frontierState(key).evaluation.kind !== 'unknown'
      && frontierModel(key) !== null;
    // Prefer a healthy other frontier over the worker. Returns null when neither a frontier nor a
    // ready worker exists, so the caller owns the pause reason it already published.
    const shift = (evidenceList, workerReason) => {
      const altKey = otherPrimary(providerKey);
      if (frontierReady(altKey)) {
        return decision('dispatch', altKey, frontierModel(altKey), 'quota_shift',
          [...evidenceList, `shift:${altKey}`, ...frontierState(altKey).evaluation.evidence], allowEdits);
      }
      if (capabilities.dsh === true) {
        return decision('dispatch', DSH.provider, DSH.model, workerReason, [...evidenceList, 'dsh:ready'], allowEdits);
      }
      if (capabilities.agy === true && allowEdits !== true) {
        return decision('dispatch', AGY.provider, AGY.model, workerReason, [...evidenceList, 'agy:ready'], false);
      }
      return null;
    };
    if (provider === null || model === null) return finish(decision('pause', provider, model, 'invalid_request', ['request:invalid'], false));
    if (attempt !== null && (attempt.hasOutput === true || attempt.sideEffectsPossible === true)) {
      return finish(decision('pause', provider, model, 'review_required', ['attempt:output-or-side-effects'], false));
    }

    const status = number(attempt?.httpStatus);
    if (attempt !== null && (status === 429 || attempt.quota === true)) {
      const retry = retryAt(attempt.retryAfterMs, at);
      const evidenceList = [status === 429 ? 'httpStatus:429' : 'quota:true'];
      if (retry !== null) evidenceList.push(`retryAt:${retry}`);
      if (providerKey !== null && PRIMARY.has(providerKey)) {
        cooldowns[providerKey] = Math.max(number(cooldowns[providerKey]) ?? 0, retry ?? at + POLICY.quotaCooldownMs);
      }
      if (mode === 'manual' || !PRIMARY.has(providerKey)) {
        return finish(decision('pause', provider, model, 'quota_exhausted', evidenceList, false, retry));
      }
      if (input.fallbackUsed === true) {
        return finish(decision('pause', provider, model, 'fallback_exhausted', evidenceList, false, retry));
      }
      const shifted = shift(evidenceList, 'quota_fallback');
      // The retry metadata survives a shift so the caller still sees the provider's own RetryAfter.
      if (shifted !== null) return finish(retry === null ? shifted : { ...shifted, retryAt: retry });
      return finish(decision('pause', provider, model, 'dsh_unavailable', evidenceList, false, retry));
    }
    if (attempt !== null && status !== null) {
      const reason =
        status === 401 || status === 403 ? 'no_fallback_auth' : status === 400 || status === 404 || status === 422 ? 'no_fallback_model' : 'provider_error';
      return finish(decision('pause', provider, model, reason, [`httpStatus:${status}`], false));
    }
    if (mode === 'manual' || !PRIMARY.has(providerKey)) {
      return finish(decision('dispatch', provider, model, mode === 'manual' ? 'manual' : 'requested_provider', ['request:preserved'], allowEdits));
    }
    const observed = observations[providerKey];
    if (observed.state === 'pressure' || inCooldown(providerKey)) {
      const pressured = observed.state === 'pressure';
      const evidenceList = pressured ? observed.evaluation.evidence
        : [...observed.evaluation.evidence, `cooldown:${providerKey}`];
      const shifted = shift(evidenceList, pressured ? 'quota_pressure' : 'quota_cooldown');
      if (shifted !== null) return finish(shifted);
      return finish(decision('pause', provider, model, pressured ? 'dsh_unavailable' : 'quota_cooldown', evidenceList, false));
    }
    const reason =
      observed.evaluation.kind === 'unknown' ? 'quota_unknown' : observed.evaluation.kind === 'recovered' ? 'quota_recovered' : 'quota_available';
    return finish(decision('dispatch', provider, model, reason, observed.evaluation.evidence, allowEdits));
  }

  return {
    decide,
    snapshot() {
      return {
        policy: { ...POLICY },
        threshold: POLICY.threshold,
        recovery: POLICY.recovery,
        maxAgeMs: POLICY.maxAgeMs,
        cooldownMs: POLICY.cooldownMs,
        retryCapMs: POLICY.retryCapMs,
        observations: clone(observations),
        cooldowns: { ...cooldowns },
        lastDecision: clone(lastDecision),
      };
    },
  };
}

module.exports = { createQuotaPolicy, POLICY };
