'use strict';

/** A failure with a stable machine-readable `code`; the message is safe to show a caller. */
class ServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
  }
}

/** The refusal shape returned by the pure argument validators. */
function fail(code, message) {
  return { ok: false, error: { code, message } };
}

module.exports = { ServiceError, fail };
