'use strict';

const { CONTROL, DEFAULTS } = require('./constants.cjs');

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

// The ceiling is a byte ceiling, not a character count: a multibyte payload
// (any non-ASCII summary text) must be measured in UTF-8 encoded bytes, or a
// long accented body could exceed 48 KiB while a JS `.length` check passed.
function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

// Halves the first list found (depth first) and reports whether anything shrank.
function shrinkFirstList(node) {
  if (!node || typeof node !== 'object') return false;
  for (const key of ['items', 'commits', 'files']) {
    if (Array.isArray(node[key]) && node[key].length > 1) {
      node[key] = node[key].slice(0, Math.max(1, Math.floor(node[key].length / 2)));
      return true;
    }
  }
  for (const key of Object.keys(node)) {
    if (node[key] && typeof node[key] === 'object' && shrinkFirstList(node[key])) return true;
  }
  return false;
}

// Shortens a summary by dropping list items rather than by slicing the encoded
// string, so the returned text is always a minimal valid-JSON envelope. The
// byte ceiling therefore always holds and the returned text is always
// parseable JSON.
function boundText(payload) {
  let text = JSON.stringify(payload);
  if (byteLength(text) <= DEFAULTS.maxTextBytes) return text;
  let guard = 0;
  while (byteLength(text) > DEFAULTS.maxTextBytes && guard < 64) {
    if (!shrinkFirstList(payload)) break;
    guard += 1;
    text = JSON.stringify(payload);
  }
  if (byteLength(text) > DEFAULTS.maxTextBytes) {
    return JSON.stringify({
      service: payload.service,
      operation: payload.operation,
      truncated: true,
      note: 'summary exceeded the 48 KiB text ceiling after bounding',
    });
  }
  return text;
}

// Strip anything credential-shaped out of any message that can reach a caller.
function sanitizeMessage(value) {
  const text = typeof value === 'string' ? value : String(value === null || value === undefined ? '' : value);
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/gh[pousr]_[A-Za-z0-9]{8,}/g, '<redacted>')
    .replace(/nfp_[A-Za-z0-9]{8,}/g, '<redacted>')
    .replace(/([A-Za-z0-9_]*(?:token|password|secret|authorization)[A-Za-z0-9_]*)\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .replace(CONTROL, ' ')
    .slice(0, 300);
}

module.exports = { clampInt, byteLength, boundText, sanitizeMessage };
