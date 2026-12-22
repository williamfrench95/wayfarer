'use strict';

// The Wayfarer console is the default /dashboard surface of the assembled
// bridge, and the Operations console is one route away. These tests pin the
// wiring that the builder and the packaging gate depend on: both document
// routes, the addressable assets and their exact allowlist, the per-page nonce
// in the documents and in the CSP header, and the token + exact-Origin gate in
// front of a write verb. Nothing here reaches a provider, a credential or
// runtime state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

const { createBridge } = require('../src/bridge/selective-bridge.js');

const ROOT = path.resolve(__dirname, '..');
const UI = path.join(ROOT, 'bridge-ui');
const TOKEN_META = /<meta\s+name="dashboard-token"\s+content="([0-9a-f]{64})">/;
const CSP_SCRIPT_NONCE = /script-src 'nonce-([0-9a-f]{64})'/;
const CSP_STYLE_NONCE = /style-src 'nonce-([0-9a-f]{64})'/;
const MISSING_SESSION = '00000000-0000-4000-8000-000000000001';

async function fixture(t) {
  const upstream = http.createServer((_req, res) => res.end('{}'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const target = 'http://127.0.0.1:' + upstream.address().port;
  // An isolated state root mounts the cockpit chat without touching the
  // supervised runtime under .selective-bridge-state; the worktree itself is
  // only read here.
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-route-'));
  const bridge = createBridge({
    adminToken: 'NEVER_RENDER_ADMIN',
    authenticate: auth => auth === 'Bearer test',
    keys: { deepseek: 'NEVER_RENDER_KEY' },
    targets: { openai: target, deepseek: target },
    log: () => {},
    resourceStateRoot: stateRoot,
    chatWorktree: ROOT,
    chatMemory: false,
  });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const port = bridge.server.address().port;
  const url = 'http://127.0.0.1:' + port;
  t.after(() => {
    bridge.stop();
    bridge.server.closeAllConnections();
    upstream.close();
    upstream.closeAllConnections();
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });
  return { bridge, url, port };
}

function nonceOf(headers) {
  const policy = headers.get('content-security-policy') || '';
  const nonce = policy.match(CSP_SCRIPT_NONCE);
  assert.ok(nonce, 'the dashboard CSP must carry a script nonce: ' + policy);
  return nonce[1];
}

// Raw request-targets, so a probe is never normalised away by the URL parser
// before it reaches the server.
function rawStatus(port, requestPath, headers) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: requestPath, headers }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
  });
}

test('the default /dashboard surface is the Wayfarer console under a fresh nonce', async t => {
  const f = await fixture(t);
  const response = await fetch(f.url + '/dashboard');
  const body = await response.text();
  const policy = response.headers.get('content-security-policy') || '';

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.doesNotMatch(body, /__NONCE__/, 'the served document must not carry the raw placeholder');

  // The served console is the reviewed bridge-ui document with every
  // placeholder replaced by the per-page token.
  const nonce = nonceOf(response.headers);
  const meta = body.match(TOKEN_META);
  assert.ok(meta, 'the served document must expose the per-page token meta tag');
  assert.equal(meta[1], nonce, 'the document token and the CSP nonce are the same secret');
  assert.equal(body, fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8').replaceAll('__NONCE__', nonce));

  // Nonce-only policy: no unsafe-inline, no unsafe-eval, no host source for
  // either script or style, and the document itself is framed by nobody.
  assert.match(policy, CSP_SCRIPT_NONCE);
  assert.match(policy, CSP_STYLE_NONCE);
  assert.equal(policy.match(CSP_STYLE_NONCE)[1], nonce, 'script and style must share the per-process nonce');
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
  assert.doesNotMatch(policy, /script-src[^;]*'self'/);
  assert.doesNotMatch(policy, /style-src[^;]*'self'/);
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /connect-src 'self'/);
  assert.match(policy, /font-src 'self'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /base-uri 'none'/);
  assert.match(policy, /form-action 'none'/);
});

