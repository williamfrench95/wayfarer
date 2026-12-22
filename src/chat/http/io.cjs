'use strict';

// Request parsing and response writing for the chat routes.

const { ChatError } = require('../core/errors.cjs');
const { BODY_LIMIT, HISTORY_LIMIT, NATIVE_HISTORY_LIMIT } = require('../core/limits.cjs');

async function readJson(req, limit = BODY_LIMIT) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ChatError(413, 'body_too_large', `Request body exceeds ${Math.floor(limit / 1024)} KiB.`);
    chunks.push(chunk);
  }
  if (!size) return {};
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ChatError(400, 'invalid_json', 'Expected a JSON object.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChatError(400, 'invalid_json', 'Expected a JSON object.');
  return value;
}

function send(res, status, value, headers) {
  if (!res || res.destroyed || res.headersSent) return;
  const base = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  res.writeHead(status, { ...base, ...(headers && typeof headers === 'object' ? headers : {}) });
  res.end(JSON.stringify(value));
}

const PLANNING_BEARER_RE = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/;

/**
 * The actual TCP peer of a request, never a Host header. A planning capability is only ever
 * accepted from the loopback interface: IPv4 `127.0.0.0/8`, IPv6 `::1`, and the IPv4-mapped
 * `::ffff:127.0.0.0/8` form a Windows dual-stack socket reports.
 */
function isLoopbackAddress(value) {
  if (typeof value !== 'string' || !value) return false;
  const address = value.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (address === '::1' || address === '0:0:0:0:0:0:0:1') return true;
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  const parts = v4.split('.');
  return parts.length === 4 && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** The bearer capability from an Authorization header, or null when it is absent or malformed. */
function bearerTokenOf(value) {
  if (typeof value !== 'string') return null;
  const match = PLANNING_BEARER_RE.exec(value.trim());
  return match ? match[1] : null;
}

const historyLimit = url => {
  const raw = url.searchParams.get('limit');
  if (raw === null) return HISTORY_LIMIT;
  const value = /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > HISTORY_LIMIT) {
    throw new ChatError(400, 'limit_invalid', `limit must be an integer between 1 and ${HISTORY_LIMIT}.`);
  }
  return value;
};

// Native-history query parsing. The provider is explicit because the two catalogs have
// different sources and different availability; the ceiling matches the catalog's own bound, so
// the route and the module never disagree about a page size.
const nativeProvider = url => {
  const raw = url.searchParams.get('provider');
  if (raw !== 'codex' && raw !== 'claude') {
    throw new ChatError(400, 'provider_required', 'provider must be codex or claude.');
  }
  return raw;
};

const nativeLimit = url => {
  const raw = url.searchParams.get('limit');
  if (raw === null) return null;
  const value = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > NATIVE_HISTORY_LIMIT) {
    throw new ChatError(400, 'limit_invalid', `limit must be an integer between 1 and ${NATIVE_HISTORY_LIMIT}.`);
  }
  return value;
};

module.exports = {
  readJson, send, isLoopbackAddress, bearerTokenOf, historyLimit, nativeProvider, nativeLimit,
};
