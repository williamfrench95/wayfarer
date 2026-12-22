'use strict';

// Constants and stateless helpers shared by the planning tools.

const crypto = require('node:crypto');
const { PLANNING_TOOLS } = require('../../shared/planning-tools.cjs');
const { CLAUDE } = require('../cockpit-models.cjs');
const { validateWorkerTask } = require('../cockpit-worker-routing.cjs');

// Flash inspection runs in-process against one selected worktree; it is the same provider family
// the one-shot cockpit turn uses, but this seam is read-only and bounded by the plan-workers
// module's own iteration and deadline budget.
const FLASH_MODEL = 'deepseek-flash';

// --- Parent-owned planning tools -------------------------------------------------------------
// The parent-owned tools a top-level Codex/Claude plan (or read-only build) turn may delegate to. They
// are owned and executed by this backend: the adapter only receives a loopback URL and a
// single-attempt bearer capability, and the child agent never sees a filesystem path, a model id
// or an arbitrary endpoint it could choose for itself.
// The safe desktop artifact opener is available to a top-level Plan OR Build turn: it opens only an
// existing, contained, non-refused file, never runs a model-chosen command, and needs no approval.
const OPEN_ARTIFACT = 'open_artifact';

// The parent-owned Claude review runner. It is a real billed worker call owned by the top-level
// Plan or Build turn (never a child or a reviewer role).
const CLAUDE_REVIEW = 'claude_review';

const CLAUDE_REVIEW_PROVIDER = 'claude';
const CLAUDE_REVIEW_MODEL = CLAUDE.opus;

// A read-only Opus audit runs for up to the parent turn's own 30-minute deadline, so the runner's
// ceiling and the parent tool budget are the same 1800 s.
const CLAUDE_REVIEW_TIMEOUT_MS = 30 * 60 * 1000;

const SERVICE_WRITE = 'service_write';

// The Build-only bounded local implementation helper. It delegates exactly one authorized
// implementation/test task to the verified write-capable DSH worker in this selected isolated
// worktree; the parent's own shell stays read-only, there is no caller cwd/config/command/provider
// override, and the child cannot delegate onward. The closed schema is exactly `{ prompt }`.
const DSH_IMPLEMENT = 'dsh_implement';

const DSH_IMPLEMENT_PROVIDER = 'dsh';
const DSH_IMPLEMENT_MODEL = 'deepseek-flash';

// The DSH runner's own ceiling. The parent's deadline for the call (PLANNING_TOOLS) outlasts it, so
// the runner reports first instead of being cut off.
const DSH_IMPLEMENT_TIMEOUT_MS = 1800 * 1000;

const PLANNING_TIMEOUT_MS = PLANNING_TOOLS.flash_inspect.callMs;
const PLANNING_SERVICE_TIMEOUT_MS = 45 * 1000;

// The artifact opener has its own short module budget (15 s default); the parent's outer bound stays
// well above it so a slow acknowledgement is reported by the module, not truncated by the parent.
const PLANNING_ARTIFACT_TIMEOUT_MS = PLANNING_TOOLS.open_artifact.callMs;

// A worker result counts as a real answer only on one of these statuses. Anything else — a
// timeout, a cancellation, a provider error or an unknown status — is reported to the child agent
// as an error instead of being passed off as a completed delegation.
const PLANNING_OK_STATUSES = Object.freeze(new Set(['', 'completed', 'complete', 'success', 'succeeded', 'ok', 'done']));

/**
 * One service result is a success when it is not flagged as an error and its status is either a
 * numeric 2xx HTTP status (the live `cockpit-services.cjs` engine reports 200) or one of the
 * normalized string statuses an injected mock uses.
 */
const planningServiceSucceeded = value => {
  if (!value || typeof value !== 'object' || value.isError === true) return false;
  if (typeof value.status === 'number') return value.status >= 200 && value.status < 300;
  return PLANNING_OK_STATUSES.has(String(value.status ?? '').trim().toLowerCase());
};

/**
 * A delegated child opens with a live, bounded `activeTurn` before the worker runs, so a browser
 * that opens the child mid-delegation sees a running job instead of an idle chat. The live entry
 * is the same record that becomes the final assistant attempt, so nothing is double-run.
 */
const installLiveChildTurn = (child, provider, model) => {
  const startedAt = Date.now();
  const entry = { id: crypto.randomUUID(), model, provider, status: 'running', startedAt,
    durationMs: null, activity: [] };
  child.activeTurn = { id: entry.id, status: 'running', provider, model, startedAt, trajectory: [entry] };
  child.updatedAt = startedAt;
  return entry;
};

/**
 * The billed token records one Claude review reports, on the same `onUsage` contract every other
 * provider uses. The runner's per-model counts are preferred and duplicate entries for the SAME
 * model (a fallback attempt that returned to a model already used) are summed into one record, so
 * a model is never reported twice. When no per-model record exists the aggregate usage is
 * reported once instead — never both. Anthropic reports `input_tokens` as the uncached prompt
 * only, while the common contract's `input_tokens` is the whole prompt, so the per-model Claude
 * counts are published inclusively with `cached` and `cache creation` retained as details.
 */