test('the console assets are served from the exact allowlist', async t => {
  const f = await fixture(t);

  const addressable = { 'wayfarer.css': 'text/css; charset=utf-8', 'wayfarer.js': 'text/javascript; charset=utf-8',
    'operations.css': 'text/css; charset=utf-8', 'operations.js': 'text/javascript; charset=utf-8' };
  for (const [name, type] of Object.entries(addressable)) {
    const response = await fetch(f.url + '/dashboard/assets/' + name);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get('content-type'), type, name);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', name);
    assert.equal(response.headers.get('cache-control'), 'no-store', name);
    assert.ok(nonceOf(response.headers), name + ' must carry the dashboard CSP');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(path.join(UI, name)), name);
  }
  // The optional controls pair the Wayfarer worker lands is addressable exactly
  // when it is packaged: while that worker is still writing it the route answers
  // 404 for the name, and once it lands the packaged bytes are served.
  for (const [name, type] of Object.entries({ 'wayfarer-controls.css': 'text/css; charset=utf-8', 'wayfarer-controls.js': 'text/javascript; charset=utf-8' })) {
    const packaged = fs.existsSync(path.join(UI, name)) ? fs.readFileSync(path.join(UI, name)) : null;
    const response = await fetch(f.url + '/dashboard/assets/' + name);
    if (!packaged) { assert.equal(response.status, 404, name + ' must not be addressable without packaged bytes'); continue; }
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get('content-type'), type, name);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), packaged, name);
  }
  // A query string is not part of the allowlist key; the packaged bytes win.
  const queried = await fetch(f.url + '/dashboard/assets/wayfarer.js?v=1');
  assert.equal(queried.status, 200);
  assert.deepEqual(Buffer.from(await queried.arrayBuffer()), fs.readFileSync(path.join(UI, 'wayfarer.js')));

  for (const name of ['Archivo-Variable.ttf', 'FamiljenGrotesk-Variable.ttf', 'JetBrainsMono-Variable.ttf']) {
    const response = await fetch(f.url + '/dashboard/assets/' + name);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get('content-type'), 'font/ttf', name);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(path.join(UI, name)), name);
  }

  // Nothing else is addressable: not the document, not a directory, not a case
  // variant, not a trailing byte, not a traversal, not an encoded traversal.
  assert.equal(await rawStatus(f.port, '/dashboard/assets/wayfarer.js', { host: '127.0.0.1:' + f.port }), 200);
  for (const probe of ['/dashboard/assets', '/dashboard/assets/', '/dashboard/assets/wayfarer.html',
    '/dashboard/assets/operations.html',
    '/dashboard/assets/wayfarer.js/', '/dashboard/assets/WAYFARER.JS', '/dashboard/assets/wayfarer.css.map',
    '/dashboard/assets/wayfarer.js%00', '/dashboard/assets/wayfarer.js%20',
    '/dashboard/assets/%2e%2e/wayfarer.js', '/dashboard/assets/../selective-bridge.js']) {
    assert.equal(await rawStatus(f.port, probe, { host: '127.0.0.1:' + f.port }), 404, probe + ' must not be addressable');
  }
});

test('the Operations console is served at /dashboard/operations and ?view=operations', async t => {
  const f = await fixture(t);
  const defaultResponse = await fetch(f.url + '/dashboard');
  const defaultBody = await defaultResponse.text();
  const nonce = nonceOf(defaultResponse.headers);
  const expected = fs.readFileSync(path.join(UI, 'operations.html'), 'utf8').replaceAll('__NONCE__', nonce);

  for (const requestPath of ['/dashboard/operations', '/dashboard?view=operations']) {
    const response = await fetch(f.url + requestPath);
    const body = await response.text();
    assert.equal(response.status, 200, requestPath);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8', requestPath);
    assert.equal(response.headers.get('cache-control'), 'no-store', requestPath);
    assert.equal(nonceOf(response.headers), nonce, requestPath + ' must reuse the per-process nonce');
    assert.equal(body, expected, requestPath + ' must serve the reviewed Operations document unchanged');
    assert.doesNotMatch(body, /__NONCE__/, requestPath + ' must not carry the raw placeholder');
    assert.match(body, /class="ops-brand-name"/, requestPath + ' must be the Operations console');
    assert.match(body, /\/dashboard\/assets\/operations\.(?:css|js)/, requestPath + ' must reference its own assets');
    assert.notEqual(body, defaultBody, requestPath + ' must not be the Wayfarer default');
  }
});

test('the asset tags the console documents carry are exactly the packaged, addressable allowlist', async t => {
  const f = await fixture(t);
  const documents = { 'wayfarer.html': ['wayfarer-controls.css', 'wayfarer-controls.js'],
    'operations.html': ['operations.css', 'operations.js'] };

  for (const [name, required] of Object.entries(documents)) {
    const document = fs.readFileSync(path.join(UI, name), 'utf8');
    const referenced = [...new Set([...document.matchAll(/\/dashboard\/assets\/([A-Za-z0-9_.\-]+)/g)].map(match => match[1]))];
    for (const asset of required) assert.ok(referenced.includes(asset), name + ' must reference ' + asset);
    for (const asset of referenced) {
      assert.ok(fs.existsSync(path.join(UI, asset)), name + ' references ' + asset + ', which is not packaged in bridge-ui');
      const response = await fetch(f.url + '/dashboard/assets/' + asset);
      assert.equal(response.status, 200, name + ' -> ' + asset);
      assert.equal(response.headers.get('cache-control'), 'no-store', name + ' -> ' + asset);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(path.join(UI, asset)), name + ' -> ' + asset);
    }
  }
});

