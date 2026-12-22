'use strict';
const { isObject } = require('../../shared/validate.cjs');
const { matchAnswers } = require('./interaction.cjs');
const { asText } = require('./strings.cjs');

/** The request's questions, reduced to the fields the UI renders. */
function normalizeQuestions(params) {
  const raw = Array.isArray(params.questions) ? params.questions : [];
  return raw.filter(isObject).map(question => ({
    id: String(question.id),
    header: asText(question.header),
    question: asText(question.question),
    options: Array.isArray(question.options)
      ? question.options.filter(isObject).map(option => ({
        label: asText(option.label),
        description: asText(option.description),
      }))
      : [],
    isSecret: question.isSecret === true,
    isOther: question.isOther === true,
  }));
}

/** Answers `item/tool/requestUserInput`: the human's answers, or an empty map when there are none. */
class QuestionHandler {
  /**
   * @param {{rpc: object, identity: object, ask: function(object): Promise<?object>}} deps
   */
  constructor({ rpc, identity, ask }) {
    this.rpc = rpc;
    this.identity = identity;
    this.ask = ask;
  }

  async resolve(id, params) {
    const p = isObject(params) ? params : {};
    const questions = normalizeQuestions(p);
    const answer = await this.ask({
      kind: 'question',
      provider: 'codex',
      nativeId: id,
      questions,
      details: {
        method: 'item/tool/requestUserInput',
        blocking: p.isBlocking === true,
        itemId: typeof p.itemId === 'string' ? p.itemId : null,
        threadId: this.identity.threadId,
        turnId: this.identity.turnId,
      },
    });
    this.rpc.reply(id, { answers: matchAnswers(questions, answer) });
  }
}

module.exports = {
  QuestionHandler,
};
