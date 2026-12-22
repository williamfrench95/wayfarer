'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { createBridge, routeModel, upstreamHeaders } = require('../src/bridge/selective-bridge.js');
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; };
async function fixture(t, handler, extra = {}) {
  const upstream = http.createServer(handler); const target = await listen(upstream);
  const bridge = createBridge({ adminToken: 'test-admin', authenticate: auth => auth === 'Bearer parent-oauth', keys: { deepseek: 'vendor-key' }, targets: { openai: target + '/codex', deepseek: target }, log: () => {}, ...extra });
  const url = await listen(bridge.server);
  t.after(() => { bridge.stop(); bridge.server.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); });
  const post = (body, headers = {}, endpoint = '/v1/responses') => fetch(url + endpoint, { method: 'POST', headers: { authorization: 'Bearer parent-oauth', 'x-selective-bridge-key': 'test-admin', 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { url, post, bridge };
}
test('only configured Flash aliases use DeepSeek; all other models default to OpenAI', () => {
  for (const model of ['deepseek-flash', 'deepseek/deepseek-flash'])
    assert.deepEqual(routeModel(model), { provider: 'deepseek', model: 'deepseek-flash' });
  for (const model of ['gpt-5.6-sol', 'gpt-5-luna', 'gpt-6-astra', 'gpt-5.6-luna', 'codex-auto-review', 'future-model', 'gemini-3.8-flash', 'deepseek/other', 'https://evil.invalid'])
    assert.deepEqual(routeModel(model), { provider: 'openai', model });
  for (const model of [null, undefined, 42, {}]) assert.throws(() => routeModel(model), { code: 'model_required' });
});

test('Sol and future models preserve payload, reasoning and OAuth on the fixed OpenAI upstream', async t => {
  for (const model of ['gpt-5.6-sol', 'gpt-5-luna', 'gpt-6-astra', 'future-model', 'deepseek/other', 'https://evil.invalid']) {
    const body = { model, stream: true, input: 'synthetic route test', reasoning: { effort: 'future-effort', extra: true }, metadata: { delegated: 'Flash' } };
    const f = await fixture(t, async (req, res) => {
      assert.equal(req.url, '/codex/responses');
      assert.equal(req.headers.authorization, 'Bearer parent-oauth');
      assert.equal(req.headers['chatgpt-account-id'], 'test-account');
      let raw = ''; for await (const chunk of req) raw += chunk;
      assert.deepEqual(JSON.parse(raw), body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
    });
    const r = await f.post(body, { 'chatgpt-account-id': 'test-account' });
    assert.equal(r.status, 200); assert.match(await r.text(), /response.completed/);
    assert.equal(f.bridge.stats.routes.openai, 1); assert.equal(f.bridge.stats.routes.deepseek, 0);
  }
});

test('vendor headers contain only vendor auth; ChatGPT headers remain on OpenAI', () => {
  const incoming = { authorization: 'Bearer oauth', cookie: 'secret', 'chatgpt-account-id': 'account', 'x-codex-session': 'session', 'x-bridge-admin': 'admin' };
  const ds = upstreamHeaders(incoming, 'deepseek', { deepseek: 'key' });
  assert.equal(ds.authorization, 'Bearer key');
  for (const name of ['cookie', 'chatgpt-account-id', 'x-codex-session', 'x-bridge-admin']) assert.equal(ds[name], undefined);
  const oa = upstreamHeaders(incoming, 'openai', {});
  assert.equal(oa.authorization, incoming.authorization); assert.equal(oa['chatgpt-account-id'], 'account'); assert.equal(oa.cookie, undefined);
});
test('Responses path, payload and delayed SSE chunks survive the DeepSeek route', async t => {
  let complete;
  const gate = new Promise(resolve => complete = resolve);
  const f = await fixture(t, async (req, res) => {
    assert.equal(req.url, '/responses'); assert.equal(req.headers.authorization, 'Bearer vendor-key');
    assert.equal(req.headers['chatgpt-account-id'], undefined);
    let raw = ''; for await (const chunk of req) raw += chunk;
    assert.equal(JSON.parse(raw).model, 'deepseek-flash');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
    await gate;
    res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
  });
  const r = await f.post({ model: 'deepseek/deepseek-flash', stream: true, input: 'test' }, { 'chatgpt-account-id': 'must-not-leak' });
  const reader = r.body.getReader(); const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /response.created/); complete();
  let rest = ''; for (;;) { const next = await reader.read(); if (next.done) break; rest += new TextDecoder().decode(next.value); }
  assert.match(rest, /response.completed/);
});
test('Astra request goes to the Codex backend path with unchanged auth and body', async t => {
  const body = { model: 'gpt-6-astra', stream: true, input: 'public test', store: false };
  const f = await fixture(t, async (req, res) => {
    assert.equal(req.url, '/codex/responses'); assert.equal(req.headers.authorization, 'Bearer parent-oauth');
    let raw = ''; for await (const chunk of req) raw += chunk; assert.deepEqual(JSON.parse(raw), body);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'state' }); res.end('data: ok\n\n');
  });
  const r = await f.post(body); assert.equal(r.status, 200); assert.equal(r.headers.get('x-codex-turn-state'), 'state'); assert.equal(await r.text(), 'data: ok\n\n');
});
test('approval review reaches only the Codex backend with unchanged OAuth and payload', async t => {
  const body = { model: 'codex-auto-review', stream: true, input: 'synthetic approval check', store: false };
  const f = await fixture(t, async (req, res) => {
    assert.equal(req.url, '/codex/responses');
    assert.equal(req.headers.authorization, 'Bearer parent-oauth');
    assert.equal(req.headers['chatgpt-account-id'], 'test-account');
    assert.notEqual(req.headers.authorization, 'Bearer vendor-key');
    let raw = ''; for await (const chunk of req) raw += chunk;
    assert.deepEqual(JSON.parse(raw), body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
  });
  const r = await f.post(body, { 'chatgpt-account-id': 'test-account' });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /response.completed/);
  assert.equal(f.bridge.stats.routes.openai, 1);
  assert.equal(f.bridge.stats.routes.deepseek, 0);
});
test('invalid, unauthenticated, browser and unsupported requests never hit upstream', async t => {
  let calls = 0; const f = await fixture(t, (_req, res) => { calls++; res.end(); }, { bodyLimit: 200 });
  assert.equal((await f.post('bad-json')).status, 400);
  assert.equal((await f.post({ model: 'deepseek-flash' }, { authorization: '' })).status, 401);
  assert.equal((await f.post({ model: 'deepseek-flash' }, { origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await f.post({ model: 'deepseek-flash' }, {}, '/v1/arbitrary')).status, 404);
  assert.equal((await f.post({ model: 'deepseek-flash', previous_response_id: 'stored-id' })).status, 400);
  assert.equal((await f.post({ model: null })).status, 400);
  assert.equal(calls, 0);
});
test('built-in web search forwards its model-free payload only to the Codex backend', async t => {
  const body = { query: 'synthetic public documentation lookup', model: 'not-an-inference-model' };
  const f = await fixture(t, async (req, res) => {
    assert.equal(req.url, '/codex/alpha/search'); assert.equal(req.headers.authorization, 'Bearer parent-oauth');
    let raw=''; for await (const chunk of req) raw+=chunk;
    assert.deepEqual(JSON.parse(raw), body); res.end('{"ok":true}');
  });
  const r=await f.post(body,{},'/v1/alpha/search'); assert.equal(r.status,200); assert.equal((await r.json()).ok,true);
  assert.equal(f.bridge.stats.routes.deepseek,0);
});
test('encrypted collaboration assignments fail explicitly on DeepSeek and remain untouched on OpenAI', async t => {
  let calls=0; const input=[{type:'agent_message',content:[{type:'input_text',text:'sender metadata'},{type:'encrypted_content',encrypted_content:'opaque-test-value'}]}];
  const f=await fixture(t,async(req,res)=>{
    calls++;let raw='';for await(const chunk of req)raw+=chunk;assert.deepEqual(JSON.parse(raw).input,input);res.end('{}');
  });
  const ds=await f.post({model:'deepseek-flash',input});assert.equal(ds.status,400);
  assert.equal((await ds.json()).error.code,'unsupported_collaboration_format');assert.equal(calls,0);
  const oa=await f.post({model:'gpt-5.6-luna',input});assert.equal(oa.status,200);await oa.text();assert.equal(calls,1);
});
test('truncated upstream streaming remains a failure rather than caller cancellation', async t => {
  let finished; const logged=new Promise(resolve=>finished=resolve);
  const f=await fixture(t, (_req,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'}); res.write('data: partial\n\n');
    setTimeout(()=>res.destroy(),30);
  },{log:record=>{if(['failed','cancelled'].includes(record.event))finished(record);}});
  const r=await f.post({model:'deepseek-flash',stream:true}); await assert.rejects(r.text());
  const record=await logged; assert.equal(record.event,'failed'); assert.equal(record.status,502); assert.equal(f.bridge.stats.failed,1);
});
test('upstream errors and redirects are sanitized and never followed', async t => {
  const f = await fixture(t, (_req, res) => { res.writeHead(302, { location: 'http://not-a-target.invalid' }); res.end('secret upstream body'); });
  const r = await f.post({ model: 'deepseek-flash' }); assert.equal(r.status, 502);
  const text = await r.text(); assert.doesNotMatch(text, /secret upstream body|vendor-key|parent-oauth/);
});
test('timeouts return a bounded clean error', async t => {
  const f = await fixture(t, () => {}, { timeoutMs: 80 });
  const r = await f.post({ model: 'deepseek-flash' }); assert.equal(r.status, 504);
  assert.equal((await r.json()).error.code, 'deadline_timeout');
});
test('compressed upstream SSE retains its encoding and decodes correctly', async t => {
  const event = 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(event));
  });
  const r = await f.post({ model: 'deepseek-flash', stream: true });
  assert.equal(r.headers.get('content-encoding'), 'gzip');
  assert.equal(await r.text(), event);
});
test('upstream idle timeout is classified separately from transport failure', async t => {
  const f = await fixture(t, () => {}, { idleTimeoutMs: 60 });
  const r = await f.post({ model: 'deepseek-flash' });
  assert.equal(r.status, 504); assert.equal((await r.json()).error.code, 'idle_timeout');
});
test('caller cancellation is not reported as a failed timeout', async t => {
  let finished; const logged = new Promise(resolve => finished = resolve);
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: initial\n\n');
  }, { log: record => { if (['cancelled','failed'].includes(record.event)) finished(record); } });
  await new Promise(resolve => {
    const req = http.request(f.url + '/v1/responses', {method:'POST',headers:{authorization:'Bearer parent-oauth','content-type':'application/json'}}, res => {
      res.once('data', () => { res.destroy(); resolve(); });
    });
    req.end(JSON.stringify({model:'deepseek-flash',stream:true}));
  });
  const record = await Promise.race([logged, new Promise((_, reject) => { const timer=setTimeout(()=>reject(Error('cancellation not logged')),2000);timer.unref(); })]);
  assert.equal(record.code, 'client_cancelled', JSON.stringify(record)); assert.equal(f.bridge.stats.failed, 0); assert.equal(f.bridge.stats.cancelled, 1);
});
test('Codex zstd requests are decompressed with an expansion limit', async t => {
  let calls = 0;
  const f = await fixture(t, async (req, res) => {
    calls++; assert.equal(req.headers['content-encoding'], undefined);
    let raw = ''; for await (const c of req) raw += c;
    assert.equal(JSON.parse(raw).model, 'deepseek-flash'); res.end('{}');
  }, { bodyLimit: 512 });
  const send = body => fetch(f.url + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer parent-oauth', 'content-type': 'application/json', 'content-encoding': 'zstd' }, body });
  const r = await send(zlib.zstdCompressSync(Buffer.from('{"model":"deepseek-flash","input":"test"}')));
  assert.equal(r.status, 200); await r.text();
  assert.equal((await send(Buffer.from('invalid'))).status, 400);
  assert.equal((await send(zlib.zstdCompressSync(Buffer.from(JSON.stringify({ model: 'deepseek-flash', input: 'a'.repeat(10000) }))))).status, 413);
  assert.equal(calls, 1);
});
test('missing vendor key fails locally, administration requires its own token', async t => {
  const f = await fixture(t, (_req, res) => res.end(), { keys: {} });
  assert.equal((await f.post({ model: 'deepseek-flash' })).status, 503);
  const h = await (await fetch(f.url + '/health')).json(); assert.equal(h.credentials.deepseek, false);
  assert.equal((await fetch(f.url + '/admin/stop', { method: 'POST' })).status, 401);
});
