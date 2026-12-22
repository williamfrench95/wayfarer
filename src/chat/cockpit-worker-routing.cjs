'use strict';

// Pure worker selection. The parent owns execution, approvals and partial-write replay safety.
const { isObject } = require('../shared/validate.cjs');

const FRESH_MS = 5 * 60 * 1000;
const KINDS = ['research', 'inspect', 'implement', 'test'];
const FAILURES = new Set(['quota', 'permission_denied', 'unavailable', 'timeout']);
const WORKERS = new Set(['agy', 'flash', 'dsh']);
// Frontier workers are never auto-selected (they spend the same subscriptions as the
// orchestrator); an orchestrator names one explicitly through `worker` for a Plan-mode leaf.
const EXPLICIT_WORKERS = new Set(['agy', 'flash', 'dsh', 'codex', 'claude']);
const invalid = message => Object.assign(new Error(message), { code: 'invalid_arguments' });
const timestamp = value => {
  // The normalized resource reader uses epoch milliseconds, not Unix seconds.
  const time = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time >= 0 ? time : null;
};
function kindsFor(mode = 'plan') {
  if (mode !== 'plan' && mode !== 'build') throw invalid('Mode must be plan or build.');
  return mode === 'plan' ? KINDS.slice(0, 2) : KINDS.slice();
}
function workerSchema(mode = 'plan') {
  return { type: 'object', additionalProperties: false, required: ['task', 'kind'], properties: {
    task: { type: 'string', minLength: 1, maxLength: 8000, pattern: '\\S' },
    kind: { type: 'string', enum: kindsFor(mode) },
    expectedDeliverable: { type: 'string', maxLength: 2000 },
    workspaceId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' },
    worker: { type: 'string', enum: [...EXPLICIT_WORKERS],
      description: 'Optional explicit worker. agy/flash/dsh are otherwise chosen automatically; codex and claude are Plan-only frontier leaves (research or inspect kinds) that must be named here.' },
    worktree: { type: 'string', minLength: 1, maxLength: 4096,
      description: 'Optional absolute path to run this task in, instead of the chat\'s default worktree. DSH (implement/test) only: it must already be an existing, isolated git worktree (never a primary checkout) — create one first if it does not exist yet. Lets one chat drive bounded work across several different repos, branches or worktrees over time.' },
  } };
}
function validateWorkerTask(args, mode = 'plan') {
  const kinds = kindsFor(mode);
  if (!isObject(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args)))
    throw invalid('Worker arguments must be an object.');
  if (Reflect.ownKeys(args).some(key => !['task', 'kind', 'expectedDeliverable', 'workspaceId', 'worker', 'worktree'].includes(key)))
    throw invalid('Only task, kind, expectedDeliverable, workspaceId, worker and worktree are allowed.');
  if (typeof args.task !== 'string' || !args.task.trim() || args.task.length > 8000)
    throw invalid('task must contain 1 to 8000 characters.');
  if (!kinds.includes(args.kind)) throw invalid('This task kind is not allowed in the selected mode.');
  const result = { task: args.task.trim(), kind: args.kind };
  if (Object.hasOwn(args, 'expectedDeliverable')) {
    if (typeof args.expectedDeliverable !== 'string' || args.expectedDeliverable.length > 2000)
      throw invalid('expectedDeliverable must be a string of at most 2000 characters.');
    result.expectedDeliverable = args.expectedDeliverable.trim();
  }
  if (Object.hasOwn(args, 'workspaceId')) {
    if (typeof args.workspaceId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(args.workspaceId)) throw invalid('Invalid workspace identifier.');
    result.workspaceId = args.workspaceId;
  }
  if (Object.hasOwn(args, 'worker')) {
    if (typeof args.worker !== 'string' || !EXPLICIT_WORKERS.has(args.worker)) throw invalid('Unknown worker.');
    if ((args.worker === 'codex' || args.worker === 'claude') && !['research', 'inspect'].includes(result.kind))
      throw invalid('codex and claude workers run Plan-only leaves: use kind research or inspect (dsh implements).');
    result.worker = args.worker;
  }
  if (Object.hasOwn(args, 'worktree')) {
    // Shape only (absolute-looking, POSIX or Windows drive/UNC); this module stays pure and does no
    // filesystem I/O. Real existence/isolation checks happen where the path is actually used.
    if (typeof args.worktree !== 'string' || args.worktree.length > 4096
      || !/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(args.worktree)) throw invalid('worktree must be an absolute path.');
    result.worktree = args.worktree;
  }
  return result;
}

