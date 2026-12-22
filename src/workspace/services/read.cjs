'use strict';

const https = require('node:https');
const { DEFAULTS, GITHUB_ACCEPT, LIMITS, USER_AGENT } = require('./constants.cjs');
const { createCallBudget } = require('./call-budget.cjs');
const { ServiceError } = require('./errors.cjs');
const { lookupAuthorization, defaultGitCredential, defaultReadNetlifyToken } = require('./provider-auth.cjs');
const { argumentsOf, failure, scopeDenial, seedOutcome, writeReject } = require('./outcomes.cjs');
const { planRequest, resolvePullRequestHeadSha } = require('./requests.cjs');
const { summarize } = require('./summaries.cjs');
const { boundText, clampInt } = require('./text.cjs');
const { validateServiceArgs } = require('./validate-read.cjs');
const { defaultHttpGet } = require('./transport.cjs');

// `pull_request_checks` without an explicit ref resolves the head sha from the
// pull request first, so its plan can only be built once that ref is known.
function needsHeadResolution(value) {
  return value.service === 'github' && value.operation === 'pull_request_checks' && !value.ref;
}

function injected(option, fallback) {
  return typeof option === 'function' ? option : fallback;
}

// Maps the one response to a result: a non-2xx status or a non-JSON body is a
// plain failure, otherwise the bounded summary.
function outcomeFromResponse({ outcome, plan, value, response }) {
  outcome.status = response && Number.isFinite(response.status) ? response.status : null;
  if (!response || !Number.isFinite(response.status)) {
    return failure(outcome, 'bad_response', 'no HTTP status was returned');
  }
  if (response.status < 200 || response.status >= 300) {
    return failure(outcome, 'http_error', plan.host + ' returned status ' + response.status);
  }
  let payload;
  try {
    payload = JSON.parse(response.body);
  } catch {
    return failure(outcome, 'bad_response', 'the response body was not JSON');
  }
  outcome.text = boundText(summarize(plan, payload, value.limit));
  return outcome;
}

async function performRead({ outcome, value, options, signal, budgetMs, httpGet, gitCredential, readNetlifyToken, transport }) {
  let plan = needsHeadResolution(value) ? null : planRequest(value);
  outcome.provider = value.service;
  outcome.kind = value.operation;

  const authorization = await lookupAuthorization({
    provider: value.service,
    gitCredential,
    readNetlifyToken,
    installationContext: options.installationContext,
    netlifyConfigPath: options.netlifyConfigPath,
    signal,
    budgetMs,
  });
  // A missing token is reported as a definitive, non-ambiguous failure.
  if (authorization.missing) return writeReject(outcome, authorization.missing.code, authorization.missing.message);
  const headers = Object.assign({ 'User-Agent': USER_AGENT, Accept: plan ? plan.accept : GITHUB_ACCEPT }, authorization.headers);

  if (!plan) {
    value.ref = await resolvePullRequestHeadSha({ value, httpGet, headers, transport, signal, budgetMs });
    plan = planRequest(value);
    outcome.provider = plan.provider;
    outcome.kind = plan.operation;
  }

  if (signal.aborted) throw new ServiceError('aborted', 'the call was aborted before the request');

  const response = await httpGet({
    host: plan.host,
    path: plan.path,
    method: plan.method,
    headers,
    signal,
    maxBytes: DEFAULTS.maxResponseBytes,
    timeoutMs: Math.min(DEFAULTS.httpTimeoutMs, budgetMs),
    transport,
  });
  return outcomeFromResponse({ outcome, plan, value, response });
}

// A budget or caller abort wins over whatever error the cancelled request raised.
function readFailureFrom({ outcome, error, abortReason, budgetMs }) {
  if (abortReason === 'timeout') return failure(outcome, 'budget_exceeded', 'the call exceeded its ' + budgetMs + ' ms budget');
  if (abortReason === 'aborted') return failure(outcome, 'aborted', 'the call was aborted by the caller');
  const code = error instanceof ServiceError ? error.code : 'service_error';
  return failure(outcome, code, error && error.message ? error.message : 'service call failed');
}

/*
 * The one entry point the cockpit calls. Everything external is injectable so
 * tests can drive scope, host pinning, redirect and abort behaviour without a
 * network, a credential store or the filesystem.
 */
async function runServiceRead(options = {}) {
  const args = argumentsOf(options);
  const outcome = seedOutcome(args);

  const validation = validateServiceArgs(args);
  if (!validation.ok) return failure(outcome, validation.error.code, validation.error.message);
  const value = validation.value;

  const denied = scopeDenial({ outcome, installationContext: options.installationContext, value, write: false });
  if (denied) return denied;

  const budgetMs = clampInt(options.budgetMs, DEFAULTS.budgetMs, LIMITS.budgetMs[0], LIMITS.budgetMs[1]);
  const httpGet = injected(options.httpGet, defaultHttpGet);
  const gitCredential = injected(options.gitCredential, defaultGitCredential);
  const readNetlifyToken = injected(options.readNetlifyToken, defaultReadNetlifyToken);
  const transport = options.transport || https;

  const call = createCallBudget({ parentSignal: options.signal, budgetMs });
  try {
    return await performRead({
      outcome, value, options, signal: call.signal, budgetMs, httpGet, gitCredential, readNetlifyToken, transport,
    });
  } catch (error) {
    return readFailureFrom({ outcome, error, abortReason: call.reason(), budgetMs });
  } finally {
    call.dispose();
  }
}

module.exports = { runServiceRead };
