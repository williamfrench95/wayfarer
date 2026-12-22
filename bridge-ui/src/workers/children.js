// Lists the conversations a turn started, and shows one of them.

import { button, node } from '../core/dom.js';
import { age, clock, isNumber, isObject, shortId, text, titleOf } from '../core/format.js';
import { state } from '../core/state.js';
import { renderRich } from '../markdown/blocks.js';
import { openSession } from '../session/load.js';
import { stepNode } from '../thread/steps.js';
import { streamingNode } from '../thread/timeline.js';
import {
  childContextCount, childIdentity, childMessages, providerLabel, workerIdentity, workerUnsupported
} from './identity.js';
import { loadChildDetail } from './requests.js';

function childSummary(id) {
  for (const entry of state.children || []) if (entry.id === id) return entry;
  return null;
}

/* The job envelope reports execution, not whether the user's goal was met.
   It stays separate from message/turn outcomes and pending-question controls. */
export function workerJobNode(job) {
  if (!isObject(job)) return null;
  const states = ['queued', 'running', 'finished', 'blocked', 'budget-paused', 'interrupted'];
  const known = states.indexOf(job.state) >= 0;
  const label = known ? job.state : 'state not reported';
  const bits = ['Worker job', label];
  if (typeof job.kind === 'string' && job.kind) bits.push(job.kind);
  if (typeof job.mode === 'string' && job.mode) bits.push(job.mode);
  if (typeof job.provider === 'string' && job.provider) bits.push(providerLabel(job.provider));
  if (Array.isArray(job.attempts)) bits.push(job.attempts.length + (job.attempts.length === 1 ? ' attempt' : ' attempts'));
  const box = node('div', 'wf-step');
  box.setAttribute('data-worker-job', typeof job.id === 'string' ? job.id : 'reported');
  box.setAttribute('data-worker-state', label);
  if (job.worktree) box.appendChild(node('div', 'wf-card-note', 'Workspace: ' + job.worktree));
  box.appendChild(node('div', 'wf-msg-head', bits.join(' · ')));
  if (job.state === 'finished') box.appendChild(node('p', 'wf-card-note',
    'Worker run finished; whether the task goal was achieved still needs review.'));
  if (typeof job.recovery === 'string' && job.recovery.trim()) {
    const recovery = node('p', 'wf-card-note', 'Recovery: ' + job.recovery);
    recovery.setAttribute('data-worker-recovery', 'true');
    box.appendChild(recovery);
  }
  return box;
}

function childStatusText(detail, count) {
  if (isObject(detail.job)) return (count ? count + ' parent context messages imported' : 'No parent context imported')
    + (isNumber(detail.updatedAt) ? ' · updated ' + age(detail.updatedAt) : '');
  let status = text(detail.status).trim();
  if (!status && isObject(detail.turn)) status = text(detail.turn.status);
  if (!status && isObject(detail.activeTurn)) status = text(detail.activeTurn.status);
  if (!status) status = 'idle';
  return 'status ' + status
    + (count ? ' · ' + count + ' message' + (count === 1 ? '' : 's') + ' imported from this conversation' : '')
    + (isNumber(detail.updatedAt) ? ' · updated ' + age(detail.updatedAt) : '');
}

/* Rich Markdown, provider facts and any recorded trajectory: a child transcript
   is rendered with the same formatter as this conversation. A child message
   never carries a branch control, which would target the wrong conversation. */
function childMessageNode(message) {
  const role = text(message.role || 'assistant');
  const kind = role === 'user' ? 'user' : /error|notice/.test(role) ? role : '';
  const wrapper = node('article', 'wf-msg' + (kind ? ' wf-msg-' + kind : ''));
  const meta = [
    role === 'user' ? 'You' : role === 'assistant' ? 'Subagent' : role,
    text(message.provider),
    text(message.model),
    isNumber(message.createdAt) ? clock(message.createdAt) : ''
  ].filter(Boolean).join(' · ');
  wrapper.appendChild(node('div', 'wf-msg-head', meta));
  renderRich(wrapper, message.content);
  const steps = Array.isArray(message.trajectory) ? message.trajectory.filter(isObject) : [];
  if (steps.length) {
    const list = node('div', 'wf-steps');
    for (const step of steps) list.appendChild(stepNode(step));
    wrapper.appendChild(list);
  }
  return wrapper;
}