function exhaustedUntil(quota, time, cooldownMs) {
  if (!isObject(quota) || (quota.status !== undefined && quota.status !== 'observed')) return null;
  const at = timestamp(quota.at ?? quota.observedAt ?? quota.observedat);
  if (at === null || at > time || time - at > FRESH_MS || !Array.isArray(quota.groups)) return null;
  const deadlines = [];
  for (const group of quota.groups) {
    if (group?.name !== 'Gemini Models' || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      const remaining = bucket?.remainingPercent;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining > 0) continue;
      const reset = timestamp(bucket.resetsAt ?? bucket.resetAt);
      // An elapsed window is unknown, not evidence that the new window is exhausted.
      if (reset !== null && reset <= time) continue;
      deadlines.push(reset ?? Math.max(time + 1, at + cooldownMs));
    }
  }
  return deadlines.length ? Math.max(...deadlines) : null;
}

function createWorkerRouting({ now = Date.now, cooldownMs = FRESH_MS } = {}) {
  if (typeof now !== 'function' || !Number.isFinite(cooldownMs) || cooldownMs <= 0)
    throw invalid('Routing requires a clock and a positive cooldownMs.');
  const cooldowns = new Map();
  const phases = new Map();
  const phaseFor = phaseId => {
    // No phase id means no phase latch; runtime cooldowns still apply across calls.
    if (phaseId === undefined || phaseId === null) return null;
    if (typeof phaseId !== 'string' || !phaseId.trim() || phaseId.length > 200)
      throw invalid('phaseId must be a nonempty string of at most 200 characters.');
    if (!phases.has(phaseId)) phases.set(phaseId, { blocked: new Set(), floors: new Map() });
    return phases.get(phaseId);
  };
  const hold = (provider, until, reason) => {
    const current = cooldowns.get(provider);
    if (!current || until > current.until) cooldowns.set(provider, { until, reason });
  };
  function observe({ provider, status, phaseId, resetsAt, retryAfterMs } = {}) {
    if (!WORKERS.has(provider) || !FAILURES.has(status)) return;
    const phase = phaseFor(phaseId);
    const time = now();
    const explicit = [];
    const reset = timestamp(resetsAt);
    if (reset !== null && reset > time) explicit.push(reset);
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
      && Number.isFinite(time + retryAfterMs)) explicit.push(time + retryAfterMs);
    hold(provider, explicit.length ? Math.min(...explicit) : time + cooldownMs, `${provider}_${status}`);
    phase?.blocked.add(provider);
  }
  function choose({ kind, mode = 'plan', quota, capabilities = {}, phaseId, worker } = {}) {
    if (!kindsFor(mode).includes(kind)) throw invalid('This task kind is not allowed in the selected mode.');
    const phase = phaseFor(phaseId);
    const time = now();
    const until = exhaustedUntil(quota, time, cooldownMs);
    if (until !== null) hold('agy', until, 'agy_quota');
    const writes = kind === 'implement' || kind === 'test';
    const fallback = kind === 'research' ? 'lead' : writes ? 'dsh' : 'flash';
    const order = fallback === 'lead' ? ['agy', 'lead'] : ['agy', fallback, 'lead'];
    const ready = { agy: capabilities?.agy === true && (!writes || capabilities?.agyWrite === true),
      flash: capabilities?.flash === true, dsh: capabilities?.dsh === true, lead: true };
    // An explicitly named routable worker wins when it is ready and not cooling down; otherwise the
    // ordinary order applies and the reason records why the request could not be honoured.
    if (worker && WORKERS.has(worker)) {
      const cooldown = cooldowns.get(worker);
      const usable = ready[worker] && !(phase?.blocked.has(worker)) && !(cooldown && cooldown.until > time)
        && (worker !== 'flash' || !writes);
      if (usable) return { provider: worker, reason: 'explicit' };
    }
    const key = `${mode}:${kind}`;
    const floor = phase?.floors.get(key) ?? 0;
    let reason = floor ? 'phase_sticky_fallback' : 'agy_first';
    for (let index = floor; index < order.length; index++) {
      const provider = order[index];
      const cooldown = cooldowns.get(provider);
      if (phase?.blocked.has(provider)) { reason = `${provider}_phase_failed`; continue; }
      if (!ready[provider]) { reason = `${provider}_unavailable`; continue; }
      if (cooldown && cooldown.until > time) { reason = cooldown.reason; continue; }
      phase?.floors.set(key, index);
      if (index > 0) phase?.blocked.add('agy');
      // lead means the parent's authorized native capability, never text-only DeepSeek.
      return { provider, reason };
    }
    return { provider: 'lead', reason: 'workers_unavailable' };
  }
  return { choose, observe };
}
module.exports = { workerSchema, validateWorkerTask, createWorkerRouting };
