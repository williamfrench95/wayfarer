'use strict';

const crypto = require('node:crypto');
const { publicAttemptEntry } = require('../core/activity.cjs');
const { DEFAULT_TITLE, TITLE_LIMIT } = require('../core/limits.cjs');
const { isUuid } = require('../core/values.cjs');

class PlanningChildren {
  constructor({ sessions, onUsage, timers }) {
    this.sessions = sessions;
    this.onUsage = onUsage;
    this.timers = timers;
  }

  /** A bounded child session with no inherited parent history, persisted before the child runs. */
  async persist(parentSession, task, provider, model) {
    const child = { id: crypto.randomUUID(), title: task.slice(0, TITLE_LIMIT) || DEFAULT_TITLE,
      updatedAt: Date.now(), messages: [], activeTurn: null, mode: 'plan',
      projectId: isUuid(parentSession.projectId) ? parentSession.projectId : null,
      parentSessionId: parentSession.id, relation: 'subagent', contextMessageCount: 0,
      nativeSessions: {}, nativeControl: 'dashboard', archived: false, pinned: false, interactions: [] };
    // The child's own transcript starts empty of inherited context: the task is the only message
    // it ever receives from the parent, so no private parent history can leak into a delegation.
    child.messages.push({ id: crypto.randomUUID(), role: 'user', content: task, createdAt: Date.now() });
    this.sessions.admit(child);
    try {
      await this.sessions.save();
    } catch (error) {
      const index = this.sessions.state.sessions.indexOf(child);
      if (index >= 0) this.sessions.state.sessions.splice(index, 1);
      throw error;
    }
    return child;
  }

  /**
   * Finalize one delegation child exactly once. The live entry carries its true terminal status
   * (never a hardcoded `completed`), the terminal `activeTurn` is cleared, and a store failure is
   * propagated so the caller can answer with an honest error rather than a persisted-looking
   * success that never reached disk.
   */
  async finish(child, record) {
    const live = child.activeTurn && Array.isArray(child.activeTurn.trajectory)
      ? child.activeTurn.trajectory[0] : null;
    const attempt = live || { id: crypto.randomUUID(), startedAt: Date.now() };
    attempt.model = record.model;
    attempt.provider = record.provider;
    attempt.status = record.status;
    if (record.kind) attempt.kind = record.kind; else delete attempt.kind;
    attempt.durationMs = Date.now() - (attempt.startedAt || Date.now());
    attempt.activity = (record.events || []).map(publicAttemptEntry);
    const message = { id: crypto.randomUUID(), role: 'assistant', content: record.text, createdAt: Date.now(),
      provider: record.provider, model: record.model, trajectory: [publicAttemptEntry(attempt)] };
    child.messages.push(message);
    child.activeTurn = null;
    child.updatedAt = Date.now();
    await this.sessions.save();
    return attempt;
  }

  /** One billed usage record per delegation, through the same onUsage seam the parent turns use. */
  reportUsage(model, usage, id, at) {
    if (!this.onUsage || !usage || typeof usage !== 'object') return;
    const input = Number.isSafeInteger(usage.input) ? usage.input : null;
    const output = Number.isSafeInteger(usage.output) ? usage.output : null;
    const cached = Number.isSafeInteger(usage.cached) ? usage.cached : null;
    if (input === null && output === null && cached === null) return;
    try {
      this.onUsage({ id, at, value: { model, usage: { input_tokens: input, output_tokens: output,
        input_tokens_details: { cached_tokens: cached } } } });
    } catch { /* usage reporting never breaks a delegation */ }
  }

  /** Emit one review usage record; the model falls back to the reviewer actually requested. */
  reportReviewUsage(records, id, at, fallbackModel) {
    if (!this.onUsage) return;
    for (const record of records) {
      const counts = record.counts || {};
      const uncached = Number.isSafeInteger(counts.input) ? counts.input : null;
      const output = Number.isSafeInteger(counts.output) ? counts.output : null;
      const cached = Number.isSafeInteger(counts.cached) ? counts.cached : null;
      const creation = Number.isSafeInteger(counts.cacheCreation) ? counts.cacheCreation : null;
      // Anthropic's uncached prompt count becomes the inclusive prompt count for the per-model path.
      const input = record.inclusive && uncached !== null
        ? uncached + (cached ?? 0) + (creation ?? 0) : uncached;
      if (input === null && output === null && cached === null && creation === null) continue;
      const details = { cached_tokens: cached };
      if (creation !== null) details.cache_creation_tokens = creation;
      try {
        this.onUsage({ id, at, value: { model: record.model || fallbackModel,
          usage: { input_tokens: input, output_tokens: output, input_tokens_details: details } } });
      } catch { /* usage reporting never breaks a delegation */ }
    }
  }

  /** A bounded child signal: the parent's abort, plus the tool's own whole-call deadline. */
  callSignal(parent, budgetMs) {
    const controller = new AbortController();
    let timedOut = false;
    const relay = () => controller.abort();
    if (parent) {
      if (parent.aborted) controller.abort();
      else parent.addEventListener('abort', relay, { once: true });
    }
    const timer = controller.signal.aborted ? null
      : this.timers.setTimeout(() => { timedOut = true; controller.abort(); }, budgetMs);
    return { signal: controller.signal, timedOut: () => timedOut,
      release: () => { if (timer !== null) this.timers.clearTimeout(timer); if (parent) parent.removeEventListener('abort', relay); } };
  }
}

module.exports = { PlanningChildren };
