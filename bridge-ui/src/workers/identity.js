// Names workers and decides when a conversation can delegate.

import { PROVIDERS, config } from '../core/config.js';
import { isNumber, isObject, text } from '../core/format.js';
import { externalControl, isSubagentSession } from '../core/session-view.js';
import { state } from '../core/state.js';

/* A subagent chat is a real conversation of its own that the bridge records as
   a child of this one (relation "subagent", parentSessionId set). This panel
   delegates a bounded task, lists the children the bridge reports, and shows
   one child transcript inline. It never nests: a conversation that is itself a
   subagent offers no delegate control, which matches the bridge refusal. */
export const WORKER_PROVIDERS = ['deepseek', 'agy', 'codex', 'claude'];

export function providerLabel(id) {
  for (const provider of PROVIDERS) if (provider.id === id) return provider.label;
  return id;
}

/* The worker's real identity, resolved from the model the bridge reported and
   never guessed from the provider alone: a claude route with no model says
   "Claude", not "Opus". This labels the rail rows and the selected detail
   head; providerLabel() keeps the provider family on the delegate <option>
   and the raw provider and model stay visible on every row. */
const WORKER_FAMILY = { deepseek: 'Flash', agy: 'AGY', codex: 'Codex', claude: 'Claude' };

const WORKER_MODELS = {
  deepseek: [{ match: /deepseek-v4-pro/i, label: 'V4 Pro' }],
  codex: [
    { match: /astra/i, label: 'Astra' },
    { match: /luna/i, label: 'Luna' },
    { match: /sol/i, label: 'Sol' }
  ],
  claude: [
    { match: /opus/i, label: 'Opus' },
    { match: /sonnet/i, label: 'Sonnet' },
    { match: /fable/i, label: 'Fable' }
  ]
};

export function workerIdentity(provider, model) {
  const key = text(provider).toLowerCase();
  const name = text(model).trim();
  const rules = WORKER_MODELS[key] || [];
  for (const rule of rules) if (rule.match.test(name)) return { provider: key, model: name, label: rule.label };
  return { provider: key, model: name, label: WORKER_FAMILY[key] || (key || 'worker') };
}

export function childIdentity(summary, detail) {
  /* The child detail the bridge returns carries no top-level provider/model, so identity
     falls back to what the child itself reported: its own active turn first, then the newest
     assistant message of its own transcript. Messages imported from the parent are context,
     so they are skipped by count and can never label the worker. */
  let provider = text((detail && detail.job && detail.job.provider) || (detail && detail.provider) || (summary && summary.provider));
  let model = text((detail && detail.model) || (summary && summary.model));
  if (!provider || !model) {
    const turn = isObject(detail && detail.activeTurn) ? detail.activeTurn : (isObject(detail && detail.turn) ? detail.turn : null);
    if (isObject(turn)) {
      provider = provider || text(turn.provider);
      model = model || text(turn.model);
    }
  }
  if ((!provider || !model) && isObject(detail)) {
    const own = childMessages(detail, childContextCount(detail, summary));
    for (let index = own.length - 1; index >= 0; index -= 1) {
      if (text(own[index].role) !== 'assistant') continue;
      provider = provider || text(own[index].provider);
      model = model || text(own[index].model);
      if (provider && model) break;
    }
  }
  return workerIdentity(provider, model);
}

export function workerUnsupported() { return state.childrenUnsupported === true; }

/* Delegation is offered only while this parent conversation is idle: no turn,
   no unanswered question, no handed-off provider, a usable token, and no
   nesting. */
export function idleParent() {
  if (!state.session || !state.activeId) return false;
  if (state.authStale || state.unavailable || !config.token) return false;
  if (state.sending || state.turn || state.pending.length) return false;
  if (externalControl() || isSubagentSession() || workerUnsupported()) return false;
  return true;
}

export function idleReason() {
  if (!state.session || !state.activeId) return 'Open a conversation to delegate a bounded task to a subagent chat.';
  if (state.authStale || state.unavailable || !config.token) return 'The bridge is not reachable with this page token, so nothing can be delegated.';
  if (externalControl()) return 'This conversation is controlled by its provider, so the dashboard will not send. Reclaim it first.';
  if (state.turn || state.sending) return 'A turn is running in this conversation; delegate when it finishes.';
  if (state.pending.length) return 'This conversation is waiting for your answer; delegate after you answer.';
  if (workerUnsupported()) return 'This bridge build does not expose the subagent chat route yet, so no task can be delegated from here.';
  return '';
}

export function childContextCount(detail, summary) {
  if (isNumber(summary && summary.contextMessageCount)) return Math.max(0, summary.contextMessageCount);
  if (isNumber(detail && detail.contextMessageCount)) return Math.max(0, detail.contextMessageCount);
  return 0;
}

export function childMessages(detail, count) {
  const list = Array.isArray(detail.messages) ? detail.messages.filter(isObject) : [];
  return list.slice(Math.max(0, count || 0));
}

export function normaliseChildren(payload) {
  const raw = payload && (payload.children || payload.sessions || payload.items);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObject).map(function (entry) {
    return {
      id: text(entry.id || entry.sessionId),
      title: text(entry.title || entry.name).trim(),
      job: isObject(entry.job) ? entry.job : null,
      status: text((isObject(entry.job) ? entry.job.state : '') || entry.status
        || (isObject(entry.activeTurn) ? entry.activeTurn.status : '')
        || (isObject(entry.turn) ? entry.turn.status : '')).trim(),
      provider: text((isObject(entry.job) ? entry.job.provider : '') || entry.provider).trim(),
      model: text(entry.model).trim(),
      relation: text(entry.relation).trim(),
      updatedAt: isNumber(entry.updatedAt) ? entry.updatedAt : null,
      contextMessageCount: isNumber(entry.contextMessageCount) ? Math.max(0, entry.contextMessageCount) : 0
    };
  }).filter(function (entry) { return entry.id; });
}

export function childrenRunning() {
  return (state.children || []).some(function (entry) {
    return /queue|run|busy|accept|wait|start|pend|working/i.test(text(entry.status));
  });
}
