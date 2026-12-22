'use strict';

const { VERSION } = require('../version.cjs');
const { watchCompaction } = require('./compaction-watch.cjs');
const { BridgeError } = require('./errors.cjs');
const { assertDirectLocalClient, secureEqual } = require('./request.cjs');
const { assertStateless, assertVendorCompatible, parseEndpoint, routeModel, upstreamHeaders } = require('./routing.cjs');
const { forward } = require('./upstream.cjs');

const BODY_LIMIT = 32 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const ENDPOINT_LABEL_LIMIT = 160;

const isUnder = (pathname, root) => pathname === root || pathname.startsWith(root + '/');

/** What a log line may say about a body: its shape, never its content. */
const describeBody = body => ({
  effort: body?.reasoning?.effort || null,
  inputCount: Array.isArray(body?.input) ? body.input.length : null,
});

/** Claude Code carries its own Anthropic credential, so this route precedes the ChatGPT gate. */
async function serveAnthropic(exchange, url) {
  exchange.assertCapacity();
  exchange.admit('anthropic', null, exchange.endpoint);
  const { id, req, res, signal, endpoint, state } = exchange;
  const served = await state.dashboard.anthropicRoute.serve({ id, req, res, url, signal, log: state.log });
  exchange.provider = served.provider;
  exchange.countRoute(served.provider);
  const succeeded = served.status >= 200 && served.status < 400;
  exchange.settle(served.status, succeeded ? null : served.code || 'upstream_' + served.status);
  exchange.log('completed', { provider: served.provider, model: served.model, endpoint, status: served.status,
    durationMs: exchange.elapsed() });
}

/** A model that is really an agent runs as a local chat turn instead of going upstream. */
async function serveAgent(exchange, body, suffix) {
  const provider = exchange.provider = 'agent';
  assertStateless(body);
  exchange.admit(provider, body.model, suffix);
  exchange.countRoute(provider);
  exchange.log('request', { provider, model: body.model, endpoint: suffix, ...describeBody(body) });
  const { id, req, res, signal, state } = exchange;
  await state.dashboard.agentRoute.serve({ id, body, req, res, signal, log: state.log });
  exchange.settle(200);
  exchange.log('completed', { provider, status: 200, durationMs: exchange.elapsed() });
}

function serveHealth({ res, state }, keys) {
  res.writeHead(state.closing ? 503 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ service: 'codex-selective-bridge', version: VERSION, ready: !state.closing, pid: process.pid,
    credentials: { deepseek: !!keys.deepseek }, ...state.stats }));
}

function serveStop({ req, res }, adminToken, stop) {
  if (!secureEqual(req.headers['x-bridge-admin'], adminToken)) {
    throw new BridgeError(401, 'admin_auth_required', 'Administration token required.');
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"stopping":true}');
  setImmediate(stop);
}

function assertCodexLogin({ req }, authenticate) {
  const { authorization } = req.headers;
  if (!authenticate(authorization)) {
    throw new BridgeError(401, 'local_auth_required', 'The saved ChatGPT login token is required. Refresh Codex login if it changed.');
  }
  if (!authorization?.startsWith('Bearer ')) throw new BridgeError(401, 'auth_required', 'Authorization required.');
}

/**
 * Build the function that serves one exchange. The gates run in a fixed order: the dashboard has
 * its own same-origin policy, everything else must come from a direct local client, and only then
 * are a credential, an endpoint and a body looked at.
 */
function createHandler({ keys, targets, adminToken, authenticate, options, stop }) {
  async function serveModel(exchange, url) {
    const { suffix, kind } = parseEndpoint(exchange.req, url);
    const body = kind === 'models' ? null : await exchange.readBody(options.bodyLimit || BODY_LIMIT);
    exchange.assertOpen(); // The body may have taken arbitrarily long to arrive.
    const inference = kind === 'inference';
    const { provider, model = null } = inference ? routeModel(body.model) : { provider: 'openai' };
    const observe = inference ? watchCompaction(exchange, url, body, { provider, model }) : null;
    exchange.provider = provider;
    const { agentRoute } = exchange.state.dashboard;
    if (suffix === '/responses' && agentRoute?.handles(body.model)) return serveAgent(exchange, body, suffix);
    assertVendorCompatible(provider, suffix, body);
    if (inference) body.model = model;
    const headers = upstreamHeaders(exchange.req.headers, provider, keys);
    exchange.admit(provider, model, suffix);
    exchange.countRoute(provider);
    exchange.log('request', { provider, model, endpoint: suffix, ...describeBody(body) });
    const target = targets[provider] + suffix + (kind === 'models' ? url.search : '');
    return forward(exchange, { target, headers, body, observe, idleTimeoutMs: options.idleTimeoutMs || IDLE_TIMEOUT_MS });
  }

  return async function serve(exchange) {
    const { req, res, state: { dashboard } } = exchange;
    const url = new URL(req.url, 'http://127.0.0.1');
    if (isUnder(url.pathname, '/dashboard')) return dashboard.handle(req, res, url);
    assertDirectLocalClient(req);
    exchange.endpoint = url.pathname.slice(0, ENDPOINT_LABEL_LIMIT);
    if (dashboard.anthropicRoute && isUnder(url.pathname, '/anthropic')) return serveAnthropic(exchange, url);
    if (req.method === 'GET' && url.pathname === '/health') return serveHealth(exchange, keys);
    if (req.method === 'POST' && url.pathname === '/admin/stop') return serveStop(exchange, adminToken, stop);
    exchange.assertCapacity();
    assertCodexLogin(exchange, authenticate);
    return serveModel(exchange, url);
  };
}

module.exports = { createHandler };
