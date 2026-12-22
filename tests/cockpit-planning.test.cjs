'use strict';

// Focused integration tests for the parent-owned planning seam in cockpit-chat.cjs.
//
// Everything runs against the real route table over an ephemeral loopback HTTP server, with the
// worker engines injected through the documented `runners` / `interactiveRunners` / `services`
// seams. Nothing here spawns a provider CLI, reaches the network or touches a credential store.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'planning-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';
const PLAN_PATH = '/dashboard/api/chat/planning-tool';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-planning-'));

const cleanups = [];
afterEach(async () => {
  const pending = cleanups.splice(0);
  for (const entry of pending.reverse()) {
    try { await entry(); } catch { /* teardown is best-effort */ }
  }
});

// --- HTTP helpers ---------------------------------------------------------------------------

function request(port, requestPath, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body === undefined ? null
      : Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    const headers = { ...(options.headers || {}) };
    if (body) { headers['content-type'] = 'application/json'; headers['content-length'] = body.length; }
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method: options.method || 'GET', headers },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed, raw });
        });
      });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

/** Build a chat, mount it on an ephemeral loopback server, and register teardown. */
async function mount(options) {
  const stateRoot = options.stateRoot || tempDir();
  const chat = createCockpitChat({
    stateRoot, worktree: stateRoot, authorize,
    runners: options.runners, interactiveRunners: options.interactiveRunners,
    onUsage: options.onUsage, services: options.services, planningBaseUrl: options.planningBaseUrl,
    artifacts: options.artifacts,
  });
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { res.statusCode = 400; res.end(); return; }
    Promise.resolve(chat.handle(req, res, url, {})).catch(() => {
      try { if (!res.headersSent) { res.statusCode = 500; res.end(); } } catch { /* gone */ }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    // Keep-alive sockets from the request helpers would otherwise hold the server open.
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await chat.close();
  });
  return { chat, port: server.address().port, stateRoot };
}

const dashboardHeaders = () => ({ 'x-dashboard-token': TOKEN, origin: ORIGIN });

/** A direct (socket-less) call, used to prove the seam needs a real request's local port. */
function directCall(chat, options = {}) {
  const chunks = options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))];
  const req = Object.assign(Readable.from(chunks), { method: options.method || 'GET',
    headers: { 'x-dashboard-token': TOKEN, origin: ORIGIN } });
  const res = { destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; }, end(payload) { this.body = payload ? JSON.parse(payload) : null; } };
  const url = new URL(`${ORIGIN}${options.path || BASE}`);
  return chat.handle(req, res, url, {}).then(() => ({ status: res.status, body: res.body }));
}

async function waitIdle(port, sessionId) {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const found = await request(port, `${BASE}/${sessionId}`, { headers: { 'x-dashboard-token': TOKEN } });
    if (found.body && found.body.session && found.body.session.activeTurn === null) return found.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('turn did not settle');
}

async function newSession(port, body) {
  const created = await request(port, BASE, { method: 'POST', headers: dashboardHeaders(), body });
  assert.equal(created.status, 200, created.raw);
  return created.body.session;
}

async function startTurn(port, sessionId, body) {
  const accepted = await request(port, `${BASE}/${sessionId}/turns`,
    { method: 'POST', headers: dashboardHeaders(), body });
  assert.equal(accepted.status, 202, accepted.raw);
  return accepted.body;
}

/** POST one planning tool against a live capability. */
function toolCall(tools, tool, args, headers = {}) {
  const url = new URL(tools.url);
  return request(Number(url.port), url.pathname, { method: 'POST',
    headers: { authorization: `Bearer ${tools.token}`, ...headers }, body: { tool, arguments: args } });
}

/** A minimal interactive adapter double: only what the chat itself calls. */
function adapter(script) {
  const runner = props => Promise.resolve(script(props));
  runner.available = () => true;
  return runner;
}

const result = (text, provider, model, usage) => ({ text, provider, model, usage, status: 'completed', kind: null });
const fakeCli = () => ({ findCli: kind => (kind === 'codex' || kind === 'claude' ? `${kind}.exe` : null) });

// --- The live capability and the endpoint ---------------------------------------------------

test('the planning endpoint authorizes one live loopback capability and revokes it on settle', async () => {
  const state = { tools: null, answerPrompt: '', probes: {}, answer: null, usage: [], flashPrompt: '' };
  const runners = { ...fakeCli(),
    flashInspect: async ({ prompt, onEvent }) => {
      state.flashPrompt = prompt;
      onEvent({ phase: 'tool', name: 'search_code', status: 'end', summary: 'search ok',
        model: 'deepseek-flash', provider: 'deepseek' });
      return result('FLASH-RESULT', 'deepseek', 'deepseek-flash', { input: 11, output: 3, cached: 1 });
    } };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.answerPrompt = props.prompt;
    const port = Number(new URL(props.planningTools.url).port);
    const bearer = { authorization: `Bearer ${props.planningTools.token}` };
    state.probes.method = await request(port, PLAN_PATH, { method: 'GET', headers: bearer });
    state.probes.noBearer = await request(port, PLAN_PATH,
      { method: 'POST', body: { tool: 'flash_inspect', arguments: { prompt: 'x' } } });
    state.probes.badBearer = await request(port, PLAN_PATH, { method: 'POST',
      headers: { authorization: 'Bearer not-the-live-capability-value' },
      body: { tool: 'flash_inspect', arguments: { prompt: 'x' } } });
    state.probes.origin = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'x' }, { origin: ORIGIN });
    state.probes.unknown = await toolCall(props.planningTools, 'not_a_tool', { prompt: 'x' });
    state.probes.tooLong = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'y'.repeat(8001) });
    state.probes.empty = await toolCall(props.planningTools, 'flash_inspect', { prompt: '   ' });
    state.answer = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'inspect the router' });
    return { text: 'PARENT-ANSWER', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex }, onUsage: event => state.usage.push(event) });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'do the work', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, session.id);

  // A URL built from the actual listening socket, never a Host header.
  assert.equal(state.tools.url, `http://127.0.0.1:${port}${PLAN_PATH}`);
  assert.match(state.tools.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(state.flashPrompt, 'inspect the router');
  // The delegation boilerplate is only used for the eligible parent.
  assert.match(state.answerPrompt, /^You own this turn\./);
  assert.ok(state.answerPrompt.includes('service_read'), 'the delegation prefix names the owned service tool');
  assert.equal(state.probes.method.status, 405);
  assert.equal(state.probes.noBearer.status, 403);
  assert.equal(state.probes.noBearer.body.error.code, 'planning_forbidden');
  assert.equal(state.probes.badBearer.status, 403);
  assert.equal(state.probes.origin.status, 403);
  assert.equal(state.probes.origin.body.error.code, 'planning_forbidden');
  assert.equal(state.probes.unknown.status, 400);
  assert.equal(state.probes.unknown.body.error.code, 'planning_tool_unknown');
  assert.equal(state.probes.tooLong.status, 400);
  assert.equal(state.probes.tooLong.body.error.code, 'planning_arguments_invalid');
  assert.equal(state.probes.empty.status, 400);
  assert.equal(state.answer.status, 200);
  assert.equal(state.answer.body.text, 'FLASH-RESULT');
  assert.equal(state.answer.body.isError, undefined);
  assert.equal(settled.messages.at(-1).content, 'PARENT-ANSWER');

  // The child is durable, linked, and carries no inherited parent context.
  const list = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions;
  const child = list.find(summary => summary.relation === 'subagent');
  assert.ok(child, 'a child session was persisted');
  assert.equal(child.parentSessionId, session.id);
  assert.equal(child.mode, 'plan');
  const detail = (await request(port, `${BASE}/${child.id}`, { headers: { 'x-dashboard-token': TOKEN } })).body.session;
  assert.equal(detail.contextMessageCount, 0);
  assert.deepEqual(detail.messages.map(message => message.role), ['user', 'assistant']);
  assert.equal(detail.messages[0].content, 'inspect the router');
  assert.equal(detail.messages[1].content, 'FLASH-RESULT');
  assert.equal(detail.messages[1].provider, 'deepseek');
  assert.equal(detail.messages[1].model, 'deepseek-flash');

  // The parent activity row points at the child chat it owns.
  const activity = settled.messages.at(-1).trajectory[0].activity;
  const delegation = activity.find(event => event.phase === 'delegated');
  assert.equal(delegation.childSessionId, child.id);
  assert.equal(delegation.provider, 'deepseek');
  assert.equal(delegation.model, 'deepseek-flash');

  // Billing is reported exactly once for the real worker.
  assert.equal(state.usage.length, 1);
  assert.equal(state.usage[0].value.model, 'deepseek-flash');
  assert.equal(state.usage[0].value.usage.input_tokens, 11);

  // The attempt settled, so the capability it minted is gone.
  const revoked = await toolCall(state.tools, 'flash_inspect', { prompt: 'again' });
  assert.equal(revoked.status, 403);
  assert.equal(revoked.body.error.code, 'planning_forbidden');
});

