'use strict';

const { assertServiceScope } = require('../../bridge/wayfarer-boundary.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { sanitizeMessage } = require('./text.cjs');

/** The result skeleton a call fills in; provider and kind are best-effort until validated. */
function seedOutcome(args) {
  const provider = args.service === 'github' || args.service === 'netlify' ? args.service : null;
  const kind = typeof args.operation === 'string' ? args.operation : null;
  return { text: '', provider, kind, status: null };
}

/** The tool arguments as a plain object, whatever the caller passed. */
function argumentsOf(options) {
  return isObject(options.arguments) ? options.arguments : {};
}

function failure(outcome, code, message) {
  return Object.assign({}, outcome, {
    isError: true,
    text: JSON.stringify({ error: { code, message: sanitizeMessage(message) } }),
  });
}

/*
 * Write failure envelope. `unknown` marks an outcome that may already have
 * happened at the provider, so the caller must check remote state before
 * retrying instead of assuming nothing was written.
 */
function writeFailure(outcome, code, message, unknown) {
  const body = { error: { code, message: sanitizeMessage(message) } };
  if (unknown) body.outcomeUnknown = true;
  return Object.assign({}, outcome, {
    isError: true,
    outcomeUnknown: Boolean(unknown),
    text: JSON.stringify(body),
  });
}

// A definitive failure: the provider demonstrably did not perform the
// write (a 4xx refusal, a not-mergeable response, a missing credential).
function writeReject(outcome, code, message) {
  return Object.assign(failure(outcome, code, message), { outcomeUnknown: false });
}

/**
 * Refuses a target outside the workspace authorization. Returns the failure
 * outcome, or null when there is no install context to enforce or the scope
 * check passes. The scope error itself is never echoed.
 */
function scopeDenial({ outcome, installationContext, value, write }) {
  if (!installationContext) return null;
  try {
    assertServiceScope(installationContext, { ...value, write });
  } catch {
    return failure(outcome, 'service_scope_denied', 'The service target is outside this workspace authorization.');
  }
  return null;
}

module.exports = { argumentsOf, failure, scopeDenial, seedOutcome, writeFailure, writeReject };
