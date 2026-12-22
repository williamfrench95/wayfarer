'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const compaction = require('../compaction.cjs');
const { createDashboard } = require('../dashboard/index.cjs');
const { Exchange, createProxyState } = require('./exchange.cjs');
const { createHandler } = require('./handler.cjs');
const { secureEqual } = require('./request.cjs');
const { UPSTREAMS } = require('./routing.cjs');

const DEADLINE_MS = 10 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 10 * 1000;

const logToStdout = record => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n');

/** Accept only the ChatGPT token the local Codex login has saved, read afresh for each request. */
function codexLoginCheck(home) {
  const file = path.join(home, '.codex', 'auth.json');
  return authorization => {
    try {
      const auth = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      return auth.auth_mode === 'chatgpt' && !!auth.tokens?.access_token
        && secureEqual(authorization, `Bearer ${auth.tokens.access_token}`);
    } catch { return false; }
  };
}

function hardenServer(server) {
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 100;
  // Codex must use HTTP/SSE for this bridge. A 426 allows clients to fall back.
  server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  server.on('clientError', (_err, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
}

/**
 * Create the bridge server without listening. `targets`, `authenticate` and `log` can be replaced
 * only by the caller of this function, never by an incoming request.
 */
function createBridge(options = {}) {
  const { adminToken } = options;
  if (!adminToken) throw new Error('A local administration token is required.');
  // Compaction routing is refused, never guessed: only the Codex backend is verified to emit the
  // compaction output item, a vendor model name must never reach it, and an opaque compacted payload
  // has no proven continuation on a vendor provider. A refused configuration fails here, at startup.
  compaction.normalizePolicy(options.compactionPolicy);

  const state = createProxyState(options.log || logToStdout);
  const { stats, controllers } = state;
  const dashboard = createDashboard({ stats, options, restart: stop, busy: () => stats.active + state.pendingBodies });
  state.dashboard = dashboard;
  const serve = createHandler({
    adminToken, options, stop,
    keys: options.keys || { deepseek: process.env.DEEPSEEK_API_KEY },
    targets: options.targets || UPSTREAMS,
    authenticate: options.authenticate || codexLoginCheck(options.resourceHome || os.homedir()),
  });
  const server = http.createServer(async (req, res) => {
    const exchange = new Exchange(state, req, res, options.timeoutMs || DEADLINE_MS);
    try { await serve(exchange); }
    catch (error) { exchange.fail(error); }
    finally { exchange.release(); }
  });
  dashboard.attach(server);
  hardenServer(server);

  function stop() {
    if (state.closing) return;
    state.closing = true;
    server.close();
    server.closeIdleConnections();
    setTimeout(() => {
      for (const controller of controllers) controller.abort();
      server.closeAllConnections();
    }, SHUTDOWN_GRACE_MS).unref();
  }
  return { server, stats, stop, dashboard };
}

module.exports = { createBridge };