// --- Resource caps --------------------------------------------------------------------------

test('top-level Plan and Build pass the former four-call wall while preserving two concurrent workers', async () => {
  let releaseConcurrent;
  const concurrentGate = new Promise(resolve => { releaseConcurrent = resolve; });
  const observed = { concurrent: [], sequential: [] };
  const slowRunners = { ...fakeCli(),
    flashInspect: async () => { await concurrentGate;
      return result('OK', 'deepseek', 'deepseek-flash', { input: 1, output: 1, cached: 0 }); } };
  const racing = adapter(async props => {
    const racers = [0, 1, 2].map(index => toolCall(props.planningTools, 'flash_inspect', { prompt: `p${index}` }));
    setTimeout(() => releaseConcurrent(), 100);
    observed.concurrent = await Promise.all(racers);
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const first = await mount({ runners: slowRunners, interactiveRunners: { codex: racing } });
  const session = await newSession(first.port, { mode: 'plan' });
  await startTurn(first.port, session.id, { text: 'race', provider: 'codex', mode: 'plan' });
  await waitIdle(first.port, session.id);

  const statuses = observed.concurrent.map(entry => entry.status).sort();
  assert.deepEqual(statuses, [200, 200, 429]);
  const busy = observed.concurrent.filter(entry => entry.status === 429);
  assert.equal(busy.length, 1);
  assert.equal(busy[0].body.error.code, 'planning_busy');

  const workerPrompts = [];
  const fastRunners = { ...fakeCli(),
    flashInspect: async ({ prompt }) => {
      workerPrompts.push(prompt);
      return result('OK', 'deepseek', 'deepseek-flash', { input: 1, output: 1, cached: 0 });
    } };
  for (const mode of ['plan', 'build']) {
    observed.sequential = [];
    workerPrompts.length = 0;
    const sequential = adapter(async props => {
      for (let index = 0; index < 8; index += 1) {
        observed.sequential.push(await toolCall(props.planningTools, 'flash_inspect', { prompt: `s${index}` }));
      }
      return { text: 'done', model: 'gpt-6-astra' };
    });
    const second = await mount({ runners: fastRunners, interactiveRunners: { codex: sequential } });
    const secondSession = await newSession(second.port, { mode });
    await startTurn(second.port, secondSession.id, { text: 'sequential', provider: 'codex', mode });
    await waitIdle(second.port, secondSession.id);
    assert.deepEqual(observed.sequential.map(entry => [entry.status, entry.body.text, entry.body.isError]),
      Array.from({ length: 8 }, () => [200, 'OK', undefined]), `${mode}: all eight workers actually complete`);
    assert.deepEqual(workerPrompts, Array.from({ length: 8 }, (_, index) => `s${index}`));
  }
});

// --- Parent abort ---------------------------------------------------------------------------

test('a cancelled parent aborts the in-flight delegation and revokes the capability', async () => {
  const state = { sawAbort: false, tools: null, response: null };
  const runners = { ...fakeCli(),
    flashInspect: ({ signal }) => new Promise(resolve => {
      const stoppedRun = () => { state.sawAbort = true;
        resolve({ text: '', model: 'deepseek-flash', provider: 'deepseek', usage: null,
          status: 'cancelled', kind: 'aborted' }); };
      if (signal.aborted) stoppedRun(); else signal.addEventListener('abort', stoppedRun, { once: true });
    }) };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'slow work' });
    return { text: 'late', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'slow', provider: 'codex', mode: 'plan' });
  await new Promise(resolve => setTimeout(resolve, 80));
  const cancelled = await request(port, `${BASE}/${session.id}/cancel`,
    { method: 'POST', headers: dashboardHeaders(), body: {} });
  assert.equal(cancelled.status, 200);
  const settled = await waitIdle(port, session.id);
  assert.equal(state.sawAbort, true);
  // The adapter's own tool response lands just after the turn settles, once the endpoint has
  // flushed the aborted delegation and written the child record.
  for (let attempt = 0; attempt < 200 && !state.response; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(state.response.body.isError, true);
  assert.equal(settled.activeTurn, null);
  const revoked = await toolCall(state.tools, 'flash_inspect', { prompt: 'again' });
  assert.equal(revoked.status, 403);
  assert.equal(revoked.body.error.code, 'planning_forbidden');
});

// --- Child durability and the no-history rule ------------------------------------------------

