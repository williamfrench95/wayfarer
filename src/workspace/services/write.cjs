'use strict';

const https = require('node:https');
const { isObject } = require('../../shared/validate.cjs');
const { DEFAULTS, LIMITS, USER_AGENT } = require('./constants.cjs');
const { createCallBudget } = require('./call-budget.cjs');
const { ServiceError } = require('./errors.cjs');
const { lookupAuthorization, defaultGitCredential, defaultReadNetlifyToken } = require('./provider-auth.cjs');
const {
  argumentsOf,
  failure,
  scopeDenial,
  seedOutcome,
  writeFailure,
  writeReject,
} = require('./outcomes.cjs');
const { planWriteRequest } = require('./requests.cjs');
const { SHA_SHAPE } = require('./shapes.cjs');
const { bounded, summarizeWrite } = require('./summaries.cjs');
const { boundText, clampInt } = require('./text.cjs');
const { defaultHttpSend } = require('./transport.cjs');
const { validateServiceWriteArgs } = require('./validate-write.cjs');

/*
 * Transport-level codes whose write outcome is genuinely unknown: the request
 * may have reached the provider and been applied. A write is never retried and
 * is never reported as a definite failure for one of these.
 */
const AMBIGUOUS_WRITE_CODES = Object.freeze([
  'timeout', 'aborted', 'transport_error', 'response_too_large',
  'service_error', 'redirect_blocked', 'bad_response',
]);

const CHECK_REMOTE = '; the write may have been applied - check remote state before retry';

function injected(option, fallback) {
  return typeof option === 'function' ? option : fallback;
}

function unknownOutcome(outcome, message) {
  return writeFailure(outcome, 'write_outcome_unknown', message, true);
}

// Status-level verdicts. 3xx and 5xx are ambiguous; a 4xx is the provider
// demonstrably refusing, so the write did not happen. Null means a 2xx.
function statusFailure({ outcome, plan, response }) {
  if (!response || !Number.isFinite(response.status)) {
    return unknownOutcome(outcome, 'no HTTP status was returned' + CHECK_REMOTE);
  }
  if (response.status >= 300 && response.status < 400) {
    return writeFailure(outcome, 'redirect_blocked', 'refused redirect status ' + response.status + '; the redirect was not followed - verify remote state before retry', true);
  }
  if (response.status >= 500) {
    return unknownOutcome(outcome, plan.host + ' returned status ' + response.status + CHECK_REMOTE);
  }
  if (response.status < 200 || response.status >= 300) {
    return writeReject(outcome, 'http_error', plan.host + ' rejected the write with status ' + response.status);
  }
  return null;
}

function mergeAcknowledgementFailure(outcome, payload, status) {
  if (!isObject(payload) || (payload.merged !== true && payload.merged !== false)) {
    return unknownOutcome(outcome, 'the provider accepted the merge with status ' + status + ' but returned no clear merge result; check remote state before retry');
  }
  if (payload.merged === false) {
    return writeReject(outcome, 'merge_not_completed', 'the merge was not completed: ' + bounded(payload.message, 200));
  }
  if (typeof payload.sha !== 'string' || payload.sha === '') {
    return unknownOutcome(outcome, 'the merge reported success but no resulting sha; check remote state before retry');
  }
  return null;
}

function pullRequestAcknowledged(payload) {
  return isObject(payload)
    && Number.isFinite(payload.number) && payload.number > 0
    && typeof payload.html_url === 'string' && payload.html_url !== ''
    && payload.head && typeof payload.head.sha === 'string' && SHA_SHAPE.test(payload.head.sha);
}

/*
 * A 2xx alone is not completion. Each operation must acknowledge itself in the
 * response shape, or the outcome is reported as unknown rather than a fake
 * success with null fields.
 */
function acknowledgementFailure({ outcome, plan, payload, status }) {
  if (plan.operation === 'pull_request_merge') return mergeAcknowledgementFailure(outcome, payload, status);
  if (plan.provider === 'github') {
    if (pullRequestAcknowledged(payload)) return null;
    return unknownOutcome(outcome, 'the provider accepted the write with status ' + status + ' but returned no pull request acknowledgement (number, html_url, head sha); check remote state before retry');
  }
  if (!isObject(payload) || typeof payload.id !== 'string' || payload.id === '') {
    return unknownOutcome(outcome, 'the provider accepted the build with status ' + status + ' but returned no build id; check remote state before retry');
  }
  return null;
}

