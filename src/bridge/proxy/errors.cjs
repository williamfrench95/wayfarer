'use strict';

/** A refusal whose message is safe to show the client. Anything else is reported generically. */
class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TIMEOUT_REASONS = new Set(['deadline_timeout', 'idle_timeout']);
const DISCONNECT_CODES = new Set(['ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET']);
const GENERIC_MESSAGE = 'Upstream transport failed or timed out. Retry after checking bridge health.';

/** True when the request ended because the client went away, which is not a failure. */
function isClientCancellation(error, reason) {
  return reason === 'client_cancelled' && DISCONNECT_CODES.has(error.code);
}

/** The status, code and client-safe message for a request that threw. */
function describeFailure(error, reason) {
  const timedOut = TIMEOUT_REASONS.has(reason);
  const isPublic = error instanceof BridgeError;
  return {
    status: error.status || (timedOut ? 504 : 502),
    code: timedOut ? reason : isPublic ? error.code : 'upstream_transport_error',
    message: isPublic || error.publicMessage ? error.message : GENERIC_MESSAGE,
  };
}

/** Answer with a JSON error, or drop the connection when the response has already started. */
function sendError(res, { status, code, message }) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { type: 'bridge_error', code, message } }));
}

module.exports = { BridgeError, describeFailure, isClientCancellation, sendError };