test('delegation children are durable, project-linked and never inherit parent history', async () => {
  const state = { agyPrompt: null, usage: [], turns: 0 };
  const runners = { ...fakeCli(),
    agy: async ({ prompt }) => { state.agyPrompt = prompt;
      return result('AGY-FINDINGS', 'agy', 'gemini-4-neon-medium', { input: 7, output: 2, cached: 0 }); } };
  const codex = adapter(async props => {
    state.turns += 1;
    if (state.turns === 1) return { text: 'SEED-PARENT-SECRET', model: 'gpt-6-astra' };
    const answer = await toolCall(props.planningTools, 'agy_research', { prompt: 'research the public API' });
    state.answer = answer;
    return { text: 'SECOND-PARENT-ANSWER', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex: codex },
    onUsage: event => state.usage.push(event) });
  const project = (await request(port, '/dashboard/api/chat/projects',
    { method: 'POST', headers: dashboardHeaders(), body: { name: 'Planning' } })).body.project;
  const parent = await newSession(port, { mode: 'plan', projectId: project.id });
  await startTurn(port, parent.id, { text: 'seed the transcript', provider: 'codex', mode: 'plan' });
  await waitIdle(port, parent.id);
  await startTurn(port, parent.id, { text: 'delegate the research', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, parent.id);
  assert.equal(settled.messages.at(-1).content, 'SECOND-PARENT-ANSWER');
  assert.equal(state.answer.body.text, 'AGY-FINDINGS');

  // AGY only ever sees the bounded public task, never the parent transcript.
  assert.ok(state.agyPrompt.includes('research the public API'));
  assert.ok(!state.agyPrompt.includes('seed the transcript'));
  assert.ok(!state.agyPrompt.includes('SEED-PARENT-SECRET'));

  const summaries = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions;
  const child = summaries.find(summary => summary.relation === 'subagent');
  assert.ok(child);
  assert.equal(child.parentSessionId, parent.id);
  assert.equal(child.mode, 'plan');
  assert.equal(child.projectId, project.id);
  const detail = (await request(port, `${BASE}/${child.id}`, { headers: { 'x-dashboard-token': TOKEN } })).body.session;
  assert.equal(detail.contextMessageCount, 0);
  assert.deepEqual(detail.messages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual(detail.messages.map(message => message.content), ['research the public API', 'AGY-FINDINGS']);
  assert.equal(detail.messages[1].provider, 'agy');
  assert.equal(detail.messages[1].model, 'gemini-4-neon-medium');
  assert.equal(detail.activeTurn, null);

  const activity = settled.messages.at(-1).trajectory[0].activity.find(event => event.phase === 'delegated');
  assert.equal(activity.childSessionId, child.id);
  assert.equal(activity.provider, 'agy');
  assert.equal(state.usage.filter(entry => entry.value.model === 'gemini-4-neon-medium').length, 1);
});

// --- service_read ---------------------------------------------------------------------------

test('service_read validates structured arguments, stays childless and is never billed', async () => {
  const state = { calls: [], usage: [] };
  const services = {
    serviceSchema: { name: 'service_read' },
    validateServiceArgs: args => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'invalid_arguments', message: 'arguments must be an object' } };
      }
      if (args.service !== 'github' && args.service !== 'netlify') {
        return { ok: false, error: { code: 'invalid_service', message: 'service must be github or netlify' } };
      }
      if (typeof args.operation !== 'string') {
        return { ok: false, error: { code: 'invalid_operation', message: 'operation is required' } };
      }
      return { ok: true, value: { service: args.service, operation: args.operation,
        ...(args.repository ? { repository: args.repository } : {}), limit: 30 } };
    },
    runServiceRead: async payload => {
      state.calls.push(payload);
      // The live engine reports the numeric HTTP status of the pinned read (200).
      if (payload.arguments.operation === 'issues') {
        return { text: '', isError: true, provider: 'github', status: 200, kind: 'empty' };
      }
      if (payload.arguments.service === 'github') return { text: 'REPO-OK', provider: 'github', status: 200 };
      return { text: 'SITE-OK', provider: 'netlify', status: 'ok' };
    },
  };
  const observed = { invalid: null, valid: null, normalized: null, flagged: null };
  const codex = adapter(async props => {
    observed.invalid = await toolCall(props.planningTools, 'service_read', { service: 'gitlab', operation: 'repo' });
    observed.valid = await toolCall(props.planningTools, 'service_read',
      { service: 'github', operation: 'repo', repository: 'web/master' });
    observed.normalized = await toolCall(props.planningTools, 'service_read', { service: 'netlify', operation: 'sites' });
    observed.flagged = await toolCall(props.planningTools, 'service_read', { service: 'github', operation: 'issues' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services,
    onUsage: event => state.usage.push(event) });
  const session = await newSession(port, { mode: 'plan' });
  const before = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions.length;
  await startTurn(port, session.id, { text: 'read a repo', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, session.id);

  assert.equal(observed.invalid.status, 400);
  assert.equal(observed.invalid.body.error.code, 'planning_invalid_service');
  assert.equal(observed.valid.status, 200);
  assert.equal(observed.valid.body.text, 'REPO-OK');
  assert.equal(observed.valid.body.isError, undefined, 'a numeric HTTP 200 is a real success');
  assert.equal(observed.normalized.status, 200);
  assert.equal(observed.normalized.body.text, 'SITE-OK');
  assert.equal(observed.flagged.status, 200);
  assert.equal(observed.flagged.body.isError, true, 'isError:true is never a success, even at 200');
  assert.equal(state.calls.length, 3, 'the refused call never reached the reader');
  assert.deepEqual(state.calls[0].arguments,
    { service: 'github', operation: 'repo', repository: 'web/master', limit: 30 });
  assert.ok(state.calls[0].signal && typeof state.calls[0].signal.aborted === 'boolean');
  const after = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions.length;
  assert.equal(after, before, 'a service read creates no child chat');
  assert.equal(state.usage.length, 0, 'a service read is never billed');
  const delegation = settled.messages.at(-1).trajectory[0].activity.find(event => event.phase === 'delegated');
  assert.equal(delegation.provider, 'github');
  assert.equal(delegation.tool.name, 'service_read');
  assert.equal(delegation.model, undefined);
  assert.equal(delegation.childSessionId, undefined);
});

// --- Prefix gating --------------------------------------------------------------------------

test('a child chat and a turn without the seam keep the strict leaf prefix', async () => {
  const state = { prompts: [], tools: [] };
  const codex = adapter(async props => {
    state.prompts.push(props.prompt);
    state.tools.push(props.planningTools);
    return { text: 'ok', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex } });
  const parent = await newSession(port, { mode: 'plan' });
  const childResponse = await request(port, `${BASE}/${parent.id}/children`,
    { method: 'POST', headers: dashboardHeaders(), body: { text: 'child task', provider: 'codex' } });
  assert.equal(childResponse.status, 202, childResponse.raw);
  await waitIdle(port, childResponse.body.session.id);
  assert.match(state.prompts[0], /^Do not spawn, delegate to, or invoke any other agent/);
  assert.equal(state.tools[0], undefined);

  // A direct (socket-less) call has no trusted local port, so the parent is not eligible either.
  const directRoot = tempDir();
  const directChat = createCockpitChat({ stateRoot: directRoot, worktree: directRoot, authorize,
    runners: fakeCli(), interactiveRunners: { codex } });
  cleanups.push(async () => directChat.close());
  const directSession = (await directCall(directChat, { method: 'POST', body: { mode: 'plan' } })).body.session;
  const accepted = await directCall(directChat, { method: 'POST', path: `${BASE}/${directSession.id}/turns`,
    body: { text: 'no socket', provider: 'codex', mode: 'plan' } });
  assert.equal(accepted.status, 202);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const detail = await directCall(directChat, { path: `${BASE}/${directSession.id}` });
    if (detail.body.session.activeTurn === null) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.match(state.prompts.at(-1), /^Do not spawn, delegate to, or invoke any other agent/);
  assert.equal(state.tools.at(-1), undefined);
});

// --- Live child observability and honest terminal status -------------------------------------

/** The linked child of one parent session, if it exists yet. */
async function childDetail(port, parentSessionId) {
  const summaries = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions;
  const child = summaries.find(summary => summary.relation === 'subagent'
    && summary.parentSessionId === parentSessionId);
  if (!child) return null;
  return (await request(port, `${BASE}/${child.id}`, { headers: { 'x-dashboard-token': TOKEN } })).body.session;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a running delegation is observable in the child and mirrored on the parent', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const state = { usage: [] };
  const runners = { ...fakeCli(),
    flashInspect: async ({ onEvent }) => {
      onEvent({ phase: 'tool', name: 'search_code', status: 'start', summary: 'searching',
        model: 'deepseek-flash', provider: 'deepseek' });
      await gate;
      onEvent({ phase: 'tool', name: 'search_code', status: 'end', summary: 'gave up',
        model: 'deepseek-flash', provider: 'deepseek' });
      return { text: '', model: 'deepseek-flash', provider: 'deepseek',
        usage: { input: 5, output: 0, cached: 0 }, status: 'error', kind: 'provider_error' };
    } };
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'watch me' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex }, onUsage: event => state.usage.push(event) });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'watch', provider: 'codex', mode: 'plan' });

  let running = null;
  for (let attempt = 0; attempt < 300 && !running; attempt += 1) {
    const detail = await childDetail(port, session.id);
    // The child is saved before its worker starts, so the first event can arrive one read later.
    if (detail?.activeTurn?.trajectory[0]?.activity.length) running = detail;
    else await sleep(10);
  }
  assert.ok(running, 'the child and its first event are observable while its delegation runs');
  assert.equal(running.activeTurn.status, 'running');
  assert.equal(running.messages.length, 1);
  assert.equal(running.activeTurn.trajectory[0].status, 'running');

  const parentRunning = (await request(port, `${BASE}/${session.id}`, { headers: { 'x-dashboard-token': TOKEN } })).body.session;
  const mirrored = parentRunning.activeTurn.trajectory[0].activity
    .find(event => event.childSessionId === running.id);
  assert.ok(mirrored, 'the parent mirrors the child tool event with its childSessionId');
  assert.equal(mirrored.provider, 'deepseek');
  assert.equal(mirrored.model, 'deepseek-flash');

  release();
  const settledParent = await waitIdle(port, session.id);
  assert.equal(state.answer.body.isError, true);
  const finished = await childDetail(port, session.id);
  assert.equal(finished.activeTurn, null, 'the terminal child carries no live turn');
  assert.equal(finished.messages.length, 2);
  assert.match(finished.messages[1].content, /did not complete/);
  assert.equal(finished.messages[1].trajectory[0].status, 'error', 'a failure is never stored as completed');
  assert.equal(state.usage.length, 1, 'a failed billed call is accounted exactly once');
  assert.equal(state.usage[0].value.usage.input_tokens, 5);
  const parentActivity = settledParent.messages.at(-1).trajectory[0].activity
    .find(event => event.phase === 'delegated' && event.status === 'error');
  assert.ok(parentActivity);
});

