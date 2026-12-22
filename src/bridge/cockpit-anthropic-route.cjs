'use strict';
// Claude Code through the bridge. An opt-in launcher (tools/Start-Claude-Wayfarer.ps1) points one
// Claude Code process at http://127.0.0.1:<port>/anthropic. Two things happen here and nothing
// else:
//   * `claude-*` requests pass straight through to Anthropic with Claude Code's own credentials.
//     The bridge adds nothing, stores nothing and never sends those headers anywhere else.
//   * A request whose model is one of the Wayfarer agents (codex-astra, codex-sol, deepseek-flash,
//     dsh, agy-research) is served locally by the chat facade (cockpit-model-agents.cjs) and
//     streamed back as an Anthropic Messages stream.
// The route is loopback-only like the rest of the proxy and requires the caller's Anthropic
// credential header to be present; it is not validated here because it is never used here.
const https = require('node:https');
const http = require('node:http');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { createClaudeSideRoute } = require('./cockpit-model-agents.cjs');

const DEFAULT_TARGET = 'https://api.anthropic.com';
const FORWARDED_REQUEST_HEADERS = new Set(['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'content-type', 'accept',
  'user-agent', 'x-app', 'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os', 'x-stainless-arch', 'x-stainless-runtime',
  'x-stainless-runtime-version', 'x-stainless-retry-count', 'x-stainless-timeout', 'anthropic-dangerous-direct-browser-access']);
const FORWARDED_RESPONSE_HEADERS = new Set(['content-type', 'content-encoding', 'cache-control', 'request-id', 'anthropic-ratelimit-requests-limit',
  'anthropic-ratelimit-requests-remaining', 'anthropic-ratelimit-requests-reset', 'anthropic-ratelimit-tokens-limit',
  'anthropic-ratelimit-tokens-remaining', 'anthropic-ratelimit-tokens-reset', 'retry-after', 'x-should-retry']);

async function readJson(req, limit) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) { const error = new Error('Request exceeds the bridge body limit.'); error.status = 413; error.code = 'body_too_large'; throw error; }
    chunks.push(chunk);
  }
  let data = Buffer.concat(chunks);
  const encoding = req.headers['content-encoding'] || 'identity';
  if (encoding !== 'identity') {
    const decoder = { gzip: zlib.gunzip, deflate: zlib.inflate, br: zlib.brotliDecompress }[encoding];
    if (!decoder) { const error = new Error('Unsupported request compression.'); error.status = 415; error.code = 'encoding_unsupported'; throw error; }
    data = await promisify(decoder)(data, { maxOutputLength: limit });
  }
  try { const value = JSON.parse(data); if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(); return { value, raw: data }; }
  catch { const error = new Error('Expected a JSON object.'); error.status = 400; error.code = 'invalid_json'; throw error; }
}

function createAnthropicRoute(options = {}) {
  const facade = options.facade || createClaudeSideRoute(options);
  const target = new URL(options.target || DEFAULT_TARGET);
  const transport = target.protocol === 'https:' ? https : http;
  const bodyLimit = options.bodyLimit || 32 * 1024 * 1024;

  const fail = (res, status, code, message) => {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'bridge_error', code, message } }));
  };

  /**
   * @returns {Promise<{provider: 'anthropic'|'agent', model: string|null}>} what was served, for accounting.
   */
  async function serve({ id, req, res, url, signal, log }) {
    // Claude Code probes reachability with an unauthenticated GET /api/hello; only requests that
    // carry a body (messages, token counts) must present the caller's own credential.
    if (req.method !== 'GET' && !req.headers.authorization && !req.headers['x-api-key']) {
      fail(res, 401, 'anthropic_auth_required', 'Claude Code must supply its Anthropic credential.');
      return { provider: 'anthropic', model: null, status: 401, code: 'anthropic_auth_required' };
    }
    const suffix = url.pathname.replace(/^\/anthropic(?=\/|$)/, '') || '/';
    let parsed = null;
    if (req.method === 'POST' && /^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      try { parsed = await readJson(req, bodyLimit); }
      catch (error) { fail(res, error.status || 400, error.code || 'invalid_request', error.message); return { provider: 'anthropic', model: null, status: error.status || 400 }; }
    }
    const model = parsed?.value?.model;
    if (suffix === '/v1/messages' && facade.handles(model)) {
      await facade.serve({ id, body: parsed.value, req, res, signal, log });
      return { provider: 'agent', model, status: 200 };
    }
    // Passthrough. Only the listed headers travel; the body is forwarded as received.
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) if (FORWARDED_REQUEST_HEADERS.has(name)) headers[name] = value;
    if (parsed) { headers['content-length'] = String(parsed.raw.length); delete headers['content-encoding']; }
    headers.host = target.host;
    const upstream = await new Promise((resolve, reject) => {
      const outgoing = transport.request(target.origin + suffix + url.search, { method: req.method, headers, signal }, resolve);
      outgoing.on('error', reject);
      if (parsed) outgoing.end(parsed.raw);
      else if (req.method === 'POST' || req.method === 'PUT') req.pipe(outgoing);
      else outgoing.end();
    });
    const responseHeaders = { 'cache-control': 'no-store', 'x-bridge-request-id': id || '' };
    for (const [name, value] of Object.entries(upstream.headers)) if (FORWARDED_RESPONSE_HEADERS.has(name)) responseHeaders[name] = value;
    res.writeHead(upstream.statusCode, responseHeaders);
    await pipeline(upstream, res, { signal });
    return { provider: 'anthropic', model: typeof model === 'string' ? model : null, status: upstream.statusCode };
  }

  return { serve, facade };
}

module.exports = { createAnthropicRoute, FORWARDED_REQUEST_HEADERS };
