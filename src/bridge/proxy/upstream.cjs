'use strict';

const http = require('node:http');
const https = require('node:https');
const { pipeline } = require('node:stream/promises');
const { BridgeError } = require('./errors.cjs');

/** Open the upstream request and resolve with its response once the headers arrive. */
function openUpstream(exchange, { target, headers, idleTimeoutMs }, data) {
  return new Promise((resolve, reject) => {
    const transport = target.startsWith('https:') ? https : http;
    const outgoing = transport.request(target, { method: exchange.req.method, headers, signal: exchange.signal }, resolve);
    outgoing.setTimeout(idleTimeoutMs, () => exchange.abort('idle_timeout'));
    outgoing.on('error', reject);
    outgoing.end(data);
  });
}

/** Never follow a redirect that carries OAuth, and never echo an upstream's own diagnostics. */
function assertAccepted(upstream, exchange) {
  const { statusCode } = upstream;
  if (statusCode >= 200 && statusCode < 300) return;
  upstream.destroy();
  throw new BridgeError(statusCode >= 400 && statusCode <= 599 ? statusCode : 502, 'upstream_rejected',
    `${exchange.provider} returned HTTP ${statusCode}. Request ID: ${exchange.id}.`);
}

/** The headers the client sees. Codex's usage and turn-state headers are relayed from OpenAI only. */
function clientHeaders(upstream, exchange, streaming) {
  const headers = {
    'content-type': streaming ? 'text/event-stream' : upstream.headers['content-type'] || 'application/json',
    'cache-control': 'no-store', 'x-bridge-request-id': exchange.id, 'x-accel-buffering': 'no',
  };
  // Node's client does not decompress, so the encoding must travel with the untouched bytes.
  if (upstream.headers['content-encoding']) headers['content-encoding'] = upstream.headers['content-encoding'];
  if (exchange.provider !== 'openai') return headers;
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (name.startsWith('x-codex-') || name.startsWith('x-ratelimit-') || name === 'x-request-id') headers[name] = value;
  }
  return headers;
}

/**
 * Send one admitted request upstream and stream the answer back byte for byte. The usage tap, and
 * the compaction observer when there is one, only read what passes through them.
 */
async function forward(exchange, request) {
  const { id, provider, res, signal, state: { dashboard } } = exchange;
  const { body, headers, observe } = request;
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  if (data) headers['content-length'] = String(data.length);
  const upstream = await openUpstream(exchange, request, data);
  assertAccepted(upstream, exchange);
  const contentType = upstream.headers['content-type'];
  const contentEncoding = upstream.headers['content-encoding'];
  dashboard.headers(id, provider, upstream.headers);
  exchange.log('upstream_headers', { provider, status: upstream.statusCode,
    contentType: contentType || null, contentEncoding: contentEncoding || null });
  upstream.once('error', () => { exchange.upstreamFailed = true; });
  res.writeHead(upstream.statusCode, clientHeaders(upstream, exchange, body?.stream === true));
  const observer = observe?.(upstream);
  const stages = [upstream, ...(observer ? [observer.transform] : []), dashboard.tap(id, contentType, contentEncoding)];
  await pipeline(...stages, res, { signal });
  exchange.settle(upstream.statusCode);
  observer?.report();
  exchange.log('completed', { provider, status: upstream.statusCode, durationMs: exchange.elapsed() });
}

module.exports = { forward };
