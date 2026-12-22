'use strict';

// Delegated job records, and how interrupted work is marked after a restart.

const crypto = require('node:crypto');
const path = require('node:path');
const { activityText, publicAttemptEntry } = require('./activity.cjs');
const { PLANNING_PROMPT_LIMIT, TEXT_LIMIT } = require('./limits.cjs');
const { invalidateNativeHandle } = require('./native-handles.cjs');
const { validateSteeringPositions } = require('./steering-records.cjs');
const { isUuid, textOf } = require('./values.cjs');

const JOB_STATES = new Set(['queued', 'running', 'finished', 'blocked', 'partial', 'interrupted', 'budget-paused']);

const workerProvider = value => value === 'flash' ? 'deepseek'
  : ['agy', 'deepseek', 'dsh', 'lead'].includes(value) ? value : null;

const workerTaskHash = task => crypto.createHash('sha256').update(JSON.stringify(task)).digest('hex');

const jobRecovery = state => ({
  partial: 'Preserve and inspect partial files before continuing. This task was not replayed.',
  interrupted: 'Execution was interrupted. Inspect saved work before continuing; no automatic replay.',
  'budget-paused': 'Budget paused. Continue explicitly in a new user turn; inspect any partial work first.',
  blocked: 'Worker unavailable or workspace busy. Use authorized native tools or a suitable worker.',
})[state] || null;

function workerJobOf(value, id, worktree) {
  if (!value || typeof value !== 'object' || !JOB_STATES.has(value.state)
    || !['research', 'inspect', 'implement', 'test'].includes(value.kind)) return null;
  const writes = ['implement', 'test'].includes(value.kind);
  const attempts = (Array.isArray(value.attempts) ? value.attempts : []).slice(0, 8).map(item => ({
    provider: workerProvider(item?.provider),
    status: ['queued', 'running', 'completed', 'error', 'cancelled', 'timeout', 'quota', 'partial',
      'interrupted', 'permission_denied', 'unavailable'].includes(item?.status) ? item.status : 'error',
    startedAt: Number.isFinite(item?.startedAt) && item.startedAt > 0 ? item.startedAt : null,
    completedAt: Number.isFinite(item?.completedAt) && item.completedAt > 0 ? item.completedAt : null,
    reason: typeof item?.reason === 'string' && /^[a-z_]{1,80}$/.test(item.reason) ? item.reason : null,
  }));
  const started = value.started === true || (value.started !== false && attempts.some(item => item.status !== 'queued'));
  const partial = value.partial === true || (writes && started && ['partial', 'interrupted', 'budget-paused'].includes(value.state));
  return { id, task: activityText(value.task, PLANNING_PROMPT_LIMIT) || '',
    taskHash: typeof value.taskHash === 'string' && /^[a-f0-9]{64}$/.test(value.taskHash) ? value.taskHash : null,
    kind: value.kind, expectedDeliverable: activityText(value.expectedDeliverable, 2000),
    worktree: typeof value.worktree === 'string' && path.isAbsolute(value.worktree) ? value.worktree : worktree,
    ...(typeof value.workspaceId === 'string' ? { workspaceId: value.workspaceId } : {}), mode: writes ? 'build' : 'plan', state: value.state, provider: workerProvider(value.provider),
    started, partial, replaySafe: !writes || (!partial && (!started || value.state === 'finished')),
    attempts, recovery: jobRecovery(value.state) };
}

function workerBudgetOf(value) {
  if (!value || typeof value !== 'object' || !['active', 'paused'].includes(value.state)) return null;
  const number = key => Number.isFinite(value[key]) && value[key] >= 0 ? value[key] : 0;
  return { state: value.state, turnId: isUuid(value.turnId) ? value.turnId : null, used: number('used'), maxRequests: number('maxRequests'),
    maxCostUsd: number('maxCostUsd'), observedCostUsd: number('observedCostUsd'), reservedUsd: number('reservedUsd'),
    accounting: 'admission-reservations', reason: value.reason === 'spending' ? 'spending' : value.reason === 'requests' ? 'requests' : null };
}

function markInterrupted(sessions) {
  let changed = false;
  for (const session of sessions) {
    const job = session.job;
    if (job && ['queued', 'running'].includes(job.state)) {
      job.state = 'interrupted';
      job.partial = job.partial === true || (job.started === true && ['implement', 'test'].includes(job.kind));
      job.replaySafe = !job.partial;
      job.recovery = jobRecovery('interrupted');
      for (const attempt of job.attempts || []) if (attempt.status === 'running') attempt.status = 'interrupted';
      changed = true;
    }
    const turn = session.activeTurn;
    if (!turn) continue;
    const trajectory = Array.isArray(turn.trajectory) ? turn.trajectory : [];
    for (const entry of trajectory) if (entry.status === 'running' || entry.status === 'waiting') entry.status = 'interrupted';
    if (trajectory.length) {
      const content = textOf(turn.partialText, TEXT_LIMIT);
      validateSteeringPositions(session, turn.id, content);
      session.messages = [...(session.messages || []), { id: crypto.randomUUID(), role: 'assistant', turnId: turn.id, content,
        createdAt: Date.now(), provider: turn.provider || null, model: trajectory[trajectory.length - 1].model || null,
        trajectory: trajectory.map(publicAttemptEntry) }];

    }
    // A steering attempt that was still in flight when this process stopped has no durable outcome:
    // it is recorded as unknown so it stays visible but is never replayed as a delivered message,
    // and it is never retried automatically.
    for (const record of Array.isArray(session.steerings) ? session.steerings : []) {
      if (record && record.status === 'pending') {
        record.status = 'unknown'; record.reason = 'interrupted'; record.deliveredAt = Date.now(); changed = true;
      }
    }
    for (const message of Array.isArray(session.messages) ? session.messages : []) {
      if (message && message.steering && message.steering.status === 'pending') {
        message.steering = { ...message.steering, status: 'unknown', reason: 'interrupted' };
        changed = true;
      }
    }
    session.activeTurn = null;
    // A turn that never reached a terminal state leaves its provider's native thread in an
    // unknown position, so the handle is dropped instead of being resumed on a later turn.
    const handle = session.nativeSessions?.[turn.provider];
    if (!/\.native-agent(?:-plan|-build)?\.parent\.top$/.test(handle?.policy || '')) invalidateNativeHandle(session, turn.provider);
    changed = true;
  }
  return changed;
}

/**
 * A restart cannot resurrect a provider: every request that was still pending is recorded as
 * interrupted, so the UI can never offer an answer to a process that is provably gone.
 */
function markInteractionsInterrupted(sessions) {
  let changed = false;
  for (const session of sessions) {
    for (const interaction of Array.isArray(session.interactions) ? session.interactions : []) {
      if (interaction && interaction.status === 'pending') {
        interaction.status = 'interrupted';
        interaction.resolvedAt = Date.now();
        changed = true;
      }
    }
  }
  return changed;
}

module.exports = {
  workerProvider, workerTaskHash, workerJobOf, workerBudgetOf, markInterrupted, markInteractionsInterrupted,
};