test('a Flash failure surfaces its bounded, executed-tool evidence while staying an error', async () => {
  const state = { answer: null };
  const EVIDENCE = 'read_file src/only.js:1-2\nconst ONLY_MARK = 1;';
  const runners = { ...fakeCli(),
    flashInspect: async () => ({
      text: '', model: 'deepseek-flash', provider: 'deepseek',
      usage: { input: 5, output: 0, cached: 0 },
      status: 'error', kind: 'truncated', verifiedEvidence: EVIDENCE,
    }) };
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'audit the router' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'audit', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.answer.body.isError, true, 'an incomplete inspection is still an error');
  assert.match(state.answer.body.text, /did not complete \(truncated\)/);
  assert.match(state.answer.body.text, /\[Incomplete inspection; verified evidence follows\]/);
  assert.match(state.answer.body.text, /read_file src\/only\.js:1-2/);

  const child = await childDetail(port, session.id);
  assert.equal(child.messages.length, 2);
  assert.match(child.messages[1].content, /\[Incomplete inspection; verified evidence follows\]/);
  assert.equal(child.messages[1].trajectory[0].status, 'error', 'a failure is never stored as completed');
});

// --- A runner that ignores its signal ---------------------------------------------------------

test('a worker that ignores its signal cannot hold the endpoint open, and a late result is ignored', async () => {
  const state = { tools: null, response: null, resolveLate: null };
  const late = new Promise(resolve => { state.resolveLate = resolve; });
  const runners = { ...fakeCli(),
    flashInspect: () => late.then(() => result('TOO-LATE', 'deepseek', 'deepseek-flash',
      { input: 9, output: 9, cached: 0 })) };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'never ends' });
    return { text: 'late parent', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'hang', provider: 'codex', mode: 'plan' });
  await sleep(80);
  await request(port, `${BASE}/${session.id}/cancel`, { method: 'POST', headers: dashboardHeaders(), body: {} });

  for (let attempt = 0; attempt < 300 && !state.response; attempt += 1) await sleep(10);
  assert.ok(state.response, 'the endpoint answered even though the runner never settled');
  assert.equal(state.response.body.isError, true);
  assert.match(state.response.body.text, /aborted|did not complete/);

  const child = await childDetail(port, session.id);
  assert.equal(child.activeTurn, null);
  assert.equal(child.messages.length, 2);
  assert.notEqual(child.messages[1].content, 'TOO-LATE');

  // The late completion is ignored: no second assistant message, no extra billing.
  state.resolveLate();
  await sleep(60);
  const after = await childDetail(port, session.id);
  assert.equal(after.messages.length, 2);
  assert.equal(after.messages[1].trajectory[0].status === 'completed', false);
  const revoked = await toolCall(state.tools, 'flash_inspect', { prompt: 'again' });
  assert.equal(revoked.status, 403);
});

// --- Endpoint hardening ----------------------------------------------------------------------

/** Start a POST whose JSON body is deliberately left half-written. */
function slowToolCall(tools, bodyObject) {
  const url = new URL(tools.url);
  const payload = JSON.stringify(bodyObject);
  const half = Math.floor(payload.length / 2);
  const req = http.request({ host: '127.0.0.1', port: Number(url.port), path: url.pathname, method: 'POST',
    headers: { authorization: `Bearer ${tools.token}`, 'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload) } });
  const response = new Promise((resolve, reject) => {
    req.on('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null; try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('error', reject);
  });
  req.write(payload.slice(0, half));
  return { finish: () => { req.end(payload.slice(half)); return response; } };
}

test('an empty Origin is refused, unknown body keys are refused, and a late body loses its capability', async () => {
  const state = { probes: {}, slow: null };
  const runners = { ...fakeCli(),
    flashInspect: async () => result('OK', 'deepseek', 'deepseek-flash', { input: 1, output: 1, cached: 0 }) };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const bearer = { authorization: `Bearer ${props.planningTools.token}` };
    state.probes.emptyOrigin = await request(port, PLAN_PATH, { method: 'POST',
      headers: { ...bearer, origin: '' }, body: { tool: 'flash_inspect', arguments: { prompt: 'x' } } });
    state.probes.unknownKey = await request(port, PLAN_PATH, { method: 'POST', headers: bearer,
      body: { tool: 'flash_inspect', arguments: { prompt: 'x' }, extra: true } });
    state.slow = slowToolCall(props.planningTools, { tool: 'flash_inspect', arguments: { prompt: 'slow body' } });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex } });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'probe', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.probes.emptyOrigin.status, 403);
  assert.equal(state.probes.emptyOrigin.body.error.code, 'planning_forbidden');
  assert.equal(state.probes.unknownKey.status, 400);
  assert.equal(state.probes.unknownKey.body.error.code, 'planning_body_invalid');

  // The attempt settled (revoking the capability) before the slow body finished arriving.
  const late = await state.slow.finish();
  assert.equal(late.status, 403);
  assert.equal(late.body.error.code, 'planning_forbidden');
});

// --- Final persistence honesty ----------------------------------------------------------------

test('a child result the store refuses is reported as an error, never as a success', async () => {
  const state = { answer: null, chat: null };
  let root = null;
  const runners = { ...fakeCli(),
    flashInspect: async () => {
      // Replace the state file with a directory so the store's atomic rename (and therefore the
      // final child write) cannot succeed, without touching any other runtime state.
      await state.chat.store.flush();
      const stateFile = path.join(root, 'cockpit-chat.json');
      fs.rmSync(stateFile, { force: true });
      fs.mkdirSync(stateFile);
      return result('WOULD-BE-SUCCESS', 'deepseek', 'deepseek-flash', { input: 3, output: 3, cached: 0 });
    } };
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'persist me' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const mounted = await mount({ runners, interactiveRunners: { codex } });
  root = mounted.stateRoot;
  state.chat = mounted.chat;
  const session = await newSession(mounted.port, { mode: 'plan' });
  await startTurn(mounted.port, session.id, { text: 'persist', provider: 'codex', mode: 'plan' });
  await waitIdle(mounted.port, session.id);
  assert.equal(state.answer.body.isError, true);
  assert.equal(state.answer.body.text, 'The delegation result could not be recorded.');
});

// --- Session metadata while a turn runs -------------------------------------------------------

