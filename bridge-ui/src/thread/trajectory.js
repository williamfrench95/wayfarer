// The trajectory pill in the thread and the detail panel it opens.

import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { isObject, text } from '../core/format.js';
import { renderThread } from '../core/repaint.js';
import { state } from '../core/state.js';
import { setContext } from '../layout/drawers.js';
import { workerJobNode } from '../workers/children.js';
import { childChatNode, stepChildChat, stepNode } from './steps.js';

/* The pane lives beside the three auto-rendered Context panels, so a poll
   that rewrites them cannot take the selected trajectory away. */
function trajectoryBody() {
  if (el.trajectoryBody && el.trajectoryPanel && el.trajectoryPanel.parentNode === el.context) return el.trajectoryBody;
  if (!el.context) return null;
  const panel = node('div', 'wf-panel');
  const head = node('div', 'wf-panel-head');
  const tab = button('wf-btn ghost', 'Trajectory');
  tab.setAttribute('aria-pressed', 'true');
  tab.onclick = function () { setTrajectoryFocus(null); };
  head.appendChild(tab);
  const close = button('wf-link', 'Close');
  close.onclick = function () { setTrajectoryFocus(null); };
  head.appendChild(close);
  panel.appendChild(head);
  const body = node('div', 'wf-steps');
  panel.appendChild(body);
  el.context.appendChild(panel);
  el.trajectoryPanel = panel;
  el.trajectoryBody = body;
  return body;
}

export function dropTrajectoryPanel() {
  if (el.trajectoryPanel && el.trajectoryPanel.parentNode === el.context) el.context.removeChild(el.trajectoryPanel);
  el.trajectoryPanel = null;
  el.trajectoryBody = null;
  if (el.workerPanel && el.workerPanel.parentNode === el.context) el.context.insertBefore(el.workerPanel, el.context.firstChild);
}

function placeContextPanelFirst(panel) {
  if (panel && el.context && panel.parentNode === el.context && el.context.firstChild !== panel) {
    el.context.insertBefore(panel, el.context.firstChild);
  }
}

/* The steps the pane is showing. A live focus keeps reading the running
   turn's own trajectory, so the Context drawer refreshes while the turn is
   active instead of freezing the snapshot it was opened with. A turn that
   has since finished falls back to the last snapshot taken while it ran. */
function focusIsLive(focus) {
  return !!(focus && focus.live && state.turn && ('turn:' + text(state.turn.id || '')) === focus.id);
}

function focusSteps(focus) {
  if (!focus) return [];
  if (focusIsLive(focus)) return Array.isArray(state.turn.trajectory) ? state.turn.trajectory.filter(isObject) : [];
  return Array.isArray(focus.steps) ? focus.steps : [];
}

function renderTrajectoryPanel(options) {
  const focus = state.trajectoryFocus;
  const body = el.trajectoryBody;
  if (!focus || !body) return;
  const live = focusIsLive(focus);
  const steps = focusSteps(focus);
  /* A live refresh keeps the reader's place; opening the pane still starts
     at the top, which setTrajectoryFocus asks for by resetting scroll. */
  const keep = options && options.keepScroll && el.context ? el.context.scrollTop : 0;
  clear(body);
  body.appendChild(node('p', 'wf-card-note',
    'Recorded by the bridge for ' + (focus.label ? focus.label + ' · ' : '')
    + steps.length + (steps.length === 1 ? ' step' : ' steps')
    + (live ? ' · still running, refreshing with the conversation' : '')
    + '. A step is a tool or agent event from this conversation; a child chat is shown only where the record carries one, and nothing is reconstructed here.'));
  const job = focus.sessionId === state.activeId ? workerJobNode(state.session && state.session.job) : null;
  if (job) body.appendChild(job);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    body.appendChild(stepNode(step, focus.id + '#' + text(step.id || index)));
    const child = stepChildChat(step);
    if (!child) {
      body.appendChild(node('p', 'wf-card-note',
        'Tool event details only — this step reports no child chat, so no child transcript is shown.'));
      continue;
    }
    body.appendChild(node('p', 'wf-card-note',
      'Child chat recorded on this step (' + child.field + '), shown exactly as reported.'));
    const list = node('div', 'wf-steps');
    for (const entry of child.list) list.appendChild(childChatNode(entry));
    body.appendChild(list);
  }
  if (keep && el.context) el.context.scrollTop = keep;
}

/* Called from render() on every poll: a live pane repaints from the newest
   trajectory, a snapshot pane is left exactly where the reader put it. */
export function refreshLiveTrajectory() {
  const focus = state.trajectoryFocus;
  if (!focus || (!focus.live && !isObject(state.session && state.session.job))) return;
  if (!el.trajectoryBody || !el.trajectoryPanel || el.trajectoryPanel.parentNode !== el.context) return;
  if (focusIsLive(focus)) focus.steps = focusSteps(focus);
  renderTrajectoryPanel({ keepScroll: true });
}

export function setTrajectoryFocus(focus) {
  state.trajectoryFocus = focus || null;
  if (!state.trajectoryFocus) {
    dropTrajectoryPanel();
    renderThread();
    return;
  }
  if (trajectoryBody()) {
    setContext(true);
    renderTrajectoryPanel();
    placeContextPanelFirst(el.trajectoryPanel);
    if (el.context) el.context.scrollTop = 0;
  }
  renderThread();
}

/* A pill carries a snapshot of the steps it was built from: polling may
   replace the message list, but the pane keeps showing what was selected. */
export function trajectoryPill(focusId, steps, label) {
  const active = !!(state.trajectoryFocus && state.trajectoryFocus.id === focusId);
  const pill = button('wf-btn ghost', label);
  pill.setAttribute('aria-pressed', active ? 'true' : 'false');
  pill.onclick = function () {
    const next = active ? null : {
      id: focusId, steps: steps, label: label, sessionId: state.activeId
    };
    /* The pill reports its own press before the thread repaints, so the
       control a reader just pressed is never left reading the old state. */
    pill.setAttribute('aria-pressed', next ? 'true' : 'false');
    setTrajectoryFocus(next);
  };
  return pill;
}
