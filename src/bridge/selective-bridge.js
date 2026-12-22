'use strict';

// The bridge's public surface. One loopback HTTP server fronts two things:
//
//   proxy/      forwards Codex and Claude Code requests to the provider that owns the model, and
//               never logs a header or a body
//   dashboard/  serves the console, its API and the chat backend
//
// `wayfarer.cjs` is the only launcher: it supplies the state and workspace contract this needs.
const { createBridge } = require('./proxy/server.cjs');
const { BridgeError } = require('./proxy/errors.cjs');
const { routeModel, upstreamHeaders } = require('./proxy/routing.cjs');

if (require.main === module) {
  throw new Error('Launch with node wayfarer.cjs --state-root <directory>; legacy product launchers are not supported.');
}

module.exports = { createBridge, routeModel, upstreamHeaders, BridgeError };