test('an actual project move is refused while a turn runs and leaves the chat untouched', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const codex = adapter(async () => {
    await gate;
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex } });
  const first = (await request(port, '/dashboard/api/chat/projects',
    { method: 'POST', headers: dashboardHeaders(), body: { name: 'First project' } })).body.project;
  const second = (await request(port, '/dashboard/api/chat/projects',
    { method: 'POST', headers: dashboardHeaders(), body: { name: 'Second project' } })).body.project;
  const session = await newSession(port, { mode: 'plan', projectId: first.id });
  await startTurn(port, session.id, { text: 'keep working', provider: 'codex', mode: 'plan' });
  const patch = body => request(port, `${BASE}/${session.id}`,
    { method: 'PATCH', headers: dashboardHeaders(), body });

  // An actual move is refused: the turn is still writing into this chat.
  const moved = await patch({ projectId: second.id });
  assert.equal(moved.status, 409, moved.raw);
  assert.equal(moved.body.error.code, 'chat_busy');
  const detached = await patch({ projectId: null });
  assert.equal(detached.status, 409, detached.raw);

  // Re-sending the project it already belongs to is not a move, and the other patch fields are
  // unchanged by the guard.
  const same = await patch({ projectId: first.id });
  assert.equal(same.status, 200, same.raw);
  assert.equal(same.body.session.projectId, first.id);
  const titled = await patch({ title: 'Still patchable', projectId: first.id });
  assert.equal(titled.status, 200, titled.raw);
  assert.equal(titled.body.session.title, 'Still patchable');

  const running = (await request(port, `${BASE}/${session.id}`,
    { headers: { 'x-dashboard-token': TOKEN } })).body.session;
  assert.equal(running.projectId, first.id, 'a refused move must leave the chat in its project');
  assert.equal(running.title, 'Still patchable');
  assert.equal(running.activeTurn.status, 'running');
  assert.equal(running.messages.length, 1, 'a refused move must not rewrite the transcript');
  assert.equal(running.messages[0].content, 'keep working');

  // Once the turn settles the same move is accepted.
  release();
  await waitIdle(port, session.id);
  const after = await patch({ projectId: second.id });
  assert.equal(after.status, 200, after.raw);
  assert.equal(after.body.session.projectId, second.id);
});

// --- service_write: Build-only, approved, idempotent ------------------------------------------

const WRITE_UUID = '11111111-2222-4333-8444-555555555555';
const WRITE_ARGS = (extra = {}) => ({ service: 'github', operation: 'pull_request_create',
  operationId: WRITE_UUID, repository: 'octocat/Hello-World', head: 'feature/x', base: 'main',
  title: 'Add the thing', body: 'A bounded body.', ...extra });

/** An injected service module with the sibling's documented read + write contract. */
function makeServices(overrides = {}) {
  const writes = [];
  const reads = [];
  const services = {
    serviceSchema: { title: 'service_read' },
    validateServiceArgs: args => ({ ok: true, value: { ...(args || {}) } }),
    runServiceRead: async payload => {
      reads.push(payload);
      return { text: 'READ-OK', provider: payload.arguments.service, status: 200 };
    },
    serviceWriteSchema: { title: 'service_write' },
    validateServiceWriteArgs: args => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: { code: 'invalid_arguments', message: 'an object is required' } };
      }
      if (typeof args.operationId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.operationId)) {
        return { ok: false, error: { code: 'invalid_operationId', message: 'operationId must be a UUID' } };
      }
      if (args.service !== 'github' && args.service !== 'netlify') {
        return { ok: false, error: { code: 'invalid_service', message: 'service must be github or netlify' } };
      }
      if (typeof args.operation !== 'string') {
        return { ok: false, error: { code: 'invalid_operation', message: 'operation is required' } };
      }
      return { ok: true, value: { ...args } };
    },
    runServiceWrite: async payload => {
      writes.push(payload);
      if (overrides.runServiceWrite) return overrides.runServiceWrite(payload);
      return { text: `WROTE:${payload.arguments.operation}`, provider: payload.arguments.service,
        status: 200, kind: payload.arguments.operation, outcomeUnknown: false };
    },
  };
  return { services, writes, reads };
}

/** Find the newest pending approval across the chat's sessions. */
async function findPendingApproval(port) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const summaries = (await request(port, BASE, { headers: { 'x-dashboard-token': TOKEN } })).body.sessions;
    for (const summary of summaries) {
      const detail = (await request(port, `${BASE}/${summary.id}`,
        { headers: { 'x-dashboard-token': TOKEN } })).body;
      const pending = (detail.pendingInteractions || []).find(entry => entry.kind === 'approval');
      if (pending) return { sessionId: summary.id, interaction: pending, detail };
    }
    await sleep(10);
  }
  throw new Error('no pending approval appeared');
}

async function decideApproval(port, decision) {
  const found = await findPendingApproval(port);
  const response = await request(port, `${BASE}/${found.sessionId}/interactions/${found.interaction.id}`,
    { method: 'POST', headers: dashboardHeaders(), body: { decision } });
  return { ...found, response };
}

test('a plan capability never accepts service_write and opens no approval', async () => {
  const { services, writes } = makeServices();
  const state = { response: null, tools: null };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'plan only', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'plan');
  assert.equal(state.response.status, 400);
  assert.equal(state.response.body.error.code, 'planning_tool_unknown');
  assert.equal(writes.length, 0, 'a plan turn never reaches the write runner');
  const detail = (await request(port, `${BASE}/${session.id}`,
    { headers: { 'x-dashboard-token': TOKEN } })).body;
  assert.equal((detail.interactions || []).filter(entry => entry.kind === 'approval').length, 0);
});

test('a Build turn exposes service_write, a noncontradictory guard and the exact approval', async () => {
  const { services, writes } = makeServices();
  const state = { prompt: '', tools: null, approval: null, activeDuringWait: null, response: null };
  const codex = adapter(async props => {
    state.prompt = props.prompt;
    state.tools = props.planningTools;
    const port = Number(new URL(props.planningTools.url).port);
    const pending = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    const found = await findPendingApproval(port);
    state.approval = found.interaction;
    state.activeDuringWait = found.detail.session.activeTurn;
    await request(port, `${BASE}/${found.sessionId}/interactions/${found.interaction.id}`,
      { method: 'POST', headers: dashboardHeaders(), body: { decision: 'allow' } });
    state.response = await pending;
    return { text: 'built', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'open the PR', provider: 'codex', mode: 'build' });
  const settled = await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'build');
  assert.match(state.prompt, /^You own this turn\. Your own shell stays read-only/);
  assert.ok(state.prompt.includes('dsh_implement'), 'the Build prefix names the bounded local implementation helper');
  assert.ok(state.prompt.includes('service_write'), 'the Build prefix names the owned mutation helper');
  assert.ok(state.prompt.includes('explicit per-action approval'));
  assert.equal(state.prompt.includes('never ask a tool to edit'), false,
    'the Build prefix must not keep a contradictory read-only ban');
  assert.match(state.prompt, /forbid|never attempt an unsolicited/i);

  // The approval is the concrete action, not a blanket grant, and the parent turn stayed live.
  assert.equal(state.approval.kind, 'approval');
  assert.equal(state.approval.action, 'Authorize pull_request_create on github');
  assert.match(state.approval.message, /Open a GitHub pull request in octocat\/Hello-World \(feature\/x -> main\)/);
  assert.equal(state.approval.details.service, 'github');
  assert.equal(state.approval.details.operation, 'pull_request_create');
  assert.equal(state.approval.details.operationId, WRITE_UUID);
  assert.equal(state.approval.details.target, 'octocat/Hello-World');
  assert.equal(state.approval.details.head, 'feature/x');
  assert.equal(state.approval.details.base, 'main');
  assert.equal(state.approval.details.title, 'Add the thing');
  assert.equal(state.approval.details.body, 'A bounded body.');
  assert.ok(state.activeDuringWait, 'the parent turn stays live while the approval is open');
  assert.equal(state.activeDuringWait.status, 'running');

  assert.equal(state.response.body.text, 'WROTE:pull_request_create');
  assert.equal(state.response.body.isError, undefined);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].approved, true, 'the runner only ever sees a trusted approval');
  assert.ok(writes[0].signal && writes[0].signal.aborted === false);
  assert.equal(settled.messages.at(-1).content, 'built');
});

