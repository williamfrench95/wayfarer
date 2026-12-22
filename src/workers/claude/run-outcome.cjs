'use strict';
// Turns the settled run state into its one result. The checks run in a fixed
// priority: cancellation, policy violations, a failed interaction, provider
// failure, an undelivered steering message, an empty answer, success. The
// first that applies wins, so an earlier, more specific cause is never masked.

const { ERROR_LIMIT } = require('./limits.cjs');
const { SDK_PACKAGE, isMissingSdkError } = require('./sdk.cjs');
const { cleanText } = require('./text.cjs');
const { classifyFailure, failureText, finalText, resultOf } = require('./results.cjs');

/** The `tool_not_allowed` message: names the denied tools and what the profile does permit. */
function violationMessage(violations, { plan }) {
  if (plan.nativeProfile) return 'Claude requested a tool outside the native execution policy.';
  const unique = new Set(violations);
  const names = [...unique].map(name => `"${name}"`).join(', ');
  const planningNote = plan.planningSeam
    ? ` The ${plan.planningBuildSeam ? 'Build' : 'read-only'} planning tools ${plan.planningToolNames.join(' and ')} are also permitted.`
    : '';
  return `Claude requested disallowed tool${violations.length > 1 || unique.size > 1 ? 's' : ''} ${names}. Only Read, Glob, Grep, AskUserQuestion${plan.planMode ? ' and ExitPlanMode' : ''} are permitted.${planningNote}`;
}

function providerFailure(state, requestedModel) {
  const text = failureText(state);
  let kind = classifyFailure(text);
  if (kind === 'error' && state.quota) kind = 'quota';
  const code = kind === 'quota' ? 'quota' : (kind === 'rejected' ? 'rejected' : 'error');
  return { kind, result: resultOf(kind, state, requestedModel, { code, message: text || 'Claude interactive run failed.' }) };
}

/**
 * Settle a run after the stream loop. Resolves `{ kind, result }`; the caller
 * closes the trajectory with `kind`.
 */
function settleRun({ state, requestedModel, plan, cancellation, gate, broker, steering }) {
  const fail = (kind, error) => ({ kind, result: resultOf(kind, state, requestedModel, error) });
  if (cancellation.cancelled) {
    return fail('error', { code: 'aborted', message: 'Claude interactive run was cancelled.' });
  }
  if (gate.violations.length) {
    return fail('rejected', { code: 'tool_not_allowed', message: violationMessage(gate.violations, { plan }) });
  }
  if (broker.failure) return fail('rejected', broker.failure);
  if (state.error || state.resultError || state.quota) return providerFailure(state, requestedModel);
  // Honest accounting for the completion race: a steering message that was
  // admitted into the queue but never pulled by the native input pump did not
  // reach the model. Never report that turn as a clean success.
  if (steering && steering.undeliveredCount > 0) {
    return fail('error', {
      code: 'steer_undelivered',
      message: 'A steering message was admitted but the Claude stream ended before the native input pump read it.',
    });
  }
  if (!finalText(state)) return fail('error', { code: 'empty_response', message: 'Claude returned no assistant text.' });
  return { kind: 'ok', result: resultOf('ok', state, requestedModel) };
}

/**
 * Map an error thrown while driving the stream to its terminal result, or
 * null when the run should fall through to the ordinary settle path (a
 * cancellation, or a provider error recorded on `state.error`).
 */
function streamErrorOutcome(error, { state, requestedModel, cancellation }) {
  const fail = (code, message) => ({ kind: 'error', result: resultOf('error', state, requestedModel, { code, message }) });
  if (isMissingSdkError(error)) {
    return fail('dependency_missing', cleanText(error.message || `Install ${SDK_PACKAGE}.`));
  }
  // The callback failures below are already recorded on state.error; report
  // them under their own code instead of reclassifying them as a provider failure.
  if (error?.code === 'session_callback_failed') {
    return fail('session_callback_failed', state.error || 'The onSession callback failed.');
  }
  // A resumed conversation that forked must not be reported as success.
  if (error?.code === 'session_mismatch') {
    return fail('session_mismatch', state.error || 'Claude resumed a different session than requested.');
  }
  // The backend could not register its steering control, so the run would
  // silently drop every mid-run message. Fail loudly instead.
  if (error?.code === 'control_callback_failed') {
    return fail('control_callback_failed', state.error || 'The onControl callback failed.');
  }
  if (cancellation.externalAborted || cancellation.cancelled || error?.name === 'AbortError') {
    cancellation.abort();
  } else {
    state.error = cleanText(error?.message || error || 'Claude interactive run failed.', ERROR_LIMIT);
  }
  return null;
}

module.exports = { settleRun, streamErrorOutcome };