const reviewUsageRecords = reported => {
  const value = reported && typeof reported === 'object' ? reported : {};
  const perModel = Array.isArray(value.usageByModel) ? value.usageByModel : [];
  const records = [];
  const byModel = new Map();
  for (const entry of perModel) {
    if (!entry || typeof entry !== 'object' || !entry.usage || typeof entry.usage !== 'object') continue;
    const model = typeof entry.model === 'string' && entry.model ? entry.model : null;
    if (!model) continue;
    const previous = byModel.get(model);
    if (!previous) {
      byModel.set(model, { input: entry.usage.input ?? null, output: entry.usage.output ?? null,
        cached: entry.usage.cached ?? null, cacheCreation: entry.usage.cacheCreation ?? null });
      continue;
    }
    const sum = (left, right) => (!Number.isSafeInteger(left) ? (Number.isSafeInteger(right) ? right : null)
      : !Number.isSafeInteger(right) ? left : left + right);
    previous.input = sum(previous.input, entry.usage.input ?? null);
    previous.output = sum(previous.output, entry.usage.output ?? null);
    previous.cached = sum(previous.cached, entry.usage.cached ?? null);
    previous.cacheCreation = sum(previous.cacheCreation, entry.usage.cacheCreation ?? null);
  }
  for (const [model, counts] of byModel) records.push({ model, counts, inclusive: true });
  if (records.length === 0 && value.usage && typeof value.usage === 'object') {
    records.push({ model: null, counts: value.usage, inclusive: false });
  }
  return records;
};

/**
 * The parent's own activity row for a delegation, pointing at the child chat that owns it. The
 * provider is the provider that actually ran the row (a service name for `service_read`, never
 * the parent's frontier), and `tool` names the owned planning tool.
 */
const recordPlanningDelegation = (cap, childSessionId, provider, model, status, tool) => {
  if (!cap || typeof cap.onDelegated !== 'function') return;
  cap.onDelegated({ phase: 'delegated', provider, ...(model ? { model } : {}),
    ...(tool ? { tool } : {}),
    ...(typeof childSessionId === 'string' && childSessionId ? { childSessionId } : {}),
    status, at: Date.now() });
};

/**
 * Race one worker promise against the call's abort/deadline. The first settlement wins, so a
 * runner that ignores its signal can never hold the endpoint open, and a late resolution or
 * rejection after the abort is ignored instead of being recorded a second time.
 */
const raceWorker = (promise, call) => new Promise((resolve, reject) => {
  let settled = false;
  const settle = (value, error) => {
    if (settled) return;
    settled = true;
    if (call) call.signal.removeEventListener('abort', onAbort);
    if (error) reject(error); else resolve(value);
  };
  const onAbort = () => settle({ __aborted: true });
  if (!call) { promise.then(value => settle(value), error => settle(null, error)); return; }
  if (call.signal.aborted) { settle({ __aborted: true }); return; }
  call.signal.addEventListener('abort', onAbort, { once: true });
  promise.then(value => settle(value), error => settle(null, error));
});

/**
 * Run one authorized planning tool and return the exact `{text, isError}` the shim relays to the
 * child agent. A worker that did not genuinely complete is reported as an error: an empty or
 * failed delegation is never dressed up as a successful answer.
 */
/**
 * Normalize the DSH adapter's token report to the parent's `{input, output, cached}` shape. An
 * unreported count stays null; nothing here invents a token count.
 */
const dshUsageOf = usage => {
  if (!usage || typeof usage !== 'object') return null;
  const pick = key => (Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : null);
  return { input: pick('input_tokens'), output: pick('output_tokens'), cached: pick('cached_tokens') };
};

/**
 * The duplicate-safe entry point: an identical prompt within the same root capability shares one
 * run instead of executing twice. The per-capability cache is bounded by the turn's own delegation
 * allowance, and a distinct task beyond that bound is a safe refusal rather than a second run.
 */
const dshImplementTask = (args, cap) => ({ task: args.prompt, kind: 'implement', workspaceId: cap.execution.workspace.id });

/** One identity for one local task: the same prompt aimed at another worktree is different work. */
const dshImplementKey = args => JSON.stringify([typeof args.worktree === 'string' && args.worktree.trim()
  ? args.worktree : null, args.prompt]);

const workerTaskKey = (args, cap) => JSON.stringify(validateWorkerTask(args, cap.mode));

module.exports = {
  FLASH_MODEL, OPEN_ARTIFACT, CLAUDE_REVIEW, CLAUDE_REVIEW_PROVIDER, CLAUDE_REVIEW_MODEL,
  CLAUDE_REVIEW_TIMEOUT_MS, SERVICE_WRITE, DSH_IMPLEMENT, DSH_IMPLEMENT_PROVIDER, DSH_IMPLEMENT_MODEL,
  DSH_IMPLEMENT_TIMEOUT_MS, PLANNING_TIMEOUT_MS, PLANNING_SERVICE_TIMEOUT_MS, PLANNING_ARTIFACT_TIMEOUT_MS,
  PLANNING_OK_STATUSES, planningServiceSucceeded, installLiveChildTurn, reviewUsageRecords,
  recordPlanningDelegation, raceWorker, dshUsageOf, dshImplementTask, dshImplementKey, workerTaskKey,
};