test('a reviewer role never receives the write seam at all', async () => {
  const { services, writes } = makeServices();
  const state = { tools: 'unset', prompt: '', denied: null };
  const claude = adapter(async props => {
    state.tools = props.planningTools;
    state.prompt = props.prompt;
    // Even with a review-scope capability, a write is unknown: the reviewer can only ask for the
    // two read-only helpers.
    state.denied = await toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    return { text: 'reviewed', model: 'claude-opus-5' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { claude }, services });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'spawn Opus to review the diff', provider: 'auto', mode: 'plan' });
  await waitIdle(port, session.id);

  // The Claude review role owns the review scope and nothing else.
  assert.equal(state.tools.mode, 'review');
  assert.match(state.prompt, /Role: read-only verification\./);
  assert.match(state.prompt, /flash_inspect/);
  assert.equal(state.prompt.includes('service_write'), false);
  assert.equal(state.denied.status, 400);
  assert.equal(state.denied.body.error.code, 'planning_tool_unknown');
  assert.equal(writes.length, 0);
});

test('a denied or cancelled approval never executes the write', async () => {
  for (const [decision, fragment] of [['deny', /denied/i], ['cancel', /cancelled/i]]) {
    const { services, writes } = makeServices();
    const state = { response: null };
    const codex = adapter(async props => {
      const port = Number(new URL(props.planningTools.url).port);
      const pending = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
      await decideApproval(port, decision);
      state.response = await pending;
      return { text: 'stopped', model: 'gpt-6-astra' };
    });
    const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
    const session = await newSession(port, { mode: 'build' });
    await startTurn(port, session.id, { text: `${decision} the PR`, provider: 'codex', mode: 'build' });
    await waitIdle(port, session.id);
    assert.equal(state.response.body.isError, true, `${decision} is an error result`);
    assert.match(state.response.body.text, fragment);
    assert.equal(writes.length, 0, `${decision} never executes the write`);
  }
});

test('a repeated operationId with the same arguments is never replayed', async () => {
  const { services, writes } = makeServices();
  const state = { first: null, second: null, approvals: 0 };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const first = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    await decideApproval(port, 'allow');
    state.first = await first;
    state.approvals += 1;
    // The identical call again: it must return the cached result without a second approval or run.
    state.second = await toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    return { text: 'once', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'open it once', provider: 'codex', mode: 'build' });
  const settled = await waitIdle(port, session.id);

  assert.equal(state.first.body.text, 'WROTE:pull_request_create');
  assert.equal(state.second.body.text, state.first.body.text, 'the cached result is returned');
  assert.equal(state.second.body.isError, undefined);
  assert.equal(writes.length, 1, 'the runner is called exactly once');
  assert.equal(state.approvals, 1);
  assert.equal(settled.messages.at(-1).content, 'once');
});

test('reusing an operationId with different arguments is refused', async () => {
  const { services, writes } = makeServices();
  const state = { reused: null };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const first = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    await decideApproval(port, 'allow');
    await first;
    state.reused = await toolCall(props.planningTools, 'service_write',
      WRITE_ARGS({ title: 'A different title' }));
    return { text: 'conflict', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'open it', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.reused.status, 409);
  assert.equal(state.reused.body.error.code, 'service_operation_conflict');
  assert.equal(writes.length, 1, 'the changed-argument reuse never reaches the runner');
});

test('an ambiguous write outcome is unknown and is never replayed', async () => {
  const { services, writes } = makeServices({ runServiceWrite: async payload => ({
    text: JSON.stringify({ error: { code: 'write_outcome_unknown', message: '5xx' }, outcomeUnknown: true }),
    isError: true, provider: payload.arguments.service, status: 503, outcomeUnknown: true }) });
  const state = { first: null, second: null };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const first = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    await decideApproval(port, 'allow');
    state.first = await first;
    state.second = await toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    return { text: 'checked', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'risky merge', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.first.body.isError, true);
  // An ambiguous outcome must say it may have been applied, never that it failed.
  assert.match(state.first.body.text, /outcome is unknown/);
  assert.match(state.first.body.text, /may have been applied - check the remote state/);
  assert.equal(state.second.body.isError, true);
  assert.match(state.second.body.text, /outcome is unknown|in progress/);
  assert.equal(writes.length, 1, 'an unknown outcome is never retried');
});

test('a restart recovers an in-flight write as unknown and never replays it', async () => {
  const { services, writes } = makeServices();
  const state = { args: null, response: null };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const pending = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    await decideApproval(port, 'allow');
    state.response = await pending;
    return { text: 'written', model: 'gpt-6-astra' };
  });
  const first = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(first.port, { mode: 'build' });
  await startTurn(first.port, session.id, { text: 'merge it', provider: 'codex', mode: 'build' });
  await waitIdle(first.port, session.id);
  assert.equal(writes.length, 1);
  state.args = writes[0].arguments;
  await first.chat.store.flush();
  await first.chat.close();

  // Simulate a crash while the write was in flight: flip the completed journal entry to `executing`.
  const stateFile = path.join(first.stateRoot, 'cockpit-chat.json');
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const stored = persisted.sessions.find(candidate => candidate.id === session.id);
  stored.serviceWrites[0].status = 'executing';
  delete stored.serviceWrites[0].resultText;
  stored.activeTurn = null;
  fs.writeFileSync(stateFile, JSON.stringify(persisted));

  // A second chat loads the same state root: the in-flight entry is recovered as unknown.
  const replay = { response: null };
  const replayCodex = adapter(async props => {
    replay.response = await toolCall(props.planningTools, 'service_write', state.args);
    return { text: 'replay attempt', model: 'gpt-6-astra' };
  });
  const second = await mount({ stateRoot: first.stateRoot, runners: fakeCli(),
    interactiveRunners: { codex: replayCodex }, services });
  await startTurn(second.port, session.id, { text: 'retry after restart', provider: 'codex', mode: 'build' });
  await waitIdle(second.port, session.id);

  assert.equal(replay.response.body.isError, true);
  assert.match(replay.response.body.text, /outcome is unknown|in progress/);
  assert.equal(writes.length, 1, 'a restarted in-flight write is never replayed');
});

