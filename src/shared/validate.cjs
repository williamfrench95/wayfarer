'use strict';

// Shape checks for values that crossed a trust or JSON boundary.

/** True for any non-null, non-array object, whatever its prototype. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** True only for an object literal or a null-prototype record, never a class instance. */
function isPlainObject(value) {
  if (!isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

module.exports = { isObject, isPlainObject };
