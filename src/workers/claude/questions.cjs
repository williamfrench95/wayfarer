'use strict';
// AskUserQuestion normalization: bounded questions/options going out to the
// cockpit and the answer lookup coming back, so a malformed reply never
// reaches the model.

const { isObject } = require('../../shared/validate.cjs');
const { cleanText } = require('./text.cjs');
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function normalizeOption(option) {
  if (typeof option === 'string') {
    const label = cleanText(option, 512);
    return label ? { label, description: '' } : null;
  }
  if (!isObject(option)) return null;
  const label = cleanText(option.label, 512);
  if (!label) return null;
  return { label, description: cleanText(option.description, 1024) };
}

/**
 * Normalize the SDK's AskUserQuestion shape without inventing an answer.
 *
 * The cockpit broker's `questionsOf` requires a stable per-question `id` of at
 * most 64 characters and answers by that id, so each question gets a positional
 * `q1`, `q2`, ... that cannot shift when a malformed sibling is dropped. Claude's
 * dialog always offers its automatic "Other" answer, and the broker refuses
 * free text on a question that never declared it, so every question is published
 * with `allowFreeText: true`.
 */
function normalizeQuestion(question, index) {
  if (!isObject(question)) return null;
  const text = cleanText(question.question, 4096);
  if (!text) return null;
  const options = Array.isArray(question.options)
    ? question.options.map(normalizeOption).filter(Boolean)
    : [];
  return {
    id: `q${index + 1}`,
    question: text,
    header: cleanText(question.header, 256),
    multiSelect: question.multiSelect === true || question.multi_select === true,
    allowFreeText: true,
    options,
  };
}

function normalizeQuestions(input) {
  const questions = isObject(input) && Array.isArray(input.questions) ? input.questions : [];
  return questions.map((question, index) => normalizeQuestion(question, index)).filter(Boolean);
}

/**
 * One answer entry as text. The broker returns a chosen label as a plain string
 * and free text as `{ text }` so the two can never be confused, so both shapes
 * have to resolve here.
 */
function answerEntryText(value) {
  if (typeof value === 'string') return cleanText(value, 4096);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!isObject(value)) return '';
  for (const key of ['text', 'label', 'value']) {
    if (typeof value[key] === 'string') {
      const text = cleanText(value[key], 4096);
      if (text) return text;
    }
  }
  return '';
}

function answerValue(value, multiSelect) {
  if (Array.isArray(value)) {
    const values = value.map(answerEntryText).filter(Boolean);
    if (!values.length) return null;
    return multiSelect ? values.join(', ') : values[0];
  }
  const text = answerEntryText(value);
  return text || null;
}

function lookupAnswer(answers, question) {
  if (!isObject(answers)) return undefined;
  // The broker answers by the id we published (`q1`, `q2`, ...); the question
  // text and header stay accepted so a caller can answer without ids.
  const keys = [question.id, question.question, question.header];
  for (const key of keys) {
    if (!key) continue;
    if (hasOwn(answers, key)) return answers[key];
  }
  const lowered = new Map();
  for (const [key, value] of Object.entries(answers)) lowered.set(cleanText(key, 4096).toLowerCase(), value);
  for (const key of keys) {
    if (!key) continue;
    const value = lowered.get(cleanText(key, 4096).toLowerCase());
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Build the map the SDK expects: full question text -> one string per question. */
function buildAnswers(questions, answers) {
  const result = {};
  for (const question of questions) {
    const value = answerValue(lookupAnswer(answers, question), question.multiSelect);
    if (!value) return null;
    result[question.question] = value;
  }
  return result;
}

module.exports = { normalizeQuestions, buildAnswers };
