// The card for one permission request or one set of questions.

import { button, node } from '../core/dom.js';
import { isObject, text } from '../core/format.js';
import { state } from '../core/state.js';
import { interactionFacts, interactionKind, interactionQuestions, interactionTitle } from './model.js';
import { questionBlock, unsupportedQuestion } from './question-block.js';
import { submitInteraction } from './submit.js';

function appendFacts(wrapper, card, kind) {
  const facts = interactionFacts(card);
  if (!facts.length) return;
  const dl = node('dl', 'wf-facts');
  for (const fact of facts) {
    dl.appendChild(node('dt', null, fact.label));
    dl.appendChild(node('dd', null, fact.value));
  }
  if (kind !== 'permission') { wrapper.appendChild(dl); return; }
  const disclosure = node('details', 'wf-permission-details');
  disclosure.appendChild(node('summary', null, 'Technical details'));
  disclosure.appendChild(dl);
  wrapper.appendChild(disclosure);
}

function appendUnaddressable(wrapper, actions) {
  wrapper.setAttribute('data-state', 'failed');
  wrapper.appendChild(node('div', 'wf-card-error',
    'This request has no interaction id in the session payload, so it cannot be answered from here. Nothing was sent.'));
  const reload = button('wf-btn', 'Reload to refresh');
  reload.onclick = function () { window.location.reload(); };
  actions.appendChild(reload);
}

function decisionButton(className, label, id, decision, busy) {
  const control = button(className, label);
  control.disabled = busy;
  control.onclick = function () { submitInteraction(id, { decision: decision }); };
  return control;
}

function appendPermission(wrapper, actions, card, id, busy) {
  const details = isObject(card.details) ? card.details : {};
  if (details.reason && details.reason !== interactionDetail(card))
    wrapper.appendChild(node('p', null, details.reason));
  if (details.requestedAccess)
    wrapper.appendChild(node('pre', 'wf-permission-scope', details.requestedAccess));
  else if (details.command)
    wrapper.appendChild(node('pre', 'wf-permission-scope', details.command));
  if (details.grantRoot)
    wrapper.appendChild(node('p', null, 'Folder: ' + details.grantRoot));
  actions.appendChild(decisionButton('wf-btn primary', 'Allow once', id, 'allow', busy));
  if (details.canAllowSession === true && (card.provider === 'codex' || card.provider === 'claude')) {
    actions.appendChild(decisionButton('wf-btn', 'Allow for session', id, 'allow_session', busy));
    wrapper.appendChild(node('p', 'wf-card-note', details.sessionRule
      ? 'Allow for session covers: ' + details.sessionRule + '. It lasts for this chat’s native session only and is never written to settings.'
      : 'Session approval applies to this requested access in the current native session. A new session or runtime restart may require approval again.'));
  }
  actions.appendChild(decisionButton('wf-btn danger', 'Deny', id, 'deny', busy));
  wrapper.appendChild(node('p', 'wf-card-note', 'Choose an approval to continue. Deny refuses this request.'));
}

/* The answers that name a value now, keyed by question id. */
function collectAnswers(readers) {
  const answers = {};
  for (const read of readers) {
    const entry = read();
    if (!isObject(entry) || entry.value === null || entry.value === undefined) continue;
    if (Array.isArray(entry.value) && !entry.value.length) continue;
    answers[entry.id] = entry.value;
  }
  return answers;
}

function appendQuestions(wrapper, actions, card, id, busy) {
  const questions = interactionQuestions(card);
  const readers = [];
  const required = [];
  const submit = button('wf-btn primary', 'Send answer');
  /* Sending needs every required answer, and at least one answer in all. */
  function sync() {
    const answers = collectAnswers(readers);
    const missing = required.some(function (wanted) { return !Object.prototype.hasOwnProperty.call(answers, wanted); });
    submit.disabled = busy || missing || !Object.keys(answers).length;
  }
  for (const question of questions) {
    if (!question.supported) {
      wrapper.appendChild(unsupportedQuestion(question));
      continue;
    }
    const rendered = questionBlock(id, question, busy, sync);
    readers.push(rendered.read);
    if (question.required) required.push(question.id);
    wrapper.appendChild(rendered.element);
  }
  if (!readers.length) {
    wrapper.appendChild(node('div', 'wf-card-unsupported', questions.length
      ? 'No question in this request can be answered from this surface, so nothing was sent.'
      : 'This request published no questions, so no answer can be named for it. Nothing was sent.'));
    return;
  }
  submit.onclick = function () {
    const answers = collectAnswers(readers);
    if (Object.keys(answers).length) submitInteraction(id, { answers: answers });
  };
  actions.appendChild(submit);
  wrapper.appendChild(node('p', 'wf-card-note', 'Your answer is only sent when you press the button.'));
  sync();
}

function interactionDetail(card) {
  return text(card.body || card.description || card.detail || card.message);
}

export function interactionCard(card) {
  const kind = interactionKind(card);
  const id = text(card.id || card.interactionId);
  const wrapper = node('div', 'wf-card');
  wrapper.setAttribute('data-kind', kind);
  const current = state.submitting[id];
  if (current) wrapper.setAttribute('data-state', current);
  wrapper.appendChild(node('div', 'wf-card-kind', kind === 'permission' ? 'Permission requested' : 'Question from the backend'));
  wrapper.appendChild(node('h2', null, interactionTitle(card)));
  const detail = interactionDetail(card);
  if (detail && detail !== interactionTitle(card)) wrapper.appendChild(node('p', null, detail));
  appendFacts(wrapper, card, kind);
  const actions = node('div', 'wf-card-actions');
  if (!id) appendUnaddressable(wrapper, actions);
  else if (kind === 'permission') appendPermission(wrapper, actions, card, id, !!current);
  else appendQuestions(wrapper, actions, card, id, !!current);
  wrapper.appendChild(actions);
  const failure = state.interactionErrors[id];
  if (failure) wrapper.appendChild(node('div', 'wf-card-error', failure));
  return wrapper;
}
