// The input controls for one question.

import { ANSWER_TEXT_LIMIT } from '../core/constants.js';
import { node } from '../core/dom.js';
import { answerValue, holdQuestionDraft, questionDraft } from './model.js';

/* One answerable question: its declared choices, an optional free-text field and a
   held draft. The draft is written on every change, so the 2s poll that rebuilds
   this card restores exactly what was picked and typed instead of clearing it. */
export function questionBlock(interactionId, question, busy, notify) {
  const block = node('div', 'wf-question');
  const head = node('div', 'wf-question-head');
  if (question.header) head.appendChild(node('span', 'wf-header', question.header));
  head.appendChild(node('span', null, question.question));
  if (!question.required) head.appendChild(node('span', 'wf-req', ' · optional'));
  block.appendChild(head);
  const held = questionDraft(interactionId, question.id);
  let box = null;
  if (question.options.length) {
    box = node('div', 'wf-options');
    const group = 'wf-opt-' + interactionId + '-' + question.id;
    for (const option of question.options) {
      const line = node('label', 'wf-option');
      const input = document.createElement('input');
      input.type = question.multiSelect ? 'checkbox' : 'radio';
      input.name = group;
      input.value = option.label;
      input.checked = held.picked.indexOf(option.label) >= 0;
      input.disabled = busy;
      input.addEventListener('change', notify);
      const body = node('span', 'wf-option-body');
      body.appendChild(node('span', 'wf-option-title', option.label));
      if (option.description) body.appendChild(node('span', 'wf-option-desc', option.description));
      line.appendChild(input);
      line.appendChild(body);
      box.appendChild(line);
    }
    block.appendChild(box);
  }
  let free = null;
  if (question.freeText) {
    free = document.createElement('textarea');
    free.className = 'wf-input';
    free.rows = 2;
    free.placeholder = question.options.length ? 'Or answer in your own words' : 'Type your answer';
    free.maxLength = ANSWER_TEXT_LIMIT;
    free.value = held.text;
    free.disabled = busy;
    free.addEventListener('input', notify);
    block.appendChild(free);
    block.appendChild(node('p', 'wf-question-note',
      'A typed answer is sent as written; the bridge accepts the choices it declared and refuses anything else.'));
  }
  function read() {
    const picked = [];
    if (box) for (const input of box.querySelectorAll('input')) if (input.checked) picked.push(input.value);
    const typed = free ? free.value.trim() : '';
    holdQuestionDraft(interactionId, question.id, picked, typed);
    return { id: question.id, value: answerValue(question, { picked: picked, text: typed }) };
  }
  return { element: block, read: read };
}

export function unsupportedQuestion(question) {
  const block = node('div', 'wf-question');
  const head = node('div', 'wf-question-head');
  if (question.header) head.appendChild(node('span', 'wf-header', question.header));
  head.appendChild(node('span', null, question.question || 'Unnamed question'));
  block.appendChild(head);
  block.appendChild(node('div', 'wf-card-unsupported', question.secret
    ? 'This question is marked secret, and this surface does not support secret answers. Nothing was sent.'
    : 'This question arrived without the id and text an answer has to name, so it cannot be answered from here. Nothing was sent.'));
  return block;
}