function childRow(entry) {
  const row = node('div', 'wf-step');
  /* The identity leads and the task title follows it, so the row names the
     worker that actually ran; the raw provider and model stay on the meta
     line and the child id stays in the note. */
  const identity = workerIdentity(entry.provider, entry.model);
  const title = entry.title || shortId(entry.id) || 'Subagent chat';
  const open = button('wf-btn ghost', identity.label + ' · ' + title);
  open.setAttribute('aria-pressed', state.childDetailId === entry.id ? 'true' : 'false');
  open.onclick = function () { loadChildDetail(entry.id, { toggle: true }); };
  row.appendChild(open);
  row.appendChild(node('div', 'wf-msg-head', [
    entry.status || 'reported',
    entry.provider,
    entry.model,
    isNumber(entry.updatedAt) ? 'updated ' + age(entry.updatedAt) : ''
  ].filter(Boolean).join(' · ')));
  row.appendChild(node('p', 'wf-card-note', (entry.contextMessageCount
    ? entry.contextMessageCount + ' message' + (entry.contextMessageCount === 1 ? '' : 's') + ' of this conversation were imported as context · '
    : 'No parent context was imported · ') + text(entry.id)));
  return row;
}

export function renderChildren(host) {
  if (workerUnsupported()) {
    host.appendChild(node('p', 'wf-card-note',
      'This bridge build does not expose the subagent chat route yet, so no task can be delegated from here.'));
    return;
  }
  if (state.childrenError) host.appendChild(node('p', 'wf-card-error', state.childrenError));
  if (state.children === null || state.childrenBusy) {
    host.appendChild(node('p', 'wf-card-note', 'Reading the subagent chats recorded for this conversation…'));
    return;
  }
  if (!state.children.length) {
    host.appendChild(node('p', 'wf-empty', 'No subagent chat has been started from this conversation yet.'));
    return;
  }
  for (const entry of state.children) host.appendChild(childRow(entry));
}

export function renderChildDetail(host) {
  if (!state.childDetailId) return;
  const detail = state.childDetail;
  if (state.childBusy && !isObject(detail)) {
    host.appendChild(node('p', 'wf-card-note', 'Opening that subagent chat…'));
    return;
  }
  if (state.childError) host.appendChild(node('p', 'wf-card-error', state.childError));
  if (!isObject(detail)) return;
  const count = childContextCount(detail, childSummary(state.childDetailId));
  const pending = Array.isArray(state.childPending) ? state.childPending : [];
  const head = node('div', 'wf-panel-head');
  head.appendChild(node('span', 'wf-label', childIdentity(childSummary(state.childDetailId), detail).label + ' · ' + titleOf(detail)));
  const open = button('wf-btn ghost', pending.length ? 'Open conversation to answer' : 'Open full conversation');
  open.onclick = function () { openSession(state.childDetailId); };
  head.appendChild(open);
  host.appendChild(head);
  const job = workerJobNode(detail.job);
  if (job) host.appendChild(job);
  host.appendChild(node('p', 'wf-card-note', childStatusText(detail, count)
    + (state.childPartial ? ' · streaming' : '')
    + (pending.length ? ' · waiting for your answer' : '')));
  if (state.childBusy) host.appendChild(node('p', 'wf-card-note', 'Refreshing that subagent chat…'));
  if (pending.length) host.appendChild(node('p', 'wf-card-note',
    'This subagent chat is waiting for your answer; open it to answer without importing the question here.'));
  const list = childMessages(detail, count);
  if (!list.length && !state.childPartial) {
    host.appendChild(node('p', 'wf-empty', count
      ? 'No message beyond the ' + count + ' imported context message' + (count === 1 ? '' : 's') + ' has been recorded in this child chat yet.'
      : 'This child chat has no recorded messages yet.'));
    return;
  }
  for (const message of list) host.appendChild(childMessageNode(message));
  if (state.childPartial) host.appendChild(streamingNode(state.childPartial));
}
