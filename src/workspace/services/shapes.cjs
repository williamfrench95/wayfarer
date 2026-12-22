'use strict';

const REPOSITORY_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REF_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._/+@=-]*$/;
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const UUID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA_SHAPE = /^[0-9a-fA-F]{40}$/;
// A PR head or base ref, and the head may carry the `owner:branch` form.
const BRANCH_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._/+@=:-]*$/;

/** A positive safe integer from a number or digit string, otherwise null. */
function asNumber(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  if (!Number.isFinite(number) || number < 1) return null;
  return number;
}

module.exports = {
  REPOSITORY_SHAPE,
  REF_SHAPE,
  ID_SHAPE,
  UUID_SHAPE,
  SHA_SHAPE,
  BRANCH_SHAPE,
  asNumber,
};
