'use strict';

const https = require('node:https');
const { CONTROL, PINNED_HOSTS, WRITE_METHODS } = require('./constants.cjs');
const { ServiceError } = require('./errors.cjs');
const { sanitizeMessage } = require('./text.cjs');

/*
 * One HTTPS exchange for both the read and the write path: pinned port 443, no
 * redirect following (a 3xx is refused rather than chased, so a Location header
 * can never move the request off the pinned host), the body streamed and
 * aborted the moment it crosses the byte ceiling, plus a socket timeout and the
 * caller's AbortSignal. It never retries.
 *
 * The two public wrappers differ only in what they own: the read wrapper fixes
 * the method to GET and sends no body; the write wrapper takes a write method
 * and a pre-built body, and re-validates host, method and path itself because
 * it is exported for trusted integrators.
 */

// Settles the exchange exactly once and removes the abort listener as soon as
// it does, so a long-lived caller signal never accumulates handlers.
function createSettlement(signal, resolve, reject) {
  let settled = false;
  let abortHandler = null;
  const cleanup = () => {
    if (abortHandler && signal) signal.removeEventListener('abort', abortHandler);
    abortHandler = null;
  };
  const fail = error => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(error instanceof ServiceError ? error : new ServiceError('transport_error', sanitizeMessage(error && error.message)));
  };
  const succeed = result => {
    if (settled) return;
    settled = true;
    cleanup();
    resolve(result);
  };
  // Returns false when the caller had already aborted, in which case the
  // request is torn down and nothing may be sent.
  const watchAbort = request => {
    if (signal && signal.aborted) {
      // Tear the request down instead of leaving a half-open socket and a
      // dangling listener, then reject.
      request.destroy();
      fail(new ServiceError('aborted', 'aborted'));
      return false;
    }
    if (signal) {
      abortHandler = () => {
        request.destroy();
        fail(new ServiceError('aborted', 'aborted'));
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    return true;
  };
  return { fail, succeed, watchAbort };
}

function collectResponse({ response, request, maxBytes, settlement }) {
  const status = response.statusCode;
  if (status >= 300 && status < 400) {
    response.resume();
    settlement.fail(new ServiceError('redirect_blocked', 'refused redirect status ' + status));
    return;
  }
  const chunks = [];
  let size = 0;
  response.on('data', chunk => {
    size += chunk.length;
    if (size > maxBytes) {
      request.destroy();
      settlement.fail(new ServiceError('response_too_large', 'response exceeded ' + maxBytes + ' bytes'));
      return;
    }
    chunks.push(chunk);
  });
  response.on('end', () => {
    settlement.succeed({ status, headers: response.headers || {}, body: Buffer.concat(chunks).toString('utf8') });
  });
  response.on('error', settlement.fail);
}

/**
 * `body === undefined` ends the request with no argument (a read); any string,
 * including '', is written on `end` (a write).
 */
function exchange({ transport, host, path, method, headers, timeoutMs, maxBytes, signal, body }) {
  return new Promise((resolve, reject) => {
    const settlement = createSettlement(signal, resolve, reject);
    const request = transport.request({
      hostname: host,
      port: 443,
      path,
      method,
      headers,
      timeout: timeoutMs,
    }, response => collectResponse({ response, request, maxBytes, settlement }));
    request.on('timeout', () => {
      request.destroy();
      settlement.fail(new ServiceError('timeout', 'request timed out'));
    });
    request.on('error', settlement.fail);
    if (!settlement.watchAbort(request)) return;
    if (body === undefined) request.end();
    else request.end(body);
  });
}

// A trusted caller cannot move the request off a pinned host, switch to a
// non-write method, or supply a path that escapes the pinned origin.
function writeTargetFailure(host, method, requestPath) {
  if (PINNED_HOSTS.indexOf(host) < 0) return new ServiceError('host_not_pinned', 'request host is not pinned');
  if (WRITE_METHODS.indexOf(method) < 0) return new ServiceError('bad_method', 'write method is not allowed');
  if (typeof requestPath !== 'string' || requestPath.length === 0
    || !requestPath.startsWith('/') || requestPath.startsWith('//')
    || CONTROL.test(requestPath) || requestPath.includes('\\') || requestPath.includes('://')) {
    return new ServiceError('bad_path', 'request path must be relative to the pinned host');
  }
  return null;
}

/** GET only; the method in `options` is ignored. */
function defaultHttpGet(options) {
  return exchange({
    transport: options.transport || https,
    host: options.host,
    path: options.path,
    method: 'GET',
    headers: options.headers,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    body: undefined,
  });
}

/** POST, PATCH or PUT with the pre-built JSON body; never retried. */
function defaultHttpSend(options) {
  const method = typeof options.method === 'string' ? options.method : 'POST';
  const body = typeof options.body === 'string' ? options.body : '';
  const refusal = writeTargetFailure(options.host, method, options.path);
  if (refusal) return Promise.reject(refusal);
  return exchange({
    transport: options.transport || https,
    host: options.host,
    path: options.path,
    method,
    headers: options.headers,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    body,
  });
}

module.exports = { defaultHttpGet, defaultHttpSend };