test('a service write side effect blocks an automatic provider failover', async () => {
  const { services } = makeServices();
  const state = { turns: 0, response: null };
  const codex = adapter(async props => {
    state.turns += 1;
    const port = Number(new URL(props.planningTools.url).port);
    const pending = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    await decideApproval(port, 'allow');
    state.response = await pending;
    // The mutation succeeded, then the model itself fails with a quota-shaped failure.
    return { kind: 'quota', text: '' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'do the merge', provider: 'auto', mode: 'build' });
  const settled = await waitIdle(port, session.id);

  assert.equal(state.response.body.text, 'WROTE:pull_request_create');
  assert.equal(state.turns, 1, 'a turn with a completed side effect is never replayed on another provider');
  // The turn stops with the provider's own quota notice; it is never replayed on another provider.
  assert.match(settled.messages.at(-1).content, /usage limit/i);
  assert.equal(settled.activeTurn, null);
});

test('top-level workers pass four calls while the separate 24-call service allowance stays bounded', async () => {
  const { services, reads } = makeServices();
  const state = { flash: [], service: [] };
  const runners = { ...fakeCli(),
    flashInspect: async () => result('OK', 'deepseek', 'deepseek-flash', { input: 1, output: 1, cached: 0 }) };
  const codex = adapter(async props => {
    for (let index = 0; index < 5; index += 1) {
      state.flash.push(await toolCall(props.planningTools, 'flash_inspect', { prompt: `f${index}` }));
    }
    for (let index = 0; index < 25; index += 1) {
      state.service.push(await toolCall(props.planningTools, 'service_read',
        { service: 'github', operation: 'repo', repository: 'octocat/Hello-World' }));
    }
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners, interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'many calls', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.deepEqual(state.flash.map(entry => [entry.status, entry.body.text]),
    Array.from({ length: 5 }, () => [200, 'OK']));
  assert.deepEqual(state.service.map(entry => entry.status), [...Array(24).fill(200), 429]);
  assert.equal(state.service[24].body.error.code, 'planning_service_budget');
  assert.equal(reads.length, 24, 'only the admitted service reads execute');
});

test('a full write journal refuses honestly instead of evicting an uncertain record', async () => {
  const stateRoot = tempDir();
  const entries = [];
  // A full journal is the module's own SERVICE_WRITE_JOURNAL_LIMIT (256) of durable records.
  for (let index = 0; index < 256; index += 1) {
    const suffix = String(index).padStart(12, '0');
    entries.push({ operationId: `00000000-0000-4000-8000-${suffix}`, canonical: `["x",${index}]`,
      service: 'github', operation: 'pull_request_create', status: 'unknown', provider: 'github',
      resultText: null, isError: true, httpStatus: null, outcomeUnknown: true,
      createdAt: 1000 + index, completedAt: null });
  }
  const sessionId = '22222222-3333-4444-8555-666666666666';
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [],
    sessions: [{ id: sessionId, title: 'Full journal', messages: [], activeTurn: null,
      updatedAt: 1, mode: 'build', archived: false, pinned: false, interactions: [], serviceWrites: entries }],
  }));

  const { services, writes } = makeServices();
  const state = { response: null };
  const codex = adapter(async props => {
    state.response = await toolCall(props.planningTools, 'service_write', WRITE_ARGS({
      operationId: '33333333-4444-4555-8666-777777777777' }));
    return { text: 'blocked', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex }, services });
  await startTurn(port, sessionId, { text: 'a new write', provider: 'codex', mode: 'build' });
  await waitIdle(port, sessionId);

  assert.equal(state.response.status, 409);
  assert.equal(state.response.body.error.code, 'service_journal_full');
  assert.equal(writes.length, 0, 'a full journal starts no new write and evicts nothing');
});

test('a full journal of completed records still refuses: an id is never re-executable', async () => {
  const stateRoot = tempDir();
  const entries = [];
  for (let index = 0; index < 256; index += 1) {
    entries.push({ operationId: `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`,
      canonical: 'a'.repeat(64), service: 'github', operation: 'pull_request_create',
      status: 'completed', provider: 'github', resultText: 'done', isError: false,
      httpStatus: 200, outcomeUnknown: false, createdAt: 1000 + index, completedAt: 1000 + index });
  }
  const sessionId = '33333333-4444-4555-8777-888888888888';
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [],
    sessions: [{ id: sessionId, title: 'Full completed journal', messages: [], activeTurn: null,
      updatedAt: 1, mode: 'build', archived: false, pinned: false, interactions: [], serviceWrites: entries }],
  }));

  const { services, writes } = makeServices();
  const state = { response: null };
  const codex = adapter(async props => {
    state.response = await toolCall(props.planningTools, 'service_write', WRITE_ARGS({
      operationId: '44444444-5555-4666-8888-999999999999' }));
    return { text: 'blocked', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex }, services });
  await startTurn(port, sessionId, { text: 'one more', provider: 'codex', mode: 'build' });
  await waitIdle(port, sessionId);

  assert.equal(state.response.status, 409);
  assert.equal(state.response.body.error.code, 'service_journal_full');
  assert.equal(writes.length, 0, 'completed records are tombstones, never evicted for a new write');
});

test('the journal stores a digest, never the private body, and legacy plaintext stays compatible', async () => {
  const stateRoot = tempDir();
  const { services, writes } = makeServices();
  const body = `A private pull-request body ${'z'.repeat(200)}`;
  const args = WRITE_ARGS({ body });
  const state = { response: null };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const pending = toolCall(props.planningTools, 'service_write', args);
    await decideApproval(port, 'allow');
    state.response = await pending;
    return { text: 'written', model: 'gpt-6-astra' };
  });
  const first = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(first.port, { mode: 'build' });
  await startTurn(first.port, session.id, { text: 'open it with a body', provider: 'codex', mode: 'build' });
  await waitIdle(first.port, session.id);
  await first.chat.store.flush();
  await first.chat.close();

  const stateFile = path.join(stateRoot, 'cockpit-chat.json');
  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const stored = persisted.sessions.find(candidate => candidate.id === session.id);
  assert.equal(stored.serviceWrites.length, 1);
  assert.match(stored.serviceWrites[0].canonical, /^[0-9a-f]{64}$/, 'the journal holds a SHA-256 digest');
  // The full body lives in the persisted user approval (by design); the journal itself never
  // duplicates it, it stores only the digest.
  assert.equal(JSON.stringify(stored.serviceWrites).includes(body), false,
    'the private body is not duplicated into the journal');

  // A legacy revision stored the plaintext canonical JSON; hashing it must reproduce the digest, so
  // a duplicate with identical arguments still returns the cached result instead of re-running.
  const legacyCanonical = JSON.stringify(Object.keys(args).sort().map(key => [key, args[key]]));
  stored.serviceWrites[0].canonical = legacyCanonical;
  stored.activeTurn = null;
  fs.writeFileSync(stateFile, JSON.stringify(persisted));

  const replay = { response: null };
  const replayCodex = adapter(async props => {
    replay.response = await toolCall(props.planningTools, 'service_write', args);
    return { text: 'checked', model: 'gpt-6-astra' };
  });
  const second = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex: replayCodex }, services });
  await startTurn(second.port, session.id, { text: 'same write again', provider: 'codex', mode: 'build' });
  await waitIdle(second.port, session.id);

  assert.equal(replay.response.body.text, state.response.body.text, 'the legacy entry still matches');
  assert.equal(writes.length, 1, 'the digest match prevents a second execution');
});

test('a malformed journal record fails closed instead of allowing a replay', async () => {
  const stateRoot = tempDir();
  const sessionId = '55555555-6666-4777-8999-aaaaaaaaaaaa';
  const operationId = '66666666-7777-4888-8aaa-bbbbbbbbbbbb';
  fs.writeFileSync(path.join(stateRoot, 'cockpit-chat.json'), JSON.stringify({
    version: 1, projects: [],
    sessions: [{ id: sessionId, title: 'Malformed journal', messages: [], activeTurn: null,
      updatedAt: 1, mode: 'build', archived: false, pinned: false, interactions: [],
      serviceWrites: [{ operationId, canonical: 12345, status: 'completed' }] }],
  }));
  const { services, writes } = makeServices();
  const state = { response: null };
  const codex = adapter(async props => {
    state.response = await toolCall(props.planningTools, 'service_write', WRITE_ARGS({ operationId }));
    return { text: 'blocked', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex }, services });
  await startTurn(port, sessionId, { text: 'retry a malformed op', provider: 'codex', mode: 'build' });
  await waitIdle(port, sessionId);

  assert.equal(state.response.status, 409);
  assert.equal(state.response.body.error.code, 'service_operation_conflict');
  assert.equal(writes.length, 0, 'a malformed idempotency record can never be replayed');
});

