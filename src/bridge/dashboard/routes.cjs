'use strict';

const { BridgeError } = require('../proxy/errors.cjs');
const { readJsonBody, secureEqual } = require('../proxy/request.cjs');
const { isStalled } = require('./snapshot.cjs');

const API = '/dashboard/api/';
const CHAT = API + 'chat';
const ACTION_BODY_LIMIT = 1024;

/** Only scripts and styles carrying this process's nonce load, and nothing may frame the page. */
function securityHeaders(nonce) {
  return {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': [
      "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`, "connect-src 'self'",
      "font-src 'self'", "img-src 'self' data:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
    ].join('; '),
  };
}

/** Refuse DNS rebinding and cross-site requests, and return the one origin the page may have. */
function assertSameOrigin(req) {
  const host = req.headers.host || '';
  const port = req.socket.localPort;
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) {
    throw new BridgeError(403, 'dashboard_host', 'Loopback host required.');
  }
  const origin = 'http://' + host;
  if ((req.headers.origin && req.headers.origin !== origin) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    throw new BridgeError(403, 'dashboard_origin', 'Same-origin dashboard requests required.');
  }
  return origin;
}

/** The console is the default surface and Operations the diagnostic one; null for any other path. */
function documentNameFor(url) {
  if (url.pathname === '/dashboard/operations') return 'operations';
  if (url.pathname !== '/dashboard') return null;
  return url.searchParams.get('view') === 'operations' ? 'operations' : 'wayfarer';
}

/** Build the request handler for everything under /dashboard. */
function createRoutes({ secret, assets, documents, chat, ledger, resources, snapshot, options, busy, restart }) {
  const headers = securityHeaders(secret);

  const send = (res, extra, body) => {
    res.writeHead(200, { ...headers, ...extra });
    res.end(body);
  };
  const sendJson = (res, text) => send(res, { 'content-type': 'application/json' }, text);

  const actions = {
    refresh: () => resources.post({ type: 'refresh' }),
    restart() {
      if (!options.restartSupported) throw new BridgeError(409, 'restart_unavailable', 'A restart supervisor is not configured.');
      if (busy() || chat?.isBusy()) throw new BridgeError(409, 'bridge_active', 'Wait for active requests or chat to finish before restarting.');
      restart();
    },
    reset({ id }) {
      const row = ledger.active.get(id);
      if (!row || !isStalled(row)) throw new BridgeError(409, 'not_stalled', 'Only a request idle for at least five minutes can be reset.');
      row.controller.abort('dashboard_reset');
    },
  };

  /** Every action needs the page's own origin and token, even from a client that sends no Origin. */
  async function runAction(name, req, res, origin) {
    if (req.headers.origin !== origin || !secureEqual(req.headers['x-dashboard-token'], secret)) {
      throw new BridgeError(401, 'dashboard_auth', 'Dashboard action token and same origin required.');
    }
    actions[name](await readJsonBody(req, ACTION_BODY_LIMIT));
    sendJson(res, '{"accepted":true}');
  }

  function serveRead(res, url) {
    const asset = assets.get(url.pathname);
    if (asset) return send(res, asset.headers, asset.body);
    const name = documentNameFor(url);
    if (name) return send(res, { 'content-type': 'text/html; charset=utf-8' }, documents[name].replaceAll('__NONCE__', secret));
    if (url.pathname === API + 'snapshot') return sendJson(res, JSON.stringify(snapshot()));
    throw new BridgeError(404, 'dashboard_not_found', 'Dashboard endpoint not found.');
  }

  return async function handle(req, res, url) {
    const origin = assertSameOrigin(req);
    if (url.pathname === CHAT || url.pathname.startsWith(CHAT + '/')) {
      if (!chat) throw new BridgeError(404, 'chat_unavailable', 'Cockpit chat is not available for this runtime.');
      return chat.handle(req, res, url, headers);
    }
    if (req.method === 'GET') return serveRead(res, url);
    const action = url.pathname.startsWith(API) ? url.pathname.slice(API.length) : '';
    if (req.method === 'POST' && Object.hasOwn(actions, action)) return runAction(action, req, res, origin);
    throw new BridgeError(404, 'dashboard_not_found', 'Dashboard endpoint not found.');
  };
}

module.exports = { createRoutes };
