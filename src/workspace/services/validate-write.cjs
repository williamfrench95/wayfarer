'use strict';

const { isObject } = require('../../shared/validate.cjs');
const { CONTROL } = require('./constants.cjs');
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
const {
  MERGE_METHODS,
  WRITE_OPERATIONS,
  WRITE_OPERATION_VALUES,
  WRITE_PROVIDER_FIELDS,
  WRITE_USER_FIELDS,
} = require('./operations.cjs');
const { BRANCH_SHAPE, SHA_SHAPE, UUID_SHAPE } = require('./shapes.cjs');

// Text fields allow whitespace (newlines in a body) but no other control runes.
function validText(value, max, allowEmpty) {
  if (typeof value !== 'string' || value.length > max) return false;
  if (!allowEmpty && value.length === 0) return false;
  return !CONTROL.test(value.replace(/[\n\r\t]/g, ''));
}

function validBranch(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
  if (!BRANCH_SHAPE.test(value)) return false;
  return !value.includes('..');
}

function checkBranch(raw, key) {
  if (!validBranch(raw)) return refuse('invalid_' + key, key + ' must be a plain ref without whitespace or control characters');
  return accept(raw);
}

function textCheck(max, allowEmpty, message) {
  return (raw, key) => (validText(raw, max, allowEmpty) ? accept(raw) : refuse('invalid_' + key, message));
}

function booleanCheck(message) {
  return (raw, key) => (typeof raw === 'boolean' ? accept(raw) : refuse('invalid_' + key, message));
}

function checkSha(raw) {
  if (typeof raw !== 'string' || !SHA_SHAPE.test(raw)) {
    return refuse('invalid_sha', 'sha must be the exact 40-hex expected head commit');
  }
  return accept(raw);
}

function checkMergeMethod(raw) {
  if (typeof raw !== 'string' || MERGE_METHODS.indexOf(raw) < 0) {
    return refuse('invalid_merge_method', 'merge_method must be merge, squash or rebase');
  }
  return accept(raw);
}

// Validation order is part of the contract: the first refusal wins.
const WRITE_FIELD_CHECKS = Object.freeze([
  ['repository', checkRepository],
  ['number', checkNumber],
  ['head', checkBranch],
  ['base', checkBranch],
  ['title', textCheck(256, false, 'title must be 1 to 256 characters')],
  ['body', textCheck(65536, true, 'body must be at most 65536 characters')],
  ['draft', booleanCheck('draft must be a boolean')],
  ['sha', checkSha],
  ['merge_method', checkMergeMethod],
  ['commit_title', textCheck(256, false, 'commit_title must be 1 to 256 characters')],
  ['commit_message', textCheck(65536, true, 'commit_message must be at most 65536 characters')],
  ['siteId', checkId],
  ['clear_cache', booleanCheck('clear_cache must be a boolean')],
]);

function operationIdFailure(operationId) {
  if (typeof operationId !== 'string' || !UUID_SHAPE.test(operationId)) {
    return fail('invalid_operationId', 'operationId must be a UUID');
  }
  return null;
}

// A key must belong to the provider and, beyond that, to this very operation:
// silently dropping an irrelevant field would hide a caller mistake.
function fieldScopeFailure({ args, service, operation, spec }) {
  const allowed = WRITE_PROVIDER_FIELDS[service];
  const operationFields = spec.required.concat(spec.optional || []);
  for (const key of Object.keys(args)) {
    if (key === 'service' || key === 'operation' || key === 'operationId') continue;
    if (allowed.indexOf(key) < 0) return fail('field_not_allowed', key + ' is not a ' + service + ' field');
    if (operationFields.indexOf(key) < 0) return fail('field_not_allowed', key + ' is not a field of ' + operation);
  }
  return null;
}

function atLeastOneFailure({ spec, used, operation }) {
  if (spec.atLeastOne && !spec.atLeastOne.some(key => used.indexOf(key) >= 0)) {
    return fail('missing_field', operation + ' requires at least one of ' + spec.atLeastOne.join(', '));
  }
  return null;
}

// Every refusal that needs only the top-level keys, before any field is read.
function headerFailure(args) {
  const unknown = unknownFieldFailure(args, WRITE_USER_FIELDS);
  if (unknown) return unknown;
  const { service, operation } = args;
  return serviceFailure(service)
    || operationFailure({ service, operation, operationValues: WRITE_OPERATION_VALUES, table: WRITE_OPERATIONS, kind: 'write' })
    || operationIdFailure(args.operationId)
    || fieldScopeFailure({ args, service, operation, spec: WRITE_OPERATIONS[service][operation] });
}

/*
 * Pure validation for a write call. Unknown fields (including a smuggled
 * `approved`) are refused, the operationId must be a UUID, the fixed method and
 * endpoint are implied by the operation, and only official REST fields survive.
 */
function validateServiceWriteArgs(args) {
  if (!isObject(args)) return fail('invalid_arguments', 'arguments must be an object');

  const header = headerFailure(args);
  if (header) return header;

  const { service, operation, operationId } = args;
  const spec = WRITE_OPERATIONS[service][operation];
  const value = { service, operation, operationId };
  const collected = collectFields(args, WRITE_FIELD_CHECKS, value);
  if (collected.failure) return collected.failure;

  const refusal = missingRequiredFailure({ spec, used: collected.used, operation })
    || atLeastOneFailure({ spec, used: collected.used, operation });
  if (refusal) return refusal;
  return { ok: true, value };
}

module.exports = { validateServiceWriteArgs };
