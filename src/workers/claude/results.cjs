'use strict';
// Result assembly: choosing the final text/model, the shape of every settled
// result, and classification of failure text into rejected/quota/error.

const { isObject } = require('../../shared/validate.cjs');
const { ERROR_LIMIT, TEXT_LIMIT } = require('./limits.cjs');
const { cleanText } = require('./text.cjs');
const QUOTA_SIGNAL = /quota|rate.?limit|usage limit|too many requests|\b429\b|budget exceeded/i;
const REJECT_SIGNAL = /unauthor|authenticat|invalid api key|api key|forbidden|not permitted|permission|\b401\b|\b403\b|invalid model|model not found|unknown model|unsupported model|\b404\b|denied|refused/i;

function chooseText(collected, resultText) {
  if (collected && resultText) {
    if (resultText.startsWith(collected)) return resultText;
    if (collected.startsWith(resultText)) return collected;
    return collected;
  }
  return collected || resultText || '';
}

function modelFromResult(message) {
  if (typeof message?.model === 'string' && message.model) return message.model;
  if (isObject(message?.modelUsage)) {
    const keys = Object.keys(message.modelUsage);
    if (keys.length === 1) return keys[0];
  }
  return null;
}

function failureText(state) {
  return cleanText([
    state.error,
    state.resultError,
    state.result?.subtype,
    state.result?.error,
  ].filter(Boolean).join(' '), ERROR_LIMIT);
}

function finalText(state) {
  const collected = state.streamText || state.assistantTexts.join('');
  // A steered run can carry several native rounds, each with its own result.
  // The last result stays on `resultText` for the failure paths; when more than
  // one round settled, every round's text is joined so a queued round's answer
  // is never dropped from the turn.
  const rounds = Array.isArray(state.resultTexts) && state.resultTexts.length > 1
    ? state.resultTexts.join('\n')
    : state.resultText;
  return cleanText(chooseText(collected, rounds), TEXT_LIMIT);
}

function finalModel(state, requestedModel) {
  if (state.model) return state.model;
  const fromResult = state.result ? modelFromResult(state.result) : null;
  if (fromResult) return fromResult;
  const usageKeys = isObject(state.result?.modelUsage) ? Object.keys(state.result.modelUsage) : [];
  if (requestedModel && usageKeys.includes(requestedModel)) return requestedModel;
  return requestedModel || null;
}

function resultOf(kind, state, requestedModel, error) {
  const output = {
    text: finalText(state),
    model: finalModel(state, requestedModel),
    usage: state.resultUsage || state.assistantUsage || null,
    kind,
  };
  // Publish the CLI's session id when it was discovered, otherwise echo the
  // caller's requested handle back on runs that never reached the CLI. A run
  // with neither leaves the field absent so a backend never stores a
  // placeholder as resumable.
  const session = state.session;
  const nativeSessionId = session?.id || session?.requested || null;
  if (nativeSessionId) output.nativeSessionId = nativeSessionId;
  // The enforcement the run actually had, so a backend can label it honestly:
  // `native-sandbox` (SDK sandbox confirmed), `harness-permissions` (permission
  // prompts and scope checks only), or `read-only` (Plan).
  if (state.boundary) output.boundary = state.boundary;
  if (Array.isArray(state.sessionRules) && state.sessionRules.length) output.sessionRules = state.sessionRules.map(rule => ({ ...rule }));
  if (error) output.error = error;
  return output;
}

function classifyFailure(text) {
  if (REJECT_SIGNAL.test(text)) return 'rejected';
  if (QUOTA_SIGNAL.test(text)) return 'quota';
  return 'error';
}

module.exports = { modelFromResult, failureText, finalText, resultOf, classifyFailure };
