// One transcript message: its head, its body and its failure notice.

import { modelShortLabel } from '../core/config.js';
import { button, node, textNode } from '../core/dom.js';
import { clock, isNumber, isObject, text } from '../core/format.js';
import { steeringDeliveryInfo, steeringDeliveryNode } from '../delivery/steering.js';
import { renderRich } from '../markdown/blocks.js';
import { branchFrom } from '../session/actions.js';
import { trajectoryPill } from './trajectory.js';
import { lastProviderUsage, usageBadge } from './usage.js';

function messageHead(roleLabel, message) {
  const full = [roleLabel, text(message.provider).trim(), text(message.model).trim(),
    isNumber(message.createdAt) ? clock(message.createdAt) : ''].filter(Boolean).join(' · ');
  const head = node('div', 'wf-msg-head', roleLabel);
  head.setAttribute('title', full);
  head.setAttribute('aria-label', full);
  const short = modelShortLabel(message.provider, message.model);
  if (short) {
    head.appendChild(textNode(' · '));
    const model = node('span', 'wf-msg-model', short);
    model.setAttribute('title', full);
    model.setAttribute('aria-label', full);
    head.appendChild(model);
  }
  if (isNumber(message.createdAt)) {
    head.appendChild(textNode(' · '));
    head.appendChild(node('span', 'wf-msg-when', clock(message.createdAt)));
  }
  const delivery = steeringDeliveryNode(message);
  if (delivery) {
    head.appendChild(textNode(' · '));
    head.appendChild(delivery);
  }
  return head;
}

/* The compact activity readout beside the pill: a terminal state is named
   explicitly and the recorded duration is summed from the step durations.
   The message body is already rendered by the time this is read, so partial
   output can never be hidden or replaced by it. */
function activityState(steps) {
  let duration = 0;
  let seen = false;
  for (const step of steps) {
    if (isNumber(step.durationMs) && step.durationMs >= 0) { duration += step.durationMs; seen = true; }
  }
  const last = steps.length ? steps[steps.length - 1] : null;
  const status = text(last && last.status).toLowerCase().trim();
  let terminal = '';
  if (/error|fail/.test(status)) terminal = 'failed';
  else if (/timeout|timed_out|timed out/.test(status)) terminal = 'timed out';
  else if (/cancel/.test(status)) terminal = 'cancelled';
  else if (status === 'interrupted') terminal = 'interrupted';
  const parts = [];
  if (terminal) parts.push(terminal);
  if (seen) parts.push((duration / 1000).toFixed(1) + 's');
  return { terminal: terminal, note: parts.join(' · ') };
}

/* The last recorded step carries the terminal state of the turn. Only the
   status word decides the wording below; the step's own error or detail text
   is never read, so nothing raw from a provider can reach the thread. */
function messageFailure(steps, hasText) {
  if (!steps.length) return '';
  const status = text(steps[steps.length - 1].status).toLowerCase().trim();
  if (status === 'error' || status === 'failed') {
    return hasText ? 'This reply stopped before completion. Saved text is below; inspect the trajectory before continuing.'
      : 'This turn failed without a recorded reply. Your messages are saved; try sending again.';
  }
  if (status === 'timeout' || status === 'timed_out' || status === 'timed out') {
    return hasText ? 'This reply timed out before completion. Saved text is below; inspect the trajectory before continuing.'
      : 'This turn timed out without a recorded reply. Your messages are saved; try sending again.';
  }
  if (status === 'interrupted') {
    return 'The bridge restarted before this reply finished. Any saved progress is kept below. Send a follow-up to continue; work is not replayed automatically.';
  }
  if (status === 'cancelled' || status === 'canceled') return 'This turn was stopped. Your messages are saved.';
  return '';
}

export function messageNode(message) {
  const role = text(message.role || 'assistant');
  const kind = role === 'user' ? 'user' : /error|notice/.test(role) ? role : '';
  const wrapper = node('article', 'wf-msg' + (kind ? ' wf-msg-' + kind : ''));
  const delivery = steeringDeliveryInfo(message);
  if (delivery) wrapper.setAttribute('data-steering-status', delivery.status);
  wrapper.appendChild(messageHead(role === 'user' ? 'You' : role === 'assistant' ? 'Assistant' : role, message));
  const steps = Array.isArray(message.trajectory) ? message.trajectory.filter(isObject) : [];
  /* An assistant message can be stored with empty content when its turn ended
     in a terminal failure. The failure text stays fixed on purpose: a raw
     provider error or diagnostic message is never read or rendered. */
  const hasText = !!String(message.content == null ? '' : message.content).trim();
  const failure = role === 'assistant' ? messageFailure(steps, hasText) : '';
  if (failure) wrapper.appendChild(node('p', 'wf-msg-fail', failure));
  if (hasText) renderRich(wrapper, message.content);
  /* The full-width step list that used to sit here duplicated the pane it
     opened. One compact pill now opens the real trajectory pane, and the
     readout beside it names a failure, timeout or cancel and its duration. */
  if (role === 'assistant' && (message.id || steps.length)) {
    const tools = node('div', 'wf-msg-tools');
    if (steps.length) {
      const activity = activityState(steps);
      const pill = trajectoryPill('message:' + text(message.id || (steps[0] && steps[0].id) || ''),
        steps, 'Trajectory · ' + steps.length);
      const summary = 'Trajectory · ' + steps.length + (steps.length === 1 ? ' step' : ' steps')
        + (activity.note ? ' · ' + activity.note : '');
      pill.setAttribute('title', summary);
      pill.setAttribute('aria-label', summary);
      tools.appendChild(pill);
      if (activity.note) tools.appendChild(node('span', 'wf-activity-note', activity.note));
      /* A finished turn keeps its reported provider usage visible beside the
         pill, so a credited attempt is never silently hidden behind it. */
      const usage = usageBadge(lastProviderUsage(steps));
      if (usage) tools.appendChild(usage);
    }
    if (message.id) {
      const branch = button('wf-link', 'Branch from here', 'branch');
      branch.setAttribute('title', 'Branch from here');
      branch.setAttribute('aria-label', 'Branch from here');
      branch.onclick = function () { branchFrom(message.id); };
      tools.appendChild(branch);
    }
    if (tools.firstChild) wrapper.appendChild(tools);
  }
  return wrapper;
}
