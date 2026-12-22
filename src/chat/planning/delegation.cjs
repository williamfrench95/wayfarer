'use strict';

const { ACTIVITY_LIMIT, activityEventOf, recordActivity } = require('../core/activity.cjs');
const { ChatError } = require('../core/errors.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { installLiveChildTurn, raceWorker, recordPlanningDelegation } = require('./tools.cjs');

const named = (value, fallback) => (typeof value === 'string' && value ? value : fallback);
const reportedText = value => (typeof value.text === 'string' ? value.text.trim() : '');
const normalizedStatus = value => String(value.status ?? '').trim().toLowerCase();

/**
 * How a settled worker run is judged. `succeeded(status, value)` is each tool's own rule: a worker
 * that changes files or audits code needs an explicit completion, a read-only one may use a synonym.
 * No rule can turn an aborted or an empty run into a success.
 */
const outcomeBy = succeeded => ({ value, aborted, timedOut }) => {
  const status = normalizedStatus(value);
  const ok = !aborted && succeeded(status, value) && reportedText(value).length > 0;
  const kind = aborted ? (timedOut ? 'timeout' : 'aborted') : ok ? null : (value.kind || status || 'error');
  return { ok, kind, status: ok ? 'completed' : kind === 'timeout' ? 'timeout'
    : kind === 'aborted' || kind === 'cancelled' ? 'cancelled' : 'error' };
};

const defaultEventFields = raw => ({ phase: raw?.phase, tool: raw?.name, summary: raw?.summary,
  model: raw?.model, provider: raw?.provider, status: raw?.status });

/** The child's own activity rows, each mirrored onto the parent turn. Closed once the run settles. */
class ActivityFeed {
  events = [];
  #open = true;

  constructor({ entry, eventFields, onEvent }) {
    this.entry = entry;
    this.eventFields = eventFields;
    this.notify = onEvent;
  }

  /** Telemetry never breaks a delegation, and a late event after the run ended is ignored. */
  accept(raw) {
    if (!this.#open) return;
    try {
      const event = activityEventOf(this.eventFields(raw));
      if (!event) return;
      this.events.push(event);
      if (this.events.length > ACTIVITY_LIMIT) this.events.shift();
      this.entry.activity = this.events.slice();
      this.entry.model = event.model || this.entry.model;
      this.notify(event);
    } catch { /* ignored on purpose */ }
  }

  /** Keep an event another capability already reported to the parent. */
  keep(event) {
    try {
      const safe = activityEventOf(event);
      if (safe) { recordActivity(this.entry, safe); this.events.push(safe); }
    } catch { /* ignored on purpose */ }
  }

  close() { this.#open = false; }
}

/**
 * Every delegated worker runs through here: persist a child chat, show it live, run the worker
 * against the call's abort and deadline, judge the result, bill it, store it, tell the parent.
 */
class DelegationRunner {
  constructor({ sessions, children }) {
    this.sessions = sessions;
    this.children = children;
  }

  /**
   * `prepare(child)` may refuse with a text before anything starts. `start({ child, entry, onEvent,
   * feed })` returns the worker's result; a tool that races several attempts itself sets
   * `racesItself`. `judge` is an outcomeBy() rule or its equivalent. `settle` updates the child's job
   * record, and `bill` runs before the result is stored, so a store fault never loses real tokens.
   */
  async run({ cap, call, tool, prompt, provider, model, prepare, start, racesItself = false, release,
    judge, failureText, settle, bill, reply = text => text, eventFields = defaultEventFields }) {
    const child = await this.#open(cap.session, prompt, provider, model);
    const report = (status, by = { provider, model }) =>
      recordPlanningDelegation(cap, child.id, by.provider, by.model, status, tool);
    const refusal = await prepare?.(child);
    if (refusal) {
      // The refusal is still honest when its record cannot be stored.
      await this.children.finish(child, { text: refusal, provider, model, status: 'error', kind: 'busy', events: [] }).catch(() => {});
      report('error');
      return { text: refusal, isError: true };
    }
    const entry = installLiveChildTurn(child, provider, model);
    await this.sessions.save().catch(() => { /* the live view is best-effort; the result is not */ });
    report('start');
    const feed = new ActivityFeed({ entry, eventFields, onEvent: event => {
      report(event.status, { provider: event.provider || provider, model: event.model || model });
      this.sessions.checkpointProgress();
    } });
    const begin = async () => start({ child, entry, feed, onEvent: raw => feed.accept(raw) });
    const { value, aborted } = await settleRun(begin(), racesItself ? null : call);
    feed.close();
    release?.();

    const by = { provider: named(value.provider, provider), model: named(value.model, model) };
    const outcome = judge({ value, aborted, timedOut: call.timedOut() });
    const text = (outcome.ok ? reportedText(value) : failureText(value, outcome.kind)).slice(0, TEXT_LIMIT);
    settle?.(child, outcome, { value, aborted });
    bill?.(value, child, by.model);
    try {
      await this.children.finish(child, { text, ...by, status: outcome.status, kind: outcome.kind, events: feed.events });
    } catch {
      report('error', by);
      return { text: 'The delegation result could not be recorded.', isError: true };
    }
    report(outcome.status, by);
    return { text: reply(text, child), isError: !outcome.ok };
  }

  async #open(session, prompt, provider, model) {
    try { return await this.children.persist(session, prompt, provider, model); }
    catch (error) {
      throw error instanceof ChatError ? error : new ChatError(500, 'store_unavailable', 'The child chat could not be persisted.');
    }
  }
}

/** The first settlement wins; a worker that threw reads as an empty, failed result. */
async function settleRun(pending, call) {
  try {
    const raced = await (call ? raceWorker(pending, call) : pending);
    if (raced?.__aborted) return { value: {}, aborted: true };
    return { value: raced && typeof raced === 'object' ? raced : {}, aborted: false };
  } catch { return { value: {}, aborted: false }; }
}

module.exports = { DelegationRunner, outcomeBy, reportedText };
