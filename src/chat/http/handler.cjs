'use strict';

const { SEAM_PATH } = require('../../shared/planning-tools.cjs');
const { RelayError } = require('../cockpit-relay.cjs');
const { ChatError } = require('../core/errors.cjs');
const { readJson, send } = require('./io.cjs');
const { resolveRoute } = require('./routes.cjs');

async function requireAuth(authorize, req, level) {
  if (typeof authorize !== 'function') throw new ChatError(503, 'chat_not_configured', 'Chat authorization is not configured.');
  let allowed = false;
  try { allowed = await authorize(req, level); } catch { allowed = false; }
  if (allowed !== true) throw new ChatError(403, 'chat_forbidden', 'A dashboard token is required and writes must be same-origin.');
}

/** Only an error this service raised on purpose is worded for the client; the rest stay sanitized. */
function publicError(error, sessions) {
  if (error instanceof ChatError || error instanceof RelayError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  // The raw store error carries absolute paths, so only its code is published.
  if (sessions.storeError === error) {
    return { status: 500, code: sessions.fault() || 'store_unavailable', message: 'Chat state could not be persisted.' };
  }
  return { status: 500, code: 'chat_error', message: 'Chat request failed.' };
}

/** `handle(req, res, url, headers)` for everything below the chat prefix and the planning seam. */
function createRequestHandler({ routes, authorize, planningEndpoint, relay, sessions }) {
  const respond = async (req, url) => {
    const { route, params } = resolveRoute(routes, req.method, url);
    await requireAuth(authorize, req, route.auth);
    const planningPort = Number.isInteger(req.socket?.localPort) ? req.socket.localPort : null;
    relay.kick(planningPort);
    return await route.handle({ url, params, planningPort, json: () => readJson(req) });
  };
  return async (req, res, url, headers) => {
    try {
      // The parent-owned planning tool is reached by a loopback child process carrying a per-attempt
      // capability: that capability authorizes it, never the dashboard's own token/origin auth.
      if (url && url.pathname === SEAM_PATH) {
        await planningEndpoint.handle(req, res, headers);
        return;
      }
      const { status, body } = await respond(req, url);
      send(res, status, body, headers);
    } catch (error) {
      const { status, code, message } = publicError(error, sessions);
      send(res, status, { error: { code, message } });
    }
  };
}

module.exports = { createRequestHandler };
