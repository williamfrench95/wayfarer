'use strict';

const { isObject } = require('../../shared/validate.cjs');
const { CONTROL, DEFAULTS } = require('./constants.cjs');
const { deniedPathReason } = require('./denied-paths.cjs');
const { fail } = require('./errors.cjs');
const {
  accept,
  checkId,
  checkNumber,
  checkRepository,
  collectFields,
  missingRequiredFailure,
  operationFailure,
  refuse,
  serviceFailure,
  unknownFieldFailure,
} = require('./field-checks.cjs');
const { OPERATION_VALUES, OPERATIONS, PROVIDER_FIELDS, USER_FIELDS } = require('./operations.cjs');
const { REF_SHAPE, asNumber } = require('./shapes.cjs');

// A repository-relative path is split into segments and each one is checked.
// `..`, a leading slash, a drive letter, a backslash or an empty segment all
// refuse before any URL is built.
function validPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (CONTROL.test(value)) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  if (value.includes('\\') || value.includes(':')) return false;
  const segments = value.split('/');
  return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
}

function checkPath(filePath) {
  if (!validPath(filePath)) return refuse('invalid_path', 'path must be repository-relative without relative segments');
  const denied = deniedPathReason(filePath);
  if (denied) return refuse('path_denied', 'path refused: ' + denied);
  return accept(filePath);
}

function checkRef(token, key) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 200 || !REF_SHAPE.test(token)) {
    return refuse('invalid_' + key, key + ' must be a plain ref without whitespace or control characters');
  }
  if (token.includes('..')) return refuse('invalid_' + key, key + ' contains a relative segment');
  return accept(token);
}

function checkLimit(raw) {
  const limit = asNumber(raw);
  if (limit === null || limit > DEFAULTS.maxLimit) {
    return refuse('invalid_limit', 'limit must be an integer between 1 and ' + DEFAULTS.maxLimit);
  }
  return accept(limit);
}

// Validation order is part of the contract: the first refusal wins.
const READ_FIELD_CHECKS = Object.freeze([
  ['repository', checkRepository],
  ['number', checkNumber],
  ['path', checkPath],
  ['ref', checkRef],
  ['base', checkRef],
  ['head', checkRef],
  ['siteId', checkId],
  ['deployId', checkId],
  ['limit', checkLimit],
]);

// A key must belong to the chosen provider, not merely to some provider.
function foreignFieldFailure(args, service) {
  const allowed = PROVIDER_FIELDS[service];
  for (const key of Object.keys(args)) {
    if (key === 'service' || key === 'operation') continue;
    if (allowed.indexOf(key) < 0) return fail('field_not_allowed', key + ' is not a ' + service + ' field');
  }
  return null;
}

/*
 * Pure validation. Unknown providers, unknown operations, unknown keys,
 * wrong-provider keys, missing required fields, malformed tokens and
 * out-of-range limits all refuse here, before any credential is read.
 */
function validateServiceArgs(args) {
  if (!isObject(args)) return fail('invalid_arguments', 'arguments must be an object');

  const unknown = unknownFieldFailure(args, USER_FIELDS);
  if (unknown) return unknown;

  const { service, operation } = args;
  const refusal = serviceFailure(service)
    || operationFailure({ service, operation, operationValues: OPERATION_VALUES, table: OPERATIONS, kind: 'read' })
    || foreignFieldFailure(args, service);
  if (refusal) return refusal;

  const value = { service, operation };
  const collected = collectFields(args, READ_FIELD_CHECKS, value);
  if (collected.failure) return collected.failure;

  const spec = OPERATIONS[service][operation];
  const missing = missingRequiredFailure({ spec, used: collected.used, operation });
  if (missing) return missing;

  value.limit = value.limit || DEFAULTS.defaultLimit;
  return { ok: true, value };
}

module.exports = { validateServiceArgs };
