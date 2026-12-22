'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { isObject } = require('../../shared/validate.cjs');
const { BridgeError } = require('./errors.cjs');

const DECODERS = Object.freeze({
  gzip: promisify(zlib.gunzip),
  deflate: promisify(zlib.inflate),
  br: promisify(zlib.brotliDecompress),
  zstd: promisify(zlib.zstdDecompress),
});

/** Constant-time comparison of two strings; anything else is unequal. */
function secureEqual(a, b) {
  return typeof a === 'string' && typeof b === 'string'
    && Buffer.byteLength(a) === Buffer.byteLength(b)
    && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Refuse browser-origin requests and DNS rebinding, even on loopback. */
function assertDirectLocalClient(req) {
  if (!/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host || '') || req.headers.origin || req.headers['sec-fetch-site']) {
    throw new BridgeError(403, 'local_clients_only', 'Only direct local clients are accepted.');
  }
}

async function readBounded(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new BridgeError(413, 'body_too_large', 'Request exceeds the bridge body limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function decode(data, encoding, limit) {
  if (encoding === 'identity') return data;
  if (!Object.hasOwn(DECODERS, encoding)) throw new BridgeError(415, 'encoding_unsupported', 'Unsupported request compression.');
  try {
    return await DECODERS[encoding](data, { maxOutputLength: limit });
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new BridgeError(413, 'body_too_large', 'Decompressed request exceeds the bridge body limit.');
    }
    throw new BridgeError(400, 'invalid_compression', 'Invalid compressed request.');
  }
}

/** Read a JSON object body. The limit bounds both the bytes received and the decompressed size. */
async function readJsonBody(req, limit) {
  const data = await decode(await readBounded(req, limit), req.headers['content-encoding'] || 'identity', limit);
  let value = null;
  try { value = JSON.parse(data); } catch { /* refused below */ }
  if (!isObject(value)) throw new BridgeError(400, 'invalid_json', 'Expected a JSON object.');
  return value;
}

module.exports = { assertDirectLocalClient, readJsonBody, secureEqual };