function outcomeFromResponse({ outcome, plan, response }) {
  outcome.status = response && Number.isFinite(response.status) ? response.status : null;
  const refusal = statusFailure({ outcome, plan, response });
  if (refusal) return refusal;

  let payload;
  try {
    payload = JSON.parse(response.body);
  } catch {
    return unknownOutcome(outcome, 'the provider accepted the write with status ' + response.status + ' but returned no JSON; check remote state before retry');
  }
  const unacknowledged = acknowledgementFailure({ outcome, plan, payload, status: response.status });
  if (unacknowledged) return unacknowledged;

  outcome.text = boundText(summarizeWrite(plan, payload));
  return outcome;
}

async function performWrite({ outcome, value, options, signal, budgetMs, httpWrite, gitCredential, readNetlifyToken, transport }) {
  const plan = planWriteRequest(value);
  outcome.provider = plan.provider;
  outcome.kind = plan.operation;
  // Label exactly what the approval covers (for build_create: the site's
  // default production build).
  if (plan.approvalNote) outcome.approvalNote = plan.approvalNote;

  const authorization = await lookupAuthorization({
    provider: plan.provider,
    gitCredential,
    readNetlifyToken,
    installationContext: options.installationContext,
    netlifyConfigPath: options.netlifyConfigPath,
    signal,
    budgetMs,
  });
  if (authorization.missing) return failure(outcome, authorization.missing.code, authorization.missing.message);
  const headers = Object.assign({
    'User-Agent': USER_AGENT,
    Accept: plan.accept,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(plan.body || '', 'utf8'),
  }, authorization.headers);

  if (signal.aborted) throw new ServiceError('aborted', 'the call was aborted before the request');

  const response = await httpWrite({
    host: plan.host,
    path: plan.path,
    method: plan.method,
    headers,
    body: plan.body,
    signal,
    maxBytes: DEFAULTS.maxResponseBytes,
    timeoutMs: Math.min(DEFAULTS.httpTimeoutMs, budgetMs),
    transport,
  });
  return outcomeFromResponse({ outcome, plan, response });
}

// A budget or caller abort means the request may have been sent, so both are
// ambiguous; so is any transport-level error code.
function writeFailureFrom({ outcome, error, abortReason, budgetMs }) {
  if (abortReason === 'timeout') {
    return unknownOutcome(outcome, 'the write exceeded its ' + budgetMs + ' ms budget' + CHECK_REMOTE);
  }
  if (abortReason === 'aborted') {
    return unknownOutcome(outcome, 'the write was aborted by the caller' + CHECK_REMOTE);
  }
  const code = error instanceof ServiceError ? error.code : 'service_error';
  if (AMBIGUOUS_WRITE_CODES.indexOf(code) >= 0) {
    const detail = error && error.message ? error.message : 'service write failed';
    return writeFailure(outcome, code === 'redirect_blocked' ? 'redirect_blocked' : 'write_outcome_unknown', detail + CHECK_REMOTE, true);
  }
  return writeReject(outcome, code, error && error.message ? error.message : 'service write failed');
}

/*
 * The gated write entry point. Approval is a trusted option (`options.approved
 * === true`), checked before validation, credentials and network; it is never
 * read from the tool arguments. Everything external is injectable so the
 * focused tests drive exact method, path and body without a socket.
 */
async function runServiceWrite(options = {}) {
  const args = argumentsOf(options);
  const outcome = seedOutcome(args);

  if (options.approved !== true) {
    return failure(outcome, 'approval_required', 'service_write requires trusted approval before any credential or network call');
  }

  const validation = validateServiceWriteArgs(args);
  if (!validation.ok) return failure(outcome, validation.error.code, validation.error.message);
  const value = validation.value;
  outcome.operationId = value.operationId;

  const denied = scopeDenial({ outcome, installationContext: options.installationContext, value, write: true });
  if (denied) return denied;

  const budgetMs = clampInt(options.budgetMs, DEFAULTS.budgetMs, LIMITS.budgetMs[0], LIMITS.budgetMs[1]);
  const httpWrite = injected(options.httpWrite, defaultHttpSend);
  const gitCredential = injected(options.gitCredential, defaultGitCredential);
  const readNetlifyToken = injected(options.readNetlifyToken, defaultReadNetlifyToken);
  const transport = options.transport || https;

  const call = createCallBudget({ parentSignal: options.signal, budgetMs });
  try {
    return await performWrite({
      outcome, value, options, signal: call.signal, budgetMs, httpWrite, gitCredential, readNetlifyToken, transport,
    });
  } catch (error) {
    return writeFailureFrom({ outcome, error, abortReason: call.reason(), budgetMs });
  } finally {
    call.dispose();
  }
}

module.exports = { runServiceWrite };
