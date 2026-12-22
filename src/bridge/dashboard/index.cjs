'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { loadConsole } = require('./assets.cjs');
const { mountChat } = require('./chat-mount.cjs');
const { createRequestLedger } = require('./request-ledger.cjs');
const { createResourceReader } = require('./resource-reader.cjs');
const { createRoutes } = require('./routes.cjs');
const { createSnapshot } = require('./snapshot.cjs');
const { createWorktreeScan } = require('./worktree-scan.cjs');

/**
 * The root the work map scans. An install without a protected ecosystem root names its workspace
 * separately, because `ecosystemRoot` also marks a root that chat must never mount in.
 */
function scanRootOf({ workmapRoot, ecosystemRoot }) {
  const root = workmapRoot || ecosystemRoot;
  return root ? path.resolve(root) : null;
}

/**
 * Compose the dashboard: the console and its API, the chat backend and the bounded observations the
 * proxy reports. One random secret per process is both the page's nonce and its API token, so a page
 * from an earlier process can neither run nor act.
 */
function createDashboard({ stats, options, busy, restart }) {
  const { assets, documents } = loadConsole();
  const secret = crypto.randomBytes(32).toString('hex');
  const sockets = new Set();
  const resources = createResourceReader(options);
  const ledger = createRequestLedger({
    maxEventBytes: options.maxEventBytes,
    onUsage: usage => resources.post({ type: 'usage', ...usage }),
  });
  // The scanner treats a null catalog as "not indexed yet" and an absent one as "no reader".
  const indexed = () => (resources.current().status === 'loading' ? null : resources.current());
  const worktrees = createWorktreeScan({ root: scanRootOf(options), catalog: resources.enabled ? indexed : undefined });
  const { chat, agentRoute, anthropicRoute } = mountChat({ options, secret, resources });
  const snapshot = createSnapshot({ stats, ledger, worktrees, resources, chat, options, busy, sockets });
  const handle = createRoutes({ secret, assets, documents, chat, ledger, resources, options, busy, restart,
    snapshot: snapshot.read });

  function attach(server) {
    server.on('connection', socket => {
      sockets.add(socket);
      // A transport error must stay handled even when no HTTP parser owns the socket.
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    });
    server.once('close', () => {
      worktrees.stop();
      snapshot.stop();
      resources.stop();
      chat?.close();
    });
  }

  return {
    start: ledger.start, tap: ledger.tap, finish: ledger.finish, compaction: ledger.compaction,
    headers: (_id, provider, headers) => resources.recordQuota(provider, headers),
    handle, snapshot: snapshot.read, agentRoute, anthropicRoute, attach,
  };
}

module.exports = { createDashboard };