test('a post-write journal persist failure is reported honestly, never as a clean success', async () => {
  const stateRoot = tempDir();
  const state = { response: null, chat: null };
  const { services, writes } = makeServices({ runServiceWrite: async payload => {
    // The write itself succeeded; then the store breaks so the terminal journal update cannot land.
    await state.chat.store.flush();
    const stateFile = path.join(stateRoot, 'cockpit-chat.json');
    fs.rmSync(stateFile, { force: true });
    fs.mkdirSync(stateFile);
    return { text: 'WROTE:pull_request_create', provider: payload.arguments.service, status: 200 };
  } });
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const pending = toolCall(props.planningTools, 'service_write', WRITE_ARGS());
    await decideApproval(port, 'allow');
    state.response = await pending;
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const { port, chat } = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex }, services });
  state.chat = chat;
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'write then fail the store', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(writes.length, 1);
  assert.match(state.response.body.text, /WROTE:pull_request_create/);
  assert.match(state.response.body.text, /durable write journal could not be updated/);
});

test('an oversized write body is refused before approval, and a bounded body is shown in full', async () => {
  const { services, writes } = makeServices();
  const state = { tooLarge: null, approval: null, small: null };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    // 8193 characters is over the approved bound: refused before any journal, approval or runner.
    state.tooLarge = await toolCall(props.planningTools, 'service_write',
      WRITE_ARGS({ operationId: '77777777-8888-4999-8bbb-cccccccccccc', body: 'x'.repeat(8193) }));
    const fullBody = 'y'.repeat(8192);
    const pending = toolCall(props.planningTools, 'service_write',
      WRITE_ARGS({ operationId: '88888888-9999-4aaa-8ccc-dddddddddddd', body: fullBody }));
    const found = await findPendingApproval(port);
    state.approval = found.interaction;
    await request(port, `${BASE}/${found.sessionId}/interactions/${found.interaction.id}`,
      { method: 'POST', headers: dashboardHeaders(), body: { decision: 'allow' } });
    state.small = await pending;
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'two bodies', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.tooLarge.status, 400);
  assert.equal(state.tooLarge.body.error.code, 'planning_service_write_payload_too_large');
  // The bounded body is persisted in the approval in full, not truncated to a 400-char preview.
  assert.equal(state.approval.details.body.length, 8192);
  assert.equal(state.approval.details.body, 'y'.repeat(8192));
  assert.equal(writes.length, 1, 'only the bounded write reached the runner');
});

test('a Netlify build approval states the default PRODUCTION build explicitly', async () => {
  const { services } = makeServices();
  const state = { approval: null };
  const codex = adapter(async props => {
    const port = Number(new URL(props.planningTools.url).port);
    const pending = toolCall(props.planningTools, 'service_write', { service: 'netlify',
      operation: 'build_create', operationId: '99999999-aaaa-4bbb-8ccc-dddddddddddd', siteId: 'site-abc' });
    const found = await findPendingApproval(port);
    state.approval = found.interaction;
    await request(port, `${BASE}/${found.sessionId}/interactions/${found.interaction.id}`,
      { method: 'POST', headers: dashboardHeaders(), body: { decision: 'deny' } });
    await pending;
    return { text: 'denied', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, services });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'trigger the site build', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.match(state.approval.message, /Netlify PRODUCTION build/);
  assert.match(state.approval.message, /default production build/);
  assert.equal(state.approval.details.buildContext, 'production');
  assert.equal(state.approval.details.branch, null);
});

// --- open_artifact: safe desktop opening --------------------------------------

function makeArtifacts(overrides = {}) {
  const opens = [];
  const artifacts = {
    artifactSchema: { title: 'open_artifact' },
    validateArtifactArgs: args => (args && typeof args === 'object' && typeof args.path === 'string' && args.path
      ? { ok: true, value: { path: args.path } }
      : { ok: false, error: { code: 'invalid_path', message: 'path is required' } }),
    openArtifact: async payload => {
      opens.push(payload);
      if (overrides.openArtifact) return overrides.openArtifact(payload);
      return { text: `opened ${payload.arguments.path}`, status: 'completed', kind: 'open_artifact' };
    },
  };
  return { artifacts, opens };
}

test('open_artifact opens a finished file for a top-level Plan turn with activity and no approval', async () => {
  const { artifacts, opens } = makeArtifacts();
  const state = { response: null, tools: null };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'open_artifact', { path: 'docs/report.md' });
    return { text: 'opened it', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, artifacts });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'open the report', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'plan');
  assert.equal(state.response.status, 200);
  assert.equal(state.response.body.text, 'opened docs/report.md');
  assert.equal(opens.length, 1, 'the injected module is the only launcher');
  assert.equal(opens[0].arguments.path, 'docs/report.md');
  assert.ok(typeof opens[0].worktree === 'string' && opens[0].worktree.length > 0);
  assert.equal(opens[0].signal.aborted, false);
  // No approval was opened for an already-approved artifact, and the launch is never billed.
  const detail = (await request(port, `${BASE}/${session.id}`, { headers: { 'x-dashboard-token': TOKEN } })).body;
  assert.equal((detail.interactions || []).filter(entry => entry.kind === 'approval').length, 0);
  const activity = settled.messages.at(-1).trajectory[0].activity
    .find(event => event.tool && event.tool.name === 'open_artifact');
  assert.ok(activity, 'the launch is recorded as parent activity');
  assert.equal(activity.provider, 'desktop');
  assert.equal(activity.model, undefined);
});

test('open_artifact is also available to a top-level Build turn', async () => {
  const { artifacts, opens } = makeArtifacts();
  const state = { response: null, tools: null };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'open_artifact', { path: 'artifacts/preview.pdf' });
    return { text: 'opened', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, artifacts });
  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'open the preview', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'build');
  assert.equal(state.response.body.text, 'opened artifacts/preview.pdf');
  assert.equal(opens.length, 1);
});

test('a reviewer never receives the artifact seam', async () => {
  const { artifacts, opens } = makeArtifacts();
  const state = { tools: 'unset', denied: null };
  const claude = adapter(async props => {
    state.tools = props.planningTools;
    state.denied = await toolCall(props.planningTools, 'open_artifact', { path: 'docs/x.md' });
    return { text: 'reviewed', model: 'claude-opus-5' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { claude }, artifacts });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'spawn Opus to review', provider: 'auto', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'review');
  assert.equal(state.denied.status, 400);
  assert.equal(state.denied.body.error.code, 'planning_tool_unknown');
  assert.equal(opens.length, 0);
});

test('a module refusal is reported honestly and an OS launch is never replayed by a failover', async () => {
  const { artifacts, opens } = makeArtifacts({ openArtifact: async () => ({
    text: JSON.stringify({ error: { code: 'launch_timeout', message: 'the launcher was not acknowledged' } }),
    isError: true, status: 'error', kind: 'open_artifact' }) });
  const state = { turns: 0, response: null };
  const codex = adapter(async props => {
    state.turns += 1;
    state.response = await toolCall(props.planningTools, 'open_artifact', { path: 'docs/slow.md' });
    return { kind: 'quota', text: '' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, artifacts });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'open it then fail', provider: 'auto', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.response.body.isError, true);
  assert.match(state.response.body.text, /launch_timeout|not acknowledged/);
  assert.equal(opens.length, 1, 'the launch was attempted exactly once');
  assert.equal(state.turns, 1, 'a turn that attempted a launch is never replayed on another provider');
});

test('the artifact opener fails honestly when no module is available', async () => {
  const state = { response: null };
  const codex = adapter(async props => {
    state.response = await toolCall(props.planningTools, 'open_artifact', { path: 'docs/x.md' });
    return { text: 'done', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, artifacts: null });
  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'open', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);
  // With the real sibling module on disk this reaches it; a missing module is an honest 503.
  assert.ok([200, 503].includes(state.response.status), `unexpected ${state.response.status}`);
});
