// Reads permission requests and questions, and holds their draft answers.

import { ANSWER_TEXT_LIMIT, INTERACTION_FACT_LIMIT, OPTION_LIMIT, QUESTION_LIMIT } from '../core/constants.js';
import { isObject, text } from '../core/format.js';
import { state } from '../core/state.js';

export function interactionKind(card) {
  const raw = text(card.kind || card.type || card.category).toLowerCase();
  if (raw.indexOf('perm') >= 0 || raw.indexOf('approv') >= 0 || raw.indexOf('allow') >= 0) return 'permission';
  return 'question';
}

/* One declared choice. The label is the identity the backend validates an answer
   against, so it is what a card submits; a choice without a label is dropped. */
function questionOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const options = [];
  for (const entry of raw) {
    if (options.length >= OPTION_LIMIT) break;
    const label = isObject(entry)
      ? text(entry.label || entry.value || entry.title || entry.text).trim()
      : text(entry).trim();
    if (!label) continue;
    if (options.some(function (known) { return known.label === label; })) continue;
    options.push({
      label: label.slice(0, ANSWER_TEXT_LIMIT),
      description: isObject(entry) ? text(entry.description || entry.detail || entry.help || entry.summary) : '',
      other: isObject(entry) && entry.isOther === true
    });
  }
  return options;
}

/* questions[] is the backend's normalized question record. `freeText` is its own
   opt-in, `required` defaults to true, and a secret question is never answered
   here: the surface shows it as unsupported instead of guessing a client. */
export function interactionQuestions(card) {
  const raw = Array.isArray(card.questions) ? card.questions : [];
  const questions = [];
  for (const entry of raw) {
    if (questions.length >= QUESTION_LIMIT) break;
    if (!isObject(entry)) continue;
    const id = text(entry.id || entry.questionId || entry.key).trim().slice(0, 64);
    const question = text(entry.question || entry.text || entry.prompt || entry.title);
    const options = questionOptions(entry.options);
    const secret = entry.secret === true || entry.password === true || entry.sensitive === true;
    const other = entry.isOther === true || options.some(function (option) { return option.other === true; });
    questions.push({
      id: id,
      header: text(entry.header),
      question: question,
      options: options,
      multiSelect: entry.multiSelect === true,
      required: entry.required !== false,
      freeText: !secret && (entry.freeText === true || entry.allowFreeText === true || other),
      secret: secret,
      supported: !!id && !!question && !secret
    });
  }
  return questions;
}

export function questionDraft(interactionId, questionId) {
  const held = state.answerDrafts[interactionId];
  const entry = held ? held[questionId] : null;
  return {
    picked: isObject(entry) && Array.isArray(entry.picked) ? entry.picked.slice(0, OPTION_LIMIT) : [],
    text: isObject(entry) && typeof entry.text === 'string' ? entry.text.slice(0, ANSWER_TEXT_LIMIT) : ''
  };
}

export function holdQuestionDraft(interactionId, questionId, picked, typed) {
  let held = state.answerDrafts[interactionId];
  if (!isObject(held)) { held = {}; state.answerDrafts[interactionId] = held; }
  held[questionId] = { picked: picked.slice(0, OPTION_LIMIT), text: String(typed || '').slice(0, ANSWER_TEXT_LIMIT) };
}

export function dropAnswerDraft(interactionId) {
  delete state.answerDrafts[interactionId];
}

/* The one value an answer can carry for this question, or null when unanswered.
   A typed answer replaces an "other" choice; the shipped bridge validates every
   answer against its declared labels and refuses anything else, and that refusal
   is shown verbatim while the draft stays in place. */
export function answerValue(question, entry) {
  const picked = Array.isArray(entry.picked) ? entry.picked : [];
  const typed = String(entry.text || '').trim().slice(0, ANSWER_TEXT_LIMIT);
  function isOther(label) {
    for (const option of question.options) if (option.label === label) return option.other === true;
    return false;
  }
  if (question.multiSelect) {
    const values = [];
    for (const label of picked) {
      if (typed && isOther(label)) {
        if (values.indexOf(typed) < 0) values.push(typed);
      } else if (values.indexOf(label) < 0) {
        values.push(label);
      }
    }
    if (typed && !picked.length && question.freeText && values.indexOf(typed) < 0) values.push(typed);
    return values.length ? values : null;
  }
  if (question.freeText && typed && (!picked.length || isOther(picked[0]))) return typed;
  return picked.length ? picked[0] : null;
}

export function interactionFacts(card) {
  const source = isObject(card.details) ? card.details : isObject(card.operation) ? card.operation : isObject(card.metadata) ? card.metadata : null;
  const facts = [];
  if (source) {
    /* Every bounded key of the payload is shown, in full: the trusted Build
       approval's concrete operation, target, refs, title, expected SHA and
       complete PR body must never be silently dropped or truncated. A
       nested value renders as its JSON, never as "[object Object]". */
    for (const key of Object.keys(source).slice(0, INTERACTION_FACT_LIMIT)) {
      const value = source[key];
      if (value === undefined || value === null || value === '') continue;
      facts.push({ label: key, value: text(value) });
    }
  }
  if (isObject(card.details) && Array.isArray(card.details.files)) {
    facts.push({ label: 'files', value: card.details.files.slice(0, 20).map(text).join(', ') });
  }
  return facts;
}

export function interactionTitle(card) {
  return text(card.title || card.question || card.prompt || card.text || card.action
    || 'The backend is waiting for your decision');
}
