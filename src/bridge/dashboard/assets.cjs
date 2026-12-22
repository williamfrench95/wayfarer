'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UI_ROOT = path.resolve(__dirname, '..', '..', '..', 'bridge-ui');
const ASSET_ROUTE = '/dashboard/assets/';
const STYLESHEET = 'text/css; charset=utf-8';
const SCRIPT = 'text/javascript; charset=utf-8';
const FONT = 'font/ttf';
const DAY_SECONDS = 86400;

// Every file the console may load. The request path is only ever looked up here, never joined into
// a filesystem path, so no traversal, encoding trick or case variant can reach another file, and the
// content type comes from this table rather than from the request.
const ASSETS = Object.freeze([
  ['wayfarer.css', STYLESHEET], ['wayfarer.js', SCRIPT],
  ['wayfarer-controls.css', STYLESHEET], ['wayfarer-controls.js', SCRIPT],
  ['wayfarer-shell.css', STYLESHEET], ['wayfarer-shell.js', SCRIPT],
  ['wayfarer-map.css', STYLESHEET], ['wayfarer-map.js', SCRIPT],
  ['operations.css', STYLESHEET], ['operations.js', SCRIPT],
  ['Archivo-Variable.ttf', FONT], ['FamiljenGrotesk-Variable.ttf', FONT], ['JetBrainsMono-Variable.ttf', FONT],
]);

const read = (name, encoding) => fs.readFileSync(path.join(UI_ROOT, name), encoding);

/**
 * Read the console once at startup. A missing file is a broken installation, so it stops the bridge
 * instead of surfacing later as a blank page. The two documents are kept apart from the assets
 * because each is served only from its own route, after its nonce placeholder is filled in.
 */
function loadConsole() {
  const assets = new Map(ASSETS.map(([name, type]) => [ASSET_ROUTE + name, {
    body: read(name),
    headers: { 'content-type': type, ...(type === FONT ? { 'cache-control': `public, max-age=${DAY_SECONDS}` } : {}) },
  }]));
  return { assets, documents: { wayfarer: read('wayfarer.html', 'utf8'), operations: read('operations.html', 'utf8') } };
}

module.exports = { loadConsole };
