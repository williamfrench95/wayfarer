// Rows for finished steps, and links to the child chats they started.

import { node } from '../core/dom.js';
import { clock, isNumber, isObject, text } from '../core/format.js';
import { state } from '../core/state.js';
import { renderRich } from '../markdown/blocks.js';
import { activityRowNode } from './activity-row.js';
import { STEP_ACTIVITY_LIMIT, activityPhase, activityRows } from './activity.js';
import { providerUsageOf, usageBadge } from './usage.js';

/* The activity block is built only from rows that survived validation; the newest
   STEP_ACTIVITY_LIMIT are shown, and a longer log says how many earlier rows it left out. */
function activityNode(step, rows) {
  if (!rows.length) return null;
  const hidden = rows.length > STEP_ACTIVITY_LIMIT ? rows.length - STEP_ACTIVITY_LIMIT : 0;
  const shown = hidden ? rows.slice(hidden) : rows;
  const phase = activityPhase(step.phase);
  const box = node('div', 'wf-activity');
  box.appendChild(node('p', 'wf-card-note',
    'Live activity · ' + shown.length + (shown.length === 1 ? ' event' : ' events')
    + (phase ? ' · current phase ' + phase : '')
    + (isNumber(step.lastProgressAt) ? ' · last progress ' + clock(step.lastProgressAt) : '')
    + (hidden ? ' · ' + hidden + ' earlier event' + (hidden === 1 ? '' : 's') + ' not shown' : '')));
  const list = node('div', 'wf-steps');
  for (const row of shown) list.appendChild(activityRowNode(row));
  box.appendChild(list);
  return box;
}

export function stepNode(step, openKey) {
  const details = node('details', 'wf-step');
  /* A reader who expanded a step keeps it open when a live pane repaints. */
  if (openKey) {
    details.open = state.trajectorySteps[openKey] === true;
    details.addEventListener('toggle', function () { state.trajectorySteps[openKey] = details.open === true; });
  }
  const rows = activityRows(step);
  const label = text(step.label || step.model || step.phase || 'step');
  const summary = [
    label,
    step.model && step.model !== label ? text(step.model) : '',
    text(step.status),
    isNumber(step.durationMs) ? (step.durationMs / 1000).toFixed(1) + 's' : '',
    rows.length ? rows.length + ' activity' : ''
  ].filter(Boolean).join(' · ');
  const summaryNode = node('summary', null, summary);
  const usage = usageBadge(providerUsageOf(step));
  if (usage) summaryNode.appendChild(usage);
  details.appendChild(summaryNode);
  const body = node('dl');
  const fields = ['id', 'model', 'status', 'startedAt', 'durationMs', 'detail', 'error', 'kind'];
  for (const key of fields) {
    const value = step[key];
    if (value === undefined || value === null || value === '') continue;
    body.appendChild(node('dt', null, key));
    body.appendChild(node('dd', null, key === 'startedAt' ? clock(value) : text(value)));
  }
  if (body.firstChild) details.appendChild(body);
  const activity = activityNode(step, rows);
  if (activity) details.appendChild(activity);
  return details;
}

/* A step is a tool or agent event. A child conversation is shown only when
   the recorded step actually carries message objects, so the pane never
   reconstructs a subagent chat that was not written down. */
const CHILD_FIELDS = ['messages', 'childMessages', 'transcript', 'childTranscript', 'childChat'];

export function stepChildChat(step) {
  for (const field of CHILD_FIELDS) {
    const raw = step[field];
    if (!Array.isArray(raw)) continue;
    const list = raw.filter(function (entry) {
      return isObject(entry)
        && (typeof entry.content === 'string' || typeof entry.text === 'string' || typeof entry.message === 'string');
    });
    if (list.length) return { field: field, list: list };
  }
  return null;
}

export function childChatNode(entry) {
  const box = node('div', 'wf-step');
  const role = text(entry.role || entry.author || entry.type || 'entry');
  const meta = [
    role,
    text(entry.provider),
    text(entry.model),
    isNumber(entry.createdAt) ? clock(entry.createdAt) : ''
  ].filter(Boolean).join(' · ');
  box.appendChild(node('div', 'wf-msg-head', meta));
  const content = typeof entry.content === 'string' ? entry.content
    : typeof entry.text === 'string' ? entry.text : text(entry.message);
  renderRich(box, content);
  return box;
}
