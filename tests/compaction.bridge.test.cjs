'use strict';
// node --test compaction.bridge.test.cjs
// Real built-bridge integration: every case drives ./selective-bridge.js (the
// assembled deliverable) against loopback upstreams. No paid model call, no
// non-loopback network, no protected checkout and no live runtime is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createBridge } = require('../src/bridge/selective-bridge.js');
const { CompactionError } = require('../src/bridge/compaction.cjs');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Records the exact bytes the bridge forwarded, then answers from the handler.
async function upstream(t, handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return { base: 'http://127.0.0.1:' + port, seen };
}

async function fixture(t, openaiHandler, deepseekHandler = (_q, r) => { r.writeHead(500); r.end('must not be reached'); }) {
  const openai = await upstream(t, openaiHandler);
  const deepseek = await upstream(t, deepseekHandler);
  const bridge = createBridge({
    adminToken: 'test-admin',
    authenticate: () => true,
    keys: { deepseek: 'vendor-secret-key' },
    targets: { openai: openai.base, deepseek: deepseek.base },
    log: () => {}
  });
  const port = await listen(bridge.server);
  t.after(() => { bridge.stop(); bridge.server.closeAllConnections?.(); });
  return { url: 'http://127.0.0.1:' + port, bridge, openai, deepseek };
}

function post(url, path, body, headers = {}) {
  const payload = Buffer.from(body);
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(path, url), {
      method: 'POST',
      headers: Object.assign({ authorization: 'Bearer parent-oauth', 'content-type': 'application/json', 'content-length': payload.length }, headers)
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

test('native /responses/compact forwards the exact JSON request and response bytes on the OpenAI route', async t => {
  const body = '{"model":"gpt-6-sol","input":[{"type":"message","role":"user","content":"native compact"}],"reasoning":{"effort":"medium"}}';
  const reply = '{"id":"resp_compact_1","output":[{"type":"compaction","id":"ci_1","encrypted_content":"opaque"}]}';
  const f = await fixture(t, (_q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(reply); });
  const r = await post(f.url, '/v1/responses/compact', body);
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), reply, 'the upstream response bytes reach the client unchanged');
  assert.equal(f.openai.seen.length, 1);
  assert.equal(f.openai.seen[0].method, 'POST');
  assert.equal(f.openai.seen[0].url, '/responses/compact');
  assert.equal(f.openai.seen[0].body.toString('utf8'), body, 'the client JSON is forwarded byte-for-byte');
  assert.equal(f.deepseek.seen.length, 0, 'a native compact turn never moves to the vendor route');
  assert.equal(f.bridge.stats.routes.openai, 1);
  assert.equal(f.bridge.stats.routes.deepseek, 0);
});

test('turn-metadata compaction on DeepSeek stays on the vendor route, unchanged and never OpenAI', async t => {
  const body = '{"model":"deepseek-flash","stream":true,"input":[{"type":"message","role":"user","content":"compact this"}]}';
  const stream = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"vendor_1","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"MARKER_VENDOR_SUMMARY"}]}]}}\n\n';
  const f = await fixture(t, (_q, r) => { r.writeHead(500); r.end('OpenAI must not be reached'); },
    (_q, r) => { r.writeHead(200, { 'content-type': 'text/event-stream' }); r.end(stream); });
  const r = await post(f.url, '/v1/responses', body, { 'x-codex-turn-metadata': '{"request_kind":"compact"}' });
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), stream);
  assert.equal(f.deepseek.seen.length, 1);
  assert.equal(f.deepseek.seen[0].url, '/responses');
  assert.equal(f.deepseek.seen[0].headers.authorization, 'Bearer vendor-secret-key');
  assert.equal(f.deepseek.seen[0].body.toString('utf8'), body, 'the vendor request keeps the client bytes');
  assert.equal(f.openai.seen.length, 0, 'a compact turn with a vendor model is never sent to the Codex backend');
  assert.equal(f.bridge.stats.routes.deepseek, 1);
  assert.equal(f.bridge.dashboard.snapshot().events.find(entry => entry.event === 'compaction').code, 'compaction_output_missing');
});

test('a conforming native compact stream is delivered byte-for-byte and diagnosed clean', async t => {
  const body = '{"model":"gpt-6-sol","stream":true,"input":[{"type":"message","role":"user","content":"compact"}]}';
  const stream = 'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n'
    + 'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"compaction","id":"ci_1","encrypted_content":"opaque"}}\n\n'
    + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n';
  const f = await fixture(t, (_q, r) => { r.writeHead(200, { 'content-type': 'text/event-stream' }); r.end(stream); });
  const r = await post(f.url, '/v1/responses/compact', body);
  assert.equal(r.body.toString('utf8'), stream, 'every SSE byte is retained');
  const event = f.bridge.dashboard.snapshot().events.find(entry => entry.event === 'compaction');
  assert.ok(event, 'the compaction diagnosis reached the dashboard');
  assert.equal(event.ok, true);
  assert.equal(event.code, null);
  assert.equal(event.provider, 'openai');
  assert.equal(event.compactionItems, 1);
  assert.equal(event.outputItems, 1);
});

test('dashboard snapshot exposes compaction diagnosis as bounded, content-free events', async t => {
  const marker = 'ANSWER_TEXT_MUST_NOT_LEAK';
  const body = '{"model":"deepseek-flash","stream":true,"input":[{"type":"message","role":"user","content":"compact"}]}';
  const stream = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"v1","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"' + marker + '"}]}]}}\n\n';
  const f = await fixture(t, (_q, r) => { r.writeHead(500); r.end('OpenAI must not be reached'); },
    (_q, r) => { r.writeHead(200, { 'content-type': 'text/event-stream' }); r.end(stream); });
  await post(f.url, '/v1/responses', body, { 'x-codex-turn-metadata': '{"request_kind":"compact"}' });
  const snapshot = await (await fetch(f.url + '/dashboard/api/snapshot')).json();
  const event = snapshot.events.find(entry => entry.event === 'compaction');
  assert.ok(event);
  assert.equal(event.provider, 'deepseek');
  assert.equal(event.code, 'compaction_output_missing');
  assert.equal(event.ok, false);
  assert.equal(event.compactionItems, 0);
  assert.equal(event.outputItems, 1);
  assert.deepEqual(Object.keys(event).sort(),
    ['at', 'code', 'compactionItems', 'event', 'id', 'ok', 'opaque', 'outputItems', 'protocol', 'provider', 'truncated']);
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, new RegExp(marker));
  assert.doesNotMatch(serialized, /vendor-secret-key|parent-oauth/);
});

test('options.compactionPolicy.nativeOverride=true refuses bridge configuration before startup', () => {
  assert.throws(() => createBridge({ adminToken: 'test-admin', compactionPolicy: { nativeOverride: true } }),
    error => error instanceof CompactionError
      && error.code === 'compaction_override_unsupported' && error.status === 501);
  const bridge = createBridge({ adminToken: 'test-admin', compactionPolicy: { nativeOverride: false } });
  try { assert.ok(bridge.server); } finally { bridge.stop(); bridge.server.closeAllConnections?.(); }
});
