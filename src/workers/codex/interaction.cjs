'use strict';
// INTERACTIONS. `onInteraction(payload)` is awaited, so a UI may resolve the
// question later while the JSON-RPC request stays pending (the reader keeps
// draining notifications meanwhile). It returns
// `{answers?: {<questionId>: string[]|[string]}, decision?: "allow"|"deny"|"cancel"}`.
// A throwing handler, a missing handler, or an unusable answer is treated as
// "no answer": questions get an empty answer map and approvals are denied.
const { isObject } = require('../../shared/validate.cjs');

/**
 * Bind the caller's `onInteraction` handler. The returned `ask(payload)` never rejects: a missing
 * handler, a throwing handler or a non-object answer all resolve `null`, which every caller treats
 * as "no answer" and therefore fails closed.
 */
function createAsk(onInteraction) {
  return payload => {
    if (!onInteraction) return Promise.resolve(null);
    return Promise.resolve()
      .then(() => onInteraction(payload))
      .then(answer => (isObject(answer) ? answer : null))
      .catch(() => null);
  };
}

function decisionOf(answer) {
  const decision = answer && answer.decision;
  if (decision === 'allow' || decision === 'deny' || decision === 'cancel') return decision;
  return 'deny';
}

/**
 * Map the UI answer onto the request's own question ids. Unknown ids are
 * dropped, so a stale or malicious answer cannot invent a question.
 */
function matchAnswers(questions, answer) {
  const supplied = isObject(answer) && isObject(answer.answers) ? answer.answers : {};
  const answers = {};
  for (const question of questions) {
    const value = supplied[question.id];
    const list = Array.isArray(value) ? value : (isObject(value) && Array.isArray(value.answers) ? value.answers : null);
    if (!list) continue;
    const strings = list.map(entry => String(entry)).filter(entry => entry.length > 0);
    if (strings.length) answers[question.id] = { answers: strings };
  }
  return answers;
}

module.exports = {
  createAsk,
  decisionOf,
  matchAnswers,
};