test('the snapshot publishes the dependency and context maps as bounded cache reads', async t => {
  const f = await fixture(t);
  const response = await fetch(f.url + '/dashboard/api/snapshot');
  assert.equal(response.status, 200);
  const snapshot = await response.json();
  const topology = snapshot.topology;

  assert.ok(topology && typeof topology === 'object', 'the snapshot must carry the topology block');
  for (const key of ['dependencies', 'contextGraph']) {
    const map = topology[key];
    assert.ok(map && typeof map === 'object', 'the snapshot must carry topology.' + key);
    assert.equal(typeof map.available, 'boolean', key + ' must state availability');
    assert.ok(Array.isArray(map.nodes) && Array.isArray(map.edges) && Array.isArray(map.errors), key + ' must publish detached node/edge/error arrays');
  }
  // This fixture configures no trusted ecosystem root, so the map reports the
  // reason instead of reading as "no dependencies"; a configured runtime
  // publishes root-scoped maps from the same cache-read shape.
  assert.equal(topology.dependencies.available, false);
  assert.equal(topology.dependencies.root, null);
  assert.match(topology.dependencies.reason, /no trusted ecosystem root is configured/);
  assert.equal(typeof topology.dependencies.truncated, 'boolean');
  assert.ok(topology.contextGraph.sources && typeof topology.contextGraph.sources === 'object');
  // Bounded read: the published maps carry metadata only, never manifest text.
  assert.ok(JSON.stringify(topology).length < 20000);
});

test('reads tolerate a correct Origin and writes need the token plus the exact Origin', async t => {
  const f = await fixture(t);
  const page = await fetch(f.url + '/dashboard');
  const nonce = nonceOf(page.headers);
  await page.text();
  const json = { 'content-type': 'application/json' };

  // Reads: an absent Origin is a typed URL, a foreign Origin or cross-site
  // fetch metadata is refused before any handler runs.
  assert.equal((await fetch(f.url + '/dashboard', { headers: { origin: f.url } })).status, 200);
  assert.equal((await fetch(f.url + '/dashboard', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(f.url + '/dashboard', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal(await rawStatus(f.port, '/dashboard', { host: 'evil.example' }), 403);

  const restart = headers => fetch(f.url + '/dashboard/api/restart', { method: 'POST', headers, body: '{}' });
  assert.equal((await restart({ 'x-dashboard-token': nonce, ...json })).status, 401);
  assert.equal((await restart({ origin: f.url, ...json })).status, 401);
  assert.equal((await restart({ origin: 'https://evil.example', 'x-dashboard-token': nonce, ...json })).status, 403);
  const accepted = await restart({ origin: f.url, 'x-dashboard-token': nonce, ...json });
  assert.equal(accepted.status, 409);
  assert.equal((await accepted.json()).error.code, 'restart_unavailable');
});

test('the chat write gate is per-verb: PATCH needs the token and the exact Origin', async t => {
  const f = await fixture(t);
  const page = await fetch(f.url + '/dashboard');
  const nonce = nonceOf(page.headers);
  await page.text();
  const json = { 'content-type': 'application/json' };
  const patch = headers => fetch(f.url + '/dashboard/api/chat/sessions/' + MISSING_SESSION,
    { method: 'PATCH', headers, body: '{}' });

  // The same per-page token reads a collection without an Origin header...
  const list = await fetch(f.url + '/dashboard/api/chat/sessions', { headers: { 'x-dashboard-token': nonce } });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).sessions, []);

  // ...and a PATCH is still refused: a write verb must be same-origin.
  const noOrigin = await patch({ 'x-dashboard-token': nonce, ...json });
  assert.equal(noOrigin.status, 403);
  assert.equal((await noOrigin.json()).error.code, 'chat_forbidden');
  assert.equal((await patch({ origin: f.url, 'x-dashboard-token': 'x'.repeat(64), ...json })).status, 403);
  assert.equal((await patch({ origin: 'https://evil.example', 'x-dashboard-token': nonce, ...json })).status, 403);

  // With the token and the exact Origin the write is authorized, and the
  // unknown session is refused without persisting anything.
  const authorized = await patch({ origin: f.url, 'x-dashboard-token': nonce, ...json });
  assert.equal(authorized.status, 404);
  assert.equal((await authorized.json()).error.code, 'session_not_found');
});
