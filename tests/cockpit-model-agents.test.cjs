'use strict';
// Model = agent through the assembled bridge: a Codex /v1/responses request for an agent model is
// served by the chat facade with a mock interactive runner, streamed back as a Responses stream,
// and leaves a real Wayfarer chat session behind. No provider, credential or runtime state.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createBridge } = require('../src/bridge/selective-bridge.js');
const { parseEnvironment, conversation, modeFor, AGENT_MODELS, CLAUDE_SIDE_MODELS, isAgentModel } = require('../src/bridge/cockpit-model-agents.cjs');

const ROOT = path.resolve(__dirname, '..');
const TOKEN_META = /<meta\s+name="dashboard-token"\s+content="([0-9a-f]{64})">/;
const user = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const assistant = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const ENV = '<environment_context>\n<cwd>C:\\work\\repo</cwd>\n<sandbox_mode>read-only</sandbox_mode>\n<approval_policy>on-request</approval_policy>\n</environment_context>';

async function fixture(t, runners) {
  const upstream = http.createServer((_req, res) => res.end('{}'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const target = 'http://127.0.0.1:' + upstream.address().port;
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-agent-route-'));
  const bridge = createBridge({
    adminToken: 'NEVER_RENDER_ADMIN', authenticate: auth => auth === 'Bearer test',
    keys: { deepseek: 'NEVER_RENDER_KEY' }, targets: { openai: target, deepseek: target }, log: () => {},
    resourceStateRoot: stateRoot, chatWorktree: ROOT, chatMemory: false,
    chatInteractiveRunners: runners,
    chatRunners: { dsh: null, agyWorker: null, findCli: name => (name in runners ? name + '.exe' : null) },
  });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const port = bridge.server.address().port;
  t.after(() => { bridge.stop(); bridge.server.closeAllConnections(); upstream.close(); upstream.closeAllConnections();
    fs.rmSync(stateRoot, { recursive: true, force: true }); });
  return { bridge, url: 'http://127.0.0.1:' + port, port };
}

function events(sseText) {
  return sseText.split('\n\n').filter(Boolean).filter(block => !block.startsWith(':')).map(block => {
    const data = block.split('\n').find(line => line.startsWith('data: '));
    return data ? JSON.parse(data.slice(6)) : null;
  }).filter(Boolean);
}

test('agent models and environment parsing are pure and predictable', () => {
  assert.deepEqual(Object.keys(AGENT_MODELS).filter(key => !AGENT_MODELS[key].model), ['claude-code', 'dsh', 'agy-research']);
  assert.equal(AGENT_MODELS['claude-opus-5-5'].model, 'claude-opus-5-5');
  assert.equal(AGENT_MODELS['dsh-v4-pro'].model, 'deepseek-v4-pro');
  assert.equal(AGENT_MODELS['dsh-entrim-flash-1214'].model, require('../src/chat/cockpit-models.cjs').ENTRIM);
  assert.equal(isAgentModel('gpt-6-astra'), false); assert.equal(isAgentModel('dsh'), true);
  const env = parseEnvironment([user(ENV + '\nfirst')]);
  assert.deepEqual(env, { cwd: 'C:\\work\\repo', sandbox: 'read-only', approval: 'on-request' });
  const { latest, history } = conversation([user(ENV + '\nfirst'), assistant('one'), user('second')]);
  assert.equal(latest, 'second');
  assert.deepEqual(history, [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'one' }]);
  assert.equal(modeFor(AGENT_MODELS['claude-code'], env), 'plan');
  assert.equal(modeFor(AGENT_MODELS['claude-code'], { sandbox: 'workspace-write' }), 'build');
  assert.equal(modeFor(AGENT_MODELS['agy-research'], { sandbox: 'workspace-write' }), 'plan');
});

test('a Codex request for claude-code becomes a Wayfarer turn and streams back as a Responses stream', async t => {
  const runs = [];
  const f = await fixture(t, { claude: async input => {
    runs.push({ prompt: input.prompt, mode: input.mode });
    input.onText?.('partial ');
    return { kind: 'ok', text: 'The repo has three packages.', model: 'claude-fable-5-1' };
  } });
  const response = await fetch(f.url + '/v1/responses', { method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json', session_id: 'thread-abc' },
    body: JSON.stringify({ model: 'claude-code', stream: true, input: [user(ENV + '\nHello'), assistant('Hi.'), user('Summarize the repo')] }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const stream = events(await response.text());
  const types = stream.map(event => event.type);
  assert.deepEqual(types.slice(0, 3), ['response.created', 'response.output_item.added', 'response.content_part.added']);
  assert.equal(types.at(-1), 'response.completed');
  const completed = stream.at(-1);
  assert.equal(completed.response.status, 'completed');
  assert.equal(completed.response.model, 'claude-code');
  assert.equal(completed.response.output[0].content[0].text, 'The repo has three packages.');
  assert.ok(types.includes('response.output_text.delta'));
  // The leaf ran once, in Plan (read-only sandbox), with the current request and the thread context seeded in.
  assert.equal(runs.length, 1);
  assert.equal(runs[0].mode, 'plan');
  assert.match(runs[0].prompt, /Current request:\nSummarize the repo/);
  assert.match(runs[0].prompt, /User: Hello/);
  assert.match(runs[0].prompt, /Codex working folder: C:\\work\\repo/);
  assert.doesNotMatch(runs[0].prompt, /environment_context/);
  // The run left a real chat session behind, titled for the Codex thread.
  const page = await (await fetch(f.url + '/dashboard')).text();
  const token = page.match(TOKEN_META)[1];
  const sessions = await (await fetch(f.url + '/dashboard/api/chat/sessions', { headers: { 'x-dashboard-token': token } })).json();
  const linked = sessions.sessions.find(session => /^Codex thread · Claude Code/.test(session.title));
  assert.ok(linked, 'a Wayfarer session is created for the Codex thread');
  // A second request on the same thread reuses that session and does not reseed the context.
  const again = await fetch(f.url + '/v1/responses', { method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json', session_id: 'thread-abc' },
    body: JSON.stringify({ model: 'claude-code', stream: true, input: [user(ENV + '\nHello'), assistant('Hi.'), user('Summarize the repo'), assistant('The repo has three packages.'), user('Which is largest?')] }) });
  assert.equal(again.status, 200);
  await again.text();
  assert.equal(runs.length, 2);
  // The chat now owns the history: the second prompt is its transcript rendering, ending with the
  // new request, and the thread context is not seeded a second time.
  assert.match(runs[1].prompt, /User: Which is largest\?$/);
  assert.equal((runs[1].prompt.match(/Context from the Codex thread/g) || []).length, 1);
  const after = await (await fetch(f.url + '/dashboard/api/chat/sessions', { headers: { 'x-dashboard-token': token } })).json();
  assert.equal(after.sessions.filter(session => /^Codex thread · Claude Code/.test(session.title)).length, 1);
  // Proxy accounting saw an agent route, never an upstream call.
  const health = await (await fetch(f.url + '/health', { headers: { authorization: 'Bearer test' } })).json();
  assert.equal(health.routes.agent, 2);
  assert.equal(health.routes.openai, 0);
});

test('a non-agent model still goes upstream and an unmounted chat never intercepts', async t => {
  const f = await fixture(t, { claude: async () => ({ kind: 'ok', text: 'x' }) });
  const response = await fetch(f.url + '/v1/responses', { method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6-astra', input: [user('hi')] }) });
  assert.equal(response.status, 200);
  const health = await (await fetch(f.url + '/health', { headers: { authorization: 'Bearer test' } })).json();
  assert.equal(health.routes.openai, 1);
  assert.equal(health.routes.agent, 0);
});

// ---- Claude Code side: /anthropic passthrough and the Messages facade ---------------------------

async function anthropicFixture(t, runners) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ path: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake', 'x-secret-upstream': 'never' });
      res.end(JSON.stringify({ id: 'msg_upstream', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from anthropic' }] }));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const target = 'http://127.0.0.1:' + upstream.address().port;
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-anthropic-route-'));
  const bridge = createBridge({
    adminToken: 'NEVER_RENDER_ADMIN', authenticate: auth => auth === 'Bearer test',
    keys: { deepseek: 'NEVER_RENDER_KEY' }, targets: { openai: target, deepseek: target }, anthropicTarget: target, log: () => {},
    resourceStateRoot: stateRoot, chatWorktree: ROOT, chatMemory: false,
    chatInteractiveRunners: runners,
    chatRunners: { dsh: null, agyWorker: null, findCli: name => (name in runners ? name + '.exe' : null) },
  });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const port = bridge.server.address().port;
  t.after(() => { bridge.stop(); bridge.server.closeAllConnections(); upstream.close(); upstream.closeAllConnections();
    fs.rmSync(stateRoot, { recursive: true, force: true }); });
  return { bridge, url: 'http://127.0.0.1:' + port, port, seen };
}

test('claude-* requests pass through /anthropic with Claude Code\'s own credential and nothing else', async t => {
  const f = await anthropicFixture(t, { codex: async () => ({ kind: 'ok', text: 'x' }) });
  const response = await fetch(f.url + '/anthropic/v1/messages?beta=true', { method: 'POST',
    headers: { authorization: 'Bearer sk-ant-oat-claude-code', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20',
      'content-type': 'application/json', 'x-forwarded-for': 'evil', cookie: 'no' },
    body: JSON.stringify({ model: 'claude-opus-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.content[0].text, 'from anthropic');
  assert.equal(response.headers.get('request-id'), 'req_fake');
  assert.equal(response.headers.get('x-secret-upstream'), null, 'unlisted upstream headers are not relayed');
  assert.deepEqual(f.seen.map(entry => entry.path), ['/v1/messages?beta=true']);
  assert.equal(f.seen[0].headers.authorization, 'Bearer sk-ant-oat-claude-code');
  assert.equal(f.seen[0].headers['anthropic-beta'], 'oauth-2025-04-20');
  assert.equal(f.seen[0].headers['x-forwarded-for'], undefined);
  assert.equal(f.seen[0].headers.cookie, undefined);
  assert.equal(JSON.parse(f.seen[0].body).model, 'claude-opus-5');
  // No credential at all is refused before anything is forwarded.
  const refused = await fetch(f.url + '/anthropic/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5', messages: [] }) });
  assert.equal(refused.status, 401);
  assert.equal(f.seen.length, 1);
  const health = await (await fetch(f.url + '/health', { headers: { authorization: 'Bearer test' } })).json();
  // Both attempts were anthropic-route requests; the refused one is counted as failed, never forwarded.
  assert.equal(health.routes.anthropic, 2);
  assert.equal(health.failed, 1);
});

test('a Claude Code request for codex-astra becomes a Wayfarer turn streamed back as a Messages stream', async t => {
  const runs = [];
  const f = await anthropicFixture(t, { codex: async input => { runs.push(input); return { kind: 'ok', text: 'Astra says: three packages.', model: 'gpt-6-astra' }; } });
  const response = await fetch(f.url + '/anthropic/v1/messages', { method: 'POST',
    headers: { authorization: 'Bearer sk-ant-oat-claude-code', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'codex-astra', max_tokens: 4096, stream: true, metadata: { user_id: 'session_abc' },
      system: 'You are Claude Code.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the repo' }] }] }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const stream = events(await response.text());
  const types = stream.map(event => event.type);
  assert.deepEqual(types.slice(0, 2), ['message_start', 'content_block_start']);
  assert.deepEqual(types.slice(-3), ['content_block_stop', 'message_delta', 'message_stop']);
  assert.equal(stream[0].message.model, 'codex-astra');
  const text = stream.filter(event => event.type === 'content_block_delta').map(event => event.delta.text).join('');
  assert.equal(text, 'Astra says: three packages.');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].mode, 'plan');
  assert.equal(runs[0].model, 'gpt-6-astra');
  assert.match(runs[0].prompt, /Claude Code thread · Codex Astra: Summarize the repo/);
  assert.equal(f.seen.length, 0, 'nothing reached Anthropic');
  const health = await (await fetch(f.url + '/health', { headers: { authorization: 'Bearer test' } })).json();
  assert.equal(health.routes.agent, 1);
});

test('all model pins are selectable and route to the exact provider ID', () => {
  const { CATALOG, CLAUDE, CLAUDE_PINS, AGY_MODELS, ENTRIM } = require('../src/chat/cockpit-models.cjs');
  const picker = require('../catalog/codex-models.json').models.filter(row => row.visibility === 'list');
  assert.equal(new Set(AGY_MODELS).size, 23);
  assert.ok(!AGY_MODELS.includes('gemini-4-carbon-xhigh'));
  assert.ok(!AGY_MODELS.includes('gemini-3.8-flash-medium'));
  assert.deepEqual(Object.values(CLAUDE), ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.deepEqual(CLAUDE_PINS, ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.equal(CATALOG.dsh.fallback, 'deepseek-flash');
  for (const [key, entry] of Object.entries(CATALOG)) {
    assert.ok(entry.models.includes(entry.fallback));
    if (key !== 'dsh') assert.ok(!entry.models.includes(ENTRIM));
  }
  for (const [slug, agent] of Object.entries(AGENT_MODELS)) {
    assert.ok(picker.some(row => row.slug === slug), slug);
    if (agent.model) assert.ok(CATALOG[agent.provider].models.includes(agent.model), slug);
  }
  for (const [slug, agent] of Object.entries(CLAUDE_SIDE_MODELS)) {
    if (agent.model) assert.ok(CATALOG[agent.provider].models.includes(agent.model), slug);
  }
  assert.equal(CLAUDE_SIDE_MODELS['codex-gpt-6.3-astra'].model, 'gpt-6.3-astra');
  assert.equal(CLAUDE_SIDE_MODELS['codex-gpt-6.2-sol'].model, 'gpt-6.2-sol');
  assert.equal(CLAUDE_SIDE_MODELS['codex-gpt-6.1-terra'].model, 'gpt-6.1-terra');
  assert.equal(CLAUDE_SIDE_MODELS['codex-gpt-6-luna'].model, 'gpt-6-luna');
  for (const id of AGY_MODELS) {
    const agent = AGENT_MODELS['agy-' + id];
    assert.equal(agent.model, id);
    assert.equal(modeFor(agent, { sandbox: 'workspace-write' }), 'plan');
  }
  assert.deepEqual(require('../src/bridge/selective-bridge.js').routeModel('deepseek-v4-pro'),
    { provider: 'deepseek', model: 'deepseek-v4-pro' });
});

test('a pinned Claude picker request reaches the interactive runner unchanged', async t => {
  const calls = [];
  const f = await fixture(t, { claude: async input => {
    calls.push(input.model);
    return { kind: 'ok', text: 'pin verified', model: input.model };
  } });
  for (const model of require('../src/chat/cockpit-models.cjs').CLAUDE_PINS) {
    const response = await fetch(f.url + '/v1/responses', { method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json', session_id: 'pin-' + model },
      body: JSON.stringify({ model, stream: true, input: [user(ENV + '\nCheck the pin')] }) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /pin verified/);
    assert.equal(calls.at(-1), model);
  }
});
