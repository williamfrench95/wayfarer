'use strict';

const { fail } = require('./errors.cjs');
const { SERVICE_VALUES } = require('./operations.cjs');
const { REPOSITORY_SHAPE, ID_SHAPE, asNumber } = require('./shapes.cjs');

/*
 * Building blocks shared by the read and write argument validators. A field
 * check returns `{ failure }` to refuse or `{ value }` to accept, so a validator
 * can run its checks in a fixed order and stop at the first refusal.
 */

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const refuse = (code, message) => ({ failure: fail(code, message) });
const accept = value => ({ value });

function unknownFieldFailure(args, knownFields) {
  for (const key of Object.keys(args)) {
    if (knownFields.indexOf(key) < 0) return fail('unknown_field', 'unknown argument: ' + key);
  }
  return null;
}

function serviceFailure(service) {
  if (typeof service !== 'string' || SERVICE_VALUES.indexOf(service) < 0) {
    return fail('invalid_service', 'service must be github or netlify');
  }
  return null;
}

/**
 * Checks `operation` against the known values and then against the provider's
 * own table. `kind` is 'read' or 'write' and only shapes the messages.
 */
function operationFailure({ service, operation, operationValues, table, kind }) {
  if (typeof operation !== 'string' || operationValues.indexOf(operation) < 0) {
    return fail('invalid_operation', 'operation is not a known ' + kind + ' operation');
  }
  if (!has(table[service], operation)) {
    return fail('operation_not_allowed', operation + ' is not a ' + service + ' ' + kind + ' operation');
  }
  return null;
}

function checkRepository(repository) {
  if (typeof repository !== 'string' || repository.length > 200 || !REPOSITORY_SHAPE.test(repository)) {
    return refuse('invalid_repository', 'repository must be owner/name');
  }
  if (repository.split('/').some(part => part === '..' || part === '.')) {
    return refuse('invalid_repository', 'repository contains a relative segment');
  }
  return accept(repository);
}

function checkNumber(raw) {
  const number = asNumber(raw);
  if (number === null || number > 1000000000) return refuse('invalid_number', 'number must be a positive integer');
  return accept(number);
}

function checkId(id, key) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64 || !ID_SHAPE.test(id)) {
    return refuse('invalid_' + key, key + ' must be an alphanumeric id');
  }
  return accept(id);
}

/**
 * Runs `checks` ([key, check] pairs, in validation order) over the keys the
 * caller supplied. Accepted values are written to `value` and their keys
 * collected in `used`. Returns `{ failure }` on the first refusal.
 */
function collectFields(args, checks, value) {
  const used = [];
  for (const [key, check] of checks) {
    if (!has(args, key)) continue;
    const result = check(args[key], key);
    if (result.failure) return result;
    value[key] = result.value;
    used.push(key);
  }
  return { used };
}

function missingRequiredFailure({ spec, used, operation }) {
  for (const required of spec.required) {
    if (used.indexOf(required) < 0) return fail('missing_field', operation + ' requires ' + required);
  }
  return null;
}

module.exports = {
  accept,
  checkId,
  checkNumber,
  checkRepository,
  collectFields,
  has,
  missingRequiredFailure,
  operationFailure,
  refuse,
  serviceFailure,
  unknownFieldFailure,
};
