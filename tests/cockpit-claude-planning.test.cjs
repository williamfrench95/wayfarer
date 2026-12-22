'use strict';

// Focused integration tests for the parent-owned `claude_review` planning tool in cockpit-chat.cjs.
//
// The real route table runs over an ephemeral loopback HTTP server; the interactive adapters and
// the sibling review runner are injected through the documented seams, so nothing here spawns a
// provider CLI, reaches the network or touches a credential store or the real review module.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
const { createPlanMcpServer } = require('../src/workers/cockpit-plan-mcp.cjs');

const TOKEN = 'claude-planning-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';
const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;
const PROMPT_LIMIT = 8000;
const MAX_FILES = 12;

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-claude-plan-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const cleanups = [];
afterEach(async () => {
  for (const entry of cleanups.splice(0).reverse()) {
    try { await entry(); } catch { /* teardown is best-effort */ }
  }
});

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

async function mount(options = {}) {
  const stateRoot = options.stateRoot || tempDir();
  const chat = createCockpitChat({
    stateRoot, worktree: stateRoot, authorize,
    runners: options.runners, interactiveRunners: options.interactiveRunners,
    onUsage: options.onUsage,
    claudeReviewer: options.claudeReviewer, runClaudeReview: options.runClaudeReview,
    timers: options.timers,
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
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await chat.close();
  });
  return { chat, port: server.address().port, stateRoot };
}

const dashboardHeaders = () => ({ 'x-dashboard-token': TOKEN, origin: ORIGIN });

async function waitIdle(port, sessionId) {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const found = await request(port, `${BASE}/${sessionId}`, { headers: { 'x-dashboard-token': TOKEN } });
    if (found.body && found.body.session && found.body.session.activeTurn === null) return found.body.session;
    await sleep(5);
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

function toolCall(tools, tool, args) {
  const url = new URL(tools.url);
  return request(Number(url.port), url.pathname, { method: 'POST',
    headers: { authorization: `Bearer ${tools.token}` }, body: { tool, arguments: args } });
}

/** The first child chat of a session, as the child view route publishes it. */
async function childDetail(port, parentId) {
  const listed = await childrenOf(port, parentId);
  const child = listed[0];
  if (!child) return null;
  const found = await request(port, `${BASE}/${child.id}`, { headers: { 'x-dashboard-token': TOKEN } });
  return found.body.session;
}

/** The child chats a session owns, as the child list route publishes them. */
async function childrenOf(port, parentId) {
  const listed = await request(port, `${BASE}/${parentId}/children`, { headers: { 'x-dashboard-token': TOKEN } });
  return (listed.body && listed.body.children) || [];
}

const fakeCli = () => ({ findCli: kind => (kind === 'codex' || kind === 'claude' ? `${kind}.exe` : null) });

/** A minimal interactive adapter double: only what the chat itself calls. */
function adapter(script) {
  const calls = [];
  const runner = props => { calls.push(props); return Promise.resolve(script(props)); };
  runner.available = () => true;
  runner.calls = calls;
  return runner;
}

/**
 * The generic `files` item shape the review schema defines: a relative path string, or a bounded
 * `{path,startLine,maxLines}` slice. Only a string or that exact object shape is normalized.
 */
function normalizeMockFile(entry) {
  if (typeof entry === 'string' && entry.length > 0) return { path: entry, startLine: null, maxLines: null };
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    if (Object.keys(entry).sort().join(',') !== 'maxLines,path,startLine') return null;
    if (typeof entry.path !== 'string' || entry.path.length === 0) return null;
    if (!Number.isInteger(entry.startLine) || entry.startLine < 1) return null;
    if (!Number.isInteger(entry.maxLines) || entry.maxLines < 1) return null;
    return { path: entry.path, startLine: entry.startLine, maxLines: entry.maxLines };
  }
  return null;
}

/** A sibling-shaped review module double: the closed schema plus the strict validator. */
const MOCK_MODEL_ALIASES = Object.freeze({ opus: 'claude-opus-5', 'opus 5': 'claude-opus-5',
  'opus-5': 'claude-opus-5', sonnet: 'claude-sonnet-4-6', fable: 'claude-fable-5-1' });

function makeReviewer(impl) {
  const calls = [];
  return {
    calls,
    reviewer: {
      reviewSchema: { type: 'object', additionalProperties: false, required: ['prompt'],
        properties: { prompt: { type: 'string', minLength: 1, maxLength: PROMPT_LIMIT },
          files: { type: 'array', maxItems: MAX_FILES, items: { oneOf: [
            { type: 'string' },
            { type: 'object', additionalProperties: false, required: ['path', 'startLine', 'maxLines'],
              properties: { path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 },
                maxLines: { type: 'integer', minimum: 1 } } }] } },
          model: { type: 'string' }, effort: { type: 'string' } } },
      REVIEW_TIMEOUT_MS,
      validateReviewArgs(args) {
        const value = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
        const keys = Object.keys(value);
        const allowed = new Set(['prompt', 'files', 'model', 'effort']);
        if (!keys.every(key => allowed.has(key))) {
          return { ok: false, error: { code: 'invalid_arguments', message: 'unknown review argument' } };
        }
        if (typeof value.prompt !== 'string' || value.prompt.trim().length === 0
          || value.prompt.length > PROMPT_LIMIT) {
          return { ok: false, error: { code: 'invalid_prompt', message: 'prompt must be 1..8000 characters' } };
        }
        const files = value.files === undefined ? [] : value.files;
        if (!Array.isArray(files) || files.length > MAX_FILES) {
          return { ok: false, error: { code: 'invalid_files', message: 'files must be at most 12 relative paths' } };
        }
        const normalizedFiles = [];
        for (const entry of files) {
          const normalized = normalizeMockFile(entry);
          if (!normalized) {
            return { ok: false, error: { code: 'invalid_files',
              message: 'files entries must be strings or {path,startLine,maxLines}' } };
          }
          normalizedFiles.push(normalized);
        }
        // The real validator resolves the documented aliases and an explicit claude-* id, and only
        // the unversioned Opus alias may fall back; mirror that so a Fable/Sonnet request is real.
        const requested = typeof value.model === 'string' && value.model.trim() ? value.model.trim() : null;
        const alias = requested ? MOCK_MODEL_ALIASES[requested.toLowerCase()] : undefined;
        let model = 'claude-opus-5';
        let fallbackAllowed = true;
        if (requested && !alias) {
          if (!/^claude-/.test(requested)) {
            return { ok: false, error: { code: 'invalid_model',
              message: 'model must be Opus, Opus 5, Sonnet, Fable or a claude-* id' } };
          }
          model = requested;
          fallbackAllowed = false;
        } else if (alias) {
          model = alias;
          fallbackAllowed = false;
        }
        const effort = typeof value.effort === 'string' && value.effort ? value.effort : undefined;
        return { ok: true, value: { prompt: value.prompt, files: normalizedFiles, model,
          // The same internal, normalized keys the real sibling validator returns.
          requestedModel: requested && !alias ? requested : null,
          fallbackAllowed, effort: effort ?? null } };
      },
      runClaudeReview: props => { calls.push(props); return Promise.resolve(impl(props)); },
    },
  };
}

const reviewResult = (text, extra = {}) => ({ status: 'completed', kind: null, text,
  provider: 'claude', model: 'claude-opus-5', usage: { input: 12, output: 5, cached: 3 }, ...extra });

// --- Exposure and the real runner -------------------------------------------------------------

test('a top-level Plan turn exposes claude_review and runs the injected Claude reviewer', async () => {
  const state = { tools: null, answer: null, usage: [], prompt: '' };
  const { reviewer, calls } = makeReviewer(async props => {
    props.onEvent({ phase: 'tool', name: 'read_file', status: 'end', summary: 'read ok',
      model: 'claude-opus-5', provider: 'claude' });
    return reviewResult('OPUS-REVIEW');
  });
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.prompt = props.prompt;
    state.answer = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'audit the supplied diff', files: ['cockpit-chat.cjs'] });
    return { text: 'PARENT-WITH-REVIEW', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    claudeReviewer: reviewer, onUsage: event => state.usage.push(event) });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'review this change', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, session.id);

  // The delegation boilerplate names the Opus review helper for the eligible top-level parent.
  assert.match(state.prompt, /^You own this turn\./);
  assert.match(state.prompt, /claude_review/);
  assert.equal(state.answer.status, 200);
  assert.equal(state.answer.body.text, 'OPUS-REVIEW');
  assert.equal(state.answer.body.isError, undefined);

  // The runner received the validated value, the trusted worktree, its own signal and the 30-minute
  // budget — never a shim-chosen endpoint, model or path.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].arguments,
    { prompt: 'audit the supplied diff',
      files: [{ path: 'cockpit-chat.cjs', startLine: null, maxLines: null }],
      model: 'claude-opus-5', requestedModel: null, fallbackAllowed: true, effort: null });
  assert.equal(typeof calls[0].worktree, 'string');
  assert.equal(calls[0].timeoutMs, REVIEW_TIMEOUT_MS);
  assert.equal(typeof calls[0].onEvent, 'function');
  assert.ok(calls[0].signal && typeof calls[0].signal.aborted === 'boolean');

  // One persisted child chat owns the audit, and it carries the real Claude model.
  const child = await childDetail(port, session.id);
  assert.ok(child, 'the audit is persisted as a live child chat');
  assert.equal(child.relation, 'subagent');
  assert.equal(child.activeTurn, null);
  assert.equal(child.messages[1].content, 'OPUS-REVIEW');
  assert.equal(child.messages[1].provider, 'claude');
  assert.equal(child.messages[1].model, 'claude-opus-5');
  assert.equal(child.messages[1].trajectory[0].status, 'completed');
  assert.ok(child.messages[1].trajectory[0].activity.length >= 1);

  const parentActivity = settled.messages.at(-1).trajectory[0].activity
    .filter(event => event.phase === 'delegated' && event.tool && event.tool.name === 'claude_review');
  assert.ok(parentActivity.length >= 1, 'the parent mirrors the review delegation');
  assert.equal(parentActivity.at(-1).provider, 'claude');
  assert.equal(parentActivity.at(-1).model, 'claude-opus-5');
  assert.equal(parentActivity.at(-1).childSessionId, child.id);

  // The billed audit is accounted for exactly once, with the real Claude model.
  assert.equal(state.usage.length, 1);
  assert.equal(state.usage[0].value.model, 'claude-opus-5');
  assert.deepEqual(state.usage[0].value.usage,
    { input_tokens: 12, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } });
});

test('a top-level Build turn may also run claude_review while service_write stays withheld', async () => {
  const state = { answer: null, tools: null, write: null, usage: [] };
  const { reviewer } = makeReviewer(async () => reviewResult('BUILD-REVIEW'));
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'audit the build plan' });
    // The Build helper is a mutation tool, not a read: with the service module absent it fails honestly.
    state.write = await toolCall(props.planningTools, 'service_write',
      { service: 'github', operation: 'pull_request_merge', operationId: '11111111-2222-4333-8444-555555555555' });
    return { text: 'BUILD-PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    claudeReviewer: reviewer, onUsage: event => state.usage.push(event) });

  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'prepare the build', provider: 'codex', mode: 'build' });
  await waitIdle(port, session.id);

  assert.equal(state.tools.mode, 'build');
  assert.equal(state.answer.status, 200);
  assert.equal(state.answer.body.text, 'BUILD-REVIEW');
  assert.equal(state.answer.body.isError, undefined);
  // service_write is advertised in Build: the probe reaches its validator instead of being refused
  // as an unknown tool, and the rejection is an argument fault, not an unknown-tool fault.
  assert.equal(state.write.status, 400);
  assert.notEqual(state.write.body.error.code, 'planning_tool_unknown');
  assert.match(state.write.body.error.code, /^planning_/);
  assert.equal(state.usage.length, 1);
});

// --- Rejections -------------------------------------------------------------------------------

test('invalid review arguments are refused before any budget is spent or the runner starts', async () => {
  const state = { responses: {}, tools: null };
  const { reviewer, calls } = makeReviewer(async () => reviewResult('NEVER-RUN'));
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.responses.empty = await toolCall(props.planningTools, 'claude_review', { prompt: '   ' });
    state.responses.long = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'x'.repeat(PROMPT_LIMIT + 1) });
    state.responses.extra = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'ok', cwd: '/etc' });
    state.responses.files = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'ok', files: Array.from({ length: MAX_FILES + 1 }, (_, index) => `f${index}.js`) });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'probe', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  for (const key of ['empty', 'long', 'extra', 'files']) {
    assert.equal(state.responses[key].status, 400, `${key} is refused`);
    assert.match(state.responses[key].body.error.code, /^planning_invalid/);
  }
  // None of the refused probes reached the runner or created a child chat.
  assert.equal(calls.length, 0);
  assert.equal((await request(port, `${BASE}/${session.id}/children`,
    { headers: { 'x-dashboard-token': TOKEN } })).body.children.length, 0);
});

test('a delegated child chat owns no planning tools, so it can never run a nested review', async () => {
  const seen = { parent: null, child: null };
  const { reviewer, calls } = makeReviewer(async () => reviewResult('REVIEW'));
  const codex = adapter(async props => {
    if (props.prompt.includes('Summarise the parent')) seen.child = props.planningTools;
    else seen.parent = props.planningTools;
    return { text: 'ANSWER', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, claudeReviewer: reviewer });

  const parent = await newSession(port, { mode: 'plan' });
  await startTurn(port, parent.id, { text: 'Parent question', provider: 'codex', mode: 'plan' });
  await waitIdle(port, parent.id);
  const accepted = await request(port, `${BASE}/${parent.id}/children`, { method: 'POST',
    headers: dashboardHeaders(), body: { text: 'Summarise the parent', provider: 'codex' } });
  assert.equal(accepted.status, 202, accepted.raw);
  const child = accepted.body.session;
  assert.equal(child.relation, 'subagent');
  await waitIdle(port, child.id);

  // The parent owns the capability; the child is handed nothing callable at all.
  assert.ok(seen.parent && typeof seen.parent.token === 'string', 'the parent owns a live capability');
  assert.equal(seen.child, undefined, 'the delegated child is never handed a planning capability');
  assert.equal(calls.length, 0);
});

test('a non-Claude reviewer role stays a strict leaf with no planning tools', async () => {
  const seen = { tools: ':unset', prompt: '' };
  const { reviewer } = makeReviewer(async () => reviewResult('NEVER'));
  // `run in Sol` routes to Codex, which has no review scope: the reviewer stays strict.
  const codex = adapter(async props => {
    seen.tools = props.planningTools;
    seen.prompt = props.prompt;
    return { text: 'AUDIT', model: 'gpt-6-sol' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'run in Sol verify the last change', provider: 'auto' });
  await waitIdle(port, session.id);

  // The routed review is a leaf: the reviewer audits only its own material and is given no tool.
  assert.equal(seen.tools, undefined);
  assert.match(seen.prompt, /^Do not spawn, delegate to, or invoke any other agent/);
  assert.match(seen.prompt, /Role: read-only verification\./);
  assert.equal(seen.prompt.includes('claude_review'), false);
  assert.equal(seen.prompt.includes('flash_inspect'), false);
});

test('the leading spawn Opus path grants only the review-scope helpers', async () => {
  const seen = { tools: ':unset', prompt: '', flash: null, agy: null, forged: {}, usage: [] };
  const { reviewer } = makeReviewer(async () => reviewResult('NEVER'));
  const claude = adapter(async props => {
    seen.tools = props.planningTools;
    seen.prompt = props.prompt;
    // The reviewer's own review-scope capability admits exactly the two helpers.
    seen.flash = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'check the router' });
    seen.agy = await toolCall(props.planningTools, 'agy_research', { prompt: 'check the docs' });
    seen.forged.write = await toolCall(props.planningTools, 'service_write', { service: 'github',
      operation: 'pull_request_merge', operationId: '11111111-2222-4333-8444-555555555555' });
    seen.forged.read = await toolCall(props.planningTools, 'service_read',
      { service: 'github', operation: 'repo' });
    seen.forged.artifact = await toolCall(props.planningTools, 'open_artifact', { path: 'docs/x.md' });
    seen.forged.nested = await toolCall(props.planningTools, 'claude_review', { prompt: 'nested' });
    return { text: 'OPUS-AUDIT', model: 'claude-opus-5' };
  });
  const { port } = await mount({ runners: helperRunners(), interactiveRunners: { claude },
    claudeReviewer: reviewer, onUsage: event => seen.usage.push(event) });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'spawn Opus verify the last change', provider: 'auto' });
  const settled = await waitIdle(port, session.id);

  // The routed turn is still Opus 5, but it now owns the review scope.
  assert.equal(settled.messages.at(-1).provider, 'claude');
  assert.equal(settled.messages.at(-1).model, 'claude-opus-5');
  assert.equal(seen.tools.mode, 'review');
  // The prompt names the two provided helpers and never carries the old blanket tool ban.
  assert.match(seen.prompt, /Role: read-only verification\./);
  assert.match(seen.prompt, /flash_inspect/);
  assert.match(seen.prompt, /agy_research/);
  assert.match(seen.prompt, /independent verdict/);
  assert.equal(seen.prompt.includes('do not use tools'), false);
  assert.equal(seen.prompt.includes('do not spawn or delegate to other agents'), false);
  assert.equal(seen.prompt.includes('claude_review'), false);
  // Both helpers are reachable through the real backend; every other tool is refused.
  assert.equal(seen.flash.body.text, 'FLASH:check the router');
  assert.match(seen.agy.body.text, /User query: check the docs/);
  for (const key of ['write', 'read', 'artifact', 'nested']) {
    assert.equal(seen.forged[key].status, 400, `${key} is refused`);
    assert.equal(seen.forged[key].body.error.code, 'planning_tool_unknown');
  }
  // Each helper is billed on its own child chat, exactly once.
  assert.equal(seen.usage.length, 2);
});

test('a Build-mode spawn Opus review turn gets the review scope, not the Build toolset', async () => {
  const seen = { tools: ':unset', prompt: '', write: null };
  const { reviewer } = makeReviewer(async () => reviewResult('NEVER'));
  const claude = adapter(async props => {
    seen.tools = props.planningTools;
    seen.prompt = props.prompt;
    seen.write = await toolCall(props.planningTools, 'service_write', { service: 'github',
      operation: 'pull_request_merge', operationId: '11111111-2222-4333-8444-555555555555' });
    return { text: 'OPUS-BUILD-AUDIT', model: 'claude-opus-5' };
  });
  const { port } = await mount({ runners: helperRunners(), interactiveRunners: { claude },
    claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'build' });
  await startTurn(port, session.id, { text: 'spawn Opus verify the build plan', provider: 'auto', mode: 'build' });
  const settled = await waitIdle(port, session.id);

  // Even in a Build session the routed review is read-only: the review scope, never service_write.
  assert.equal(settled.messages.at(-1).provider, 'claude');
  assert.equal(settled.messages.at(-1).model, 'claude-opus-5');
  assert.equal(seen.tools.mode, 'review');
  assert.match(seen.prompt, /^Role: read-only verification\./);
  assert.equal(seen.prompt.includes('service_write'), false);
  assert.equal(seen.write.status, 400);
  assert.equal(seen.write.body.error.code, 'planning_tool_unknown');
});

// --- Failure, timeout and abort honesty -------------------------------------------------------

test('a failed review keeps a useful bounded result and is accounted exactly once', async () => {
  const state = { answer: null, usage: [] };
  const { reviewer } = makeReviewer(async () => ({
    status: 'error', kind: 'provider_error', text: 'The CLI exited before the audit finished.',
    provider: 'claude', model: 'claude-opus-5', usage: { input: 7, output: 1, cached: 0 } }));
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'audit it' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    claudeReviewer: reviewer, onUsage: event => state.usage.push(event) });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'audit', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.answer.status, 200);
  assert.equal(state.answer.body.isError, true);
  assert.match(state.answer.body.text, /exited before the audit finished/);
  const child = await childDetail(port, session.id);
  assert.equal(child.messages[1].content, 'The CLI exited before the audit finished.');
  assert.equal(child.messages[1].trajectory[0].status, 'error');
  assert.equal(state.usage.length, 1, 'a failed billed review is accounted exactly once');
  assert.equal(state.usage[0].value.usage.input_tokens, 7);
});

test('a hanging review is cut off by the 30-minute parent budget, not the 180 s worker ceiling', async () => {
  const recorded = [];
  const timers = {
    setTimeout: (callback, ms) => { recorded.push({ callback, ms }); return recorded.length; },
    clearTimeout: () => {},
  };
  const state = { tools: null, answer: null, runner: null };
  const { reviewer } = makeReviewer(props => {
    state.runner = props;
    return new Promise(() => { /* the runner never settles; the parent budget must cut it off */ });
  });
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'never ends' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    claudeReviewer: reviewer, timers });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'hang', provider: 'codex', mode: 'plan' });
  for (let attempt = 0; attempt < 400 && !state.runner; attempt += 1) await sleep(5);
  assert.ok(state.runner, 'the review runner started');

  // The runner is handed the 30-minute review ceiling, and the parent tool call is bounded by the
  // parent turn's own 30-minute deadline rather than the 180 s Flash/AGY worker ceiling. Two timers
  // are live (the whole adapter turn and the planning call); the last one registered is the call's
  // own budget, and neither is the short worker ceiling.
  assert.equal(state.runner.timeoutMs, REVIEW_TIMEOUT_MS);
  assert.ok(recorded.length >= 1);
  assert.equal(recorded.every(entry => entry.ms === REVIEW_TIMEOUT_MS), true);
  assert.equal(recorded.every(entry => entry.ms > 180 * 1000), true);
  assert.equal(state.runner.signal.aborted, false);

  recorded[recorded.length - 1].callback();
  for (let attempt = 0; attempt < 400 && !state.answer; attempt += 1) await sleep(5);
  assert.ok(state.answer, 'the endpoint answered once the budget expired');
  assert.equal(state.answer.status, 200);
  assert.equal(state.answer.body.isError, true);
  assert.match(state.answer.body.text, /did not complete/);
  assert.equal(state.runner.signal.aborted, true);
});

test('a Stop during a review is recorded as cancelled and the capability is revoked', async () => {
  const state = { tools: null, answer: null, runner: null };
  const { reviewer } = makeReviewer(async props => {
    state.runner = props;
    return new Promise(resolve => {
      props.signal.addEventListener('abort', () => resolve({ status: 'cancelled', kind: 'cancelled',
        text: '', provider: 'claude', model: 'claude-opus-5', usage: { input: 4, output: 0, cached: 0 } }));
    });
  });
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'stop me' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'stop', provider: 'codex', mode: 'plan' });
  for (let attempt = 0; attempt < 400 && !state.runner; attempt += 1) await sleep(5);
  await request(port, `${BASE}/${session.id}/cancel`, { method: 'POST', headers: dashboardHeaders(), body: {} });

  for (let attempt = 0; attempt < 400 && !state.answer; attempt += 1) await sleep(5);
  assert.equal(state.answer.body.isError, true);
  assert.match(state.answer.body.text, /did not complete|aborted/);
  const child = await childDetail(port, session.id);
  assert.equal(child.activeTurn, null);
  assert.equal(child.messages[1].trajectory[0].status, 'cancelled');
  // The capability is revoked once the turn settles, so a late replay can never re-run the audit.
  const revoked = await toolCall(state.tools, 'claude_review', { prompt: 'again' });
  assert.equal(revoked.status, 403);
});

// --- The reviewer's own helper scope ----------------------------------------------------------

test('a review result without an explicit completed status is never a success', async () => {
  const state = { answer: null };
  for (const result of [
    // A missing status, an empty status and a foreign status are all "not completed".
    { text: 'A verdict with no status field.' },
    { status: '', text: 'A verdict with an empty status.' },
    { status: 'ok', text: 'A verdict with a non-Claude status word.' },
    { status: 'completed', isError: true, text: 'A verdict explicitly flagged as an error.' },
    { status: 'completed', text: '   ' },
  ]) {
    const { reviewer } = makeReviewer(async () => ({ provider: 'claude', model: 'claude-opus-5',
      usage: { input: 1, output: 0, cached: 0 }, ...result }));
    const codex = adapter(async props => {
      state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'audit it' });
      return { text: 'PARENT', model: 'gpt-6-astra' };
    });
    const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
      claudeReviewer: reviewer });
    const session = await newSession(port, { mode: 'plan' });
    await startTurn(port, session.id, { text: 'status', provider: 'codex', mode: 'plan' });
    await waitIdle(port, session.id);

    assert.equal(state.answer.body.isError, true, JSON.stringify(result));
    // The runner's own bounded text is preserved on the failure, but it is never a success.
    assert.equal(typeof state.answer.body.text, 'string');
    const child = await childDetail(port, session.id);
    assert.equal(child.messages[1].trajectory[0].status === 'completed', false,
      'a missing/empty/error status is never stored as completed');
  }
});

test('the initial review row names the requested model before the review completes', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const state = {};
  const { reviewer } = makeReviewer(async props => {
    state.runnerModel = props.arguments.model;
    await gate;
    return { status: 'completed', kind: 'completed', text: 'FABLE-VERDICT', provider: 'claude',
      model: 'claude-fable-5-1', modelReported: true, usage: { input: 2, output: 1, cached: 0 } };
  });
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'audit the diff', model: 'Fable' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'fable review', provider: 'codex', mode: 'plan' });

  // The Fable model is what the parent actually runs, so the live child row and the parent's start
  // activity name Fable while the review is still in flight — never a hardcoded Opus 5.
  let running = null;
  for (let attempt = 0; attempt < 400 && !running; attempt += 1) {
    const child = await childDetail(port, session.id);
    if (child && child.activeTurn) running = child; else await sleep(5);
  }
  for (let attempt = 0; attempt < 400 && !state.runnerModel; attempt += 1) await sleep(5);
  assert.equal(state.runnerModel, 'claude-fable-5-1');
  assert.ok(running, 'the review child is observable while it runs');
  assert.equal(running.activeTurn.trajectory[0].model, 'claude-fable-5-1');
  const live = await request(port, `${BASE}/${session.id}`, { headers: { 'x-dashboard-token': TOKEN } });
  const startRow = live.body.session.activeTurn.trajectory[0].activity
    .find(event => event.phase === 'delegated' && event.tool && event.tool.name === 'claude_review');
  assert.ok(startRow);
  assert.equal(startRow.model, 'claude-fable-5-1');
  assert.equal(startRow.provider, 'claude');

  release();
  await waitIdle(port, session.id);
  const settledChild = await childDetail(port, session.id);
  assert.equal(settledChild.messages[1].model, 'claude-fable-5-1');
  assert.equal(settledChild.messages[1].content, 'FABLE-VERDICT');
});

test('a review that reports no model keeps the requested model, never a fake Opus claim', async () => {
  const state = { answer: null };
  const { reviewer } = makeReviewer(async () => ({ status: 'completed', kind: 'completed',
    text: 'SONNET-VERDICT', provider: 'claude', usage: { input: 1, output: 1, cached: 0 } }));
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'audit', model: 'Sonnet' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex }, claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'sonnet', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  const child = await childDetail(port, session.id);
  assert.equal(child.messages[1].model, 'claude-sonnet-4-6');
  assert.equal(child.messages[1].model === 'claude-opus-5', false);
});

test('per-model review usage is reported once per model, never doubled with the aggregate', async () => {
  const state = { usage: [] };
  const { reviewer } = makeReviewer(async () => ({
    status: 'completed', kind: 'completed', text: 'MIXED-VERDICT', provider: 'claude',
    model: 'claude-opus-5', modelReported: true,
    // The aggregate must NOT also be reported: every model is accounted from its own record.
    usage: { input: 10, output: 20, cached: 3, cacheCreation: 2 },
    usageByModel: [
      { model: 'claude-opus-5', usage: { input: 10, output: 20, cached: 3, cacheCreation: 2 } },
      { model: 'claude-haiku-4-5', usage: { input: 4, output: 1, cached: 0, cacheCreation: 0 } },
      // A model-unavailable fallback returned to the same model: its counts are summed, not repeated.
      { model: 'claude-opus-5', usage: { input: 5, output: 2, cached: 1, cacheCreation: 0 } },
    ] }));
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'audit the diff' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    claudeReviewer: reviewer, onUsage: event => state.usage.push(event) });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'mixed usage', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.usage.length, 2);
  const opus = state.usage.find(entry => entry.value.model === 'claude-opus-5');
  const haiku = state.usage.find(entry => entry.value.model === 'claude-haiku-4-5');
  assert.ok(opus && haiku);
  // Anthropic reports the uncached prompt only; the common contract's input_tokens is the whole
  // prompt, so 15 uncached + 4 cached + 2 created = 21, with both cache counters retained.
  assert.deepEqual(opus.value.usage, { input_tokens: 21, output_tokens: 22,
    input_tokens_details: { cached_tokens: 4, cache_creation_tokens: 2 } });
  assert.deepEqual(haiku.value.usage, { input_tokens: 4, output_tokens: 1,
    input_tokens_details: { cached_tokens: 0, cache_creation_tokens: 0 } });
  // The aggregate (10 in / 20 out) is never also reported as its own record.
  assert.equal(state.usage.some(entry => entry.value.usage.input_tokens === 10
    && entry.value.usage.output_tokens === 20
    && entry.value.usage.input_tokens_details.cache_creation_tokens === undefined), false);
});

test('a review usage count survives a child-result persist failure, reported exactly once', async () => {
  const stateRoot = tempDir();
  const state = { chat: null, answer: null, usage: [] };
  const { reviewer } = makeReviewer(async () => {
    // The billed review succeeded; then the store breaks so the child result cannot be persisted.
    await state.chat.store.flush();
    const stateFile = path.join(stateRoot, 'cockpit-chat.json');
    fs.rmSync(stateFile, { force: true });
    fs.mkdirSync(stateFile);
    return { status: 'completed', kind: 'completed', text: 'BILLED-BUT-UNSTORED', provider: 'claude',
      model: 'claude-opus-5', usage: { input: 9, output: 2, cached: 1 } };
  });
  const codex = adapter(async props => {
    state.answer = await toolCall(props.planningTools, 'claude_review', { prompt: 'audit it' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port, chat } = await mount({ stateRoot, runners: fakeCli(), interactiveRunners: { codex },
    claudeReviewer: reviewer, onUsage: event => state.usage.push(event) });
  state.chat = chat;

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'persist failure', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  // The store refused the child result, so the caller is told honestly ...
  assert.equal(state.answer.body.isError, true);
  assert.match(state.answer.body.text, /could not be recorded/);
  // ... and the billed count is still reported exactly once, before the failed persist.
  assert.equal(state.usage.length, 1);
  assert.equal(state.usage[0].value.model, 'claude-opus-5');
  assert.deepEqual(state.usage[0].value.usage, { input_tokens: 9, output_tokens: 2,
    input_tokens_details: { cached_tokens: 1 } });
});

/** A parent Plan turn that hands one claude_review call to the injected reviewer. */
const reviewParent = state => adapter(async props => {
  state.parentTools = props.planningTools;
  state.answer = await toolCall(props.planningTools, 'claude_review',
    { prompt: 'audit the supplied diff', files: ['cockpit-chat.cjs'] });
  return { text: 'PARENT', model: 'gpt-6-astra' };
});

/** The two injected helper engines the reviewer may reach, with their real provider labels. */
function helperRunners() {
  return {
    ...fakeCli(),
    flashInspect: async ({ prompt, onEvent }) => {
      onEvent({ phase: 'tool', name: 'search_code', status: 'end', summary: 'searched',
        model: 'deepseek-flash', provider: 'deepseek' });
      return { text: `FLASH:${prompt}`, status: 'completed', provider: 'deepseek',
        model: 'deepseek-flash', usage: { input: 5, output: 1, cached: 0 } };
    },
    agy: async ({ prompt }) => ({ text: `AGY:${prompt}`, status: 'completed', provider: 'agy',
      model: 'gemini-4-neon-medium', usage: { input: 3, output: 1, cached: 0 } }),
  };
}

test('a running reviewer owns exactly the two read-only helpers and nothing else', async () => {
  const state = { helper: null, flash: null, agy: null, forged: {}, usage: [] };
  const { reviewer } = makeReviewer(async props => {
    state.helper = props.planningTools;
    state.flash = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'check the router' });
    state.agy = await toolCall(props.planningTools, 'agy_research', { prompt: 'check the docs' });
    // The production reviewer reaches its helpers through the owned shim in review mode: it must
    // advertise exactly the two helpers and refuse a nested review at the shim as well.
    const shim = createPlanMcpServer({ env: { WAYFARER_PLAN_URL: props.planningTools.url,
      WAYFARER_PLAN_TOKEN: props.planningTools.token, WAYFARER_PLAN_MODE: props.planningTools.mode },
      timeoutMs: 5000 });
    const listed = await shim.handleMessage({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    state.advertised = listed.result.tools.map(tool => tool.name);
    state.flashShim = await shim.handleMessage({ jsonrpc: '2.0', id: 'flash', method: 'tools/call',
      params: { name: 'flash_inspect', arguments: { prompt: 'shim check' } } });
    state.nestedShim = await shim.handleMessage({ jsonrpc: '2.0', id: 'nested', method: 'tools/call',
      params: { name: 'claude_review', arguments: { prompt: 'nested review' } } });
    shim.close();
    state.forged.read = await toolCall(props.planningTools, 'service_read',
      { service: 'github', operation: 'repo' });
    state.forged.write = await toolCall(props.planningTools, 'service_write',
      { service: 'github', operation: 'pull_request_merge',
        operationId: '11111111-2222-4333-8444-555555555555' });
    state.forged.artifact = await toolCall(props.planningTools, 'open_artifact', { path: 'docs/x.md' });
    state.forged.nested = await toolCall(props.planningTools, 'claude_review', { prompt: 'nested review' });
    state.forged.worker = await toolCall(props.planningTools, 'worker_dispatch', { task: 'inspect', kind: 'inspect' });
    state.forged.workspace = await toolCall(props.planningTools, 'workspace_inspect', { path: '.', depth: 0 });
    return reviewResult('OPUS-VERDICT');
  });
  const codex = reviewParent(state);
  const { port } = await mount({ runners: helperRunners(), interactiveRunners: { codex },
    claudeReviewer: reviewer, onUsage: event => state.usage.push(event) });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'review the change', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, session.id);

  // The reviewer is handed one review-scope capability on the parent's own route.
  assert.equal(state.helper.mode, 'review');
  assert.equal(state.helper.url, state.parentTools.url);
  assert.notEqual(state.helper.token, state.parentTools.token);
  assert.equal(state.answer.body.text, 'OPUS-VERDICT');

  // Both helpers are reachable and answer with their own real provider and text.
  assert.equal(state.flash.status, 200);
  assert.equal(state.flash.body.isError, undefined);
  assert.equal(state.flash.body.text, 'FLASH:check the router');
  assert.equal(state.agy.status, 200);
  // AGY keeps its public-research preamble; the reviewer's query travels inside it.
  assert.match(state.agy.body.text, /^AGY:Public research only\./);
  assert.match(state.agy.body.text, /User query: check the docs/);

  // The real shim in review mode advertises exactly the two helpers, reaches the backend with the
  // Flash helper, and refuses a nested review before any request leaves the shim.
  assert.deepEqual(state.advertised, ['flash_inspect', 'agy_research']);
  assert.equal(state.flashShim.result.isError, undefined);
  assert.equal(state.flashShim.result.content[0].text, 'FLASH:shim check');
  assert.equal(state.nestedShim.error && state.nestedShim.error.code, -32602);
  assert.match(state.nestedShim.error.message, /unknown tool/i);

  // Every other tool — a service read/write, the artifact opener and a nested reviewer — is unknown
  // in review scope, so a forged capability can never reach a write or recurse into a reviewer.
  for (const key of ['read', 'write', 'artifact', 'nested', 'worker', 'workspace']) {
    assert.equal(state.forged[key].status, 400, `${key} is refused`);
    assert.equal(state.forged[key].body.error.code, 'planning_tool_unknown');
  }

  // The reviewer is one child of the root; the two helpers are grandchildren of the reviewer.
  const reviewChild = await childDetail(port, session.id);
  const rootChildren = await childrenOf(port, session.id);
  assert.equal(rootChildren.length, 1);
  assert.equal(rootChildren[0].id, reviewChild.id);
  const helperChildren = await childrenOf(port, reviewChild.id);
  // Two direct helper calls plus the one the reviewer made through the real shim.
  assert.equal(helperChildren.length, 3);
  for (const helper of helperChildren) {
    assert.equal(helper.parentSessionId, reviewChild.id);
    assert.equal(helper.relation, 'subagent');
  }
  const helperDetails = [];
  for (const helper of helperChildren) {
    const found = await request(port, `${BASE}/${helper.id}`, { headers: { 'x-dashboard-token': TOKEN } });
    helperDetails.push(found.body.session);
  }
  const flashChild = helperDetails.find(child => child.messages[1].provider === 'deepseek');
  const agyChild = helperDetails.find(child => child.messages[1].provider === 'agy');
  assert.ok(flashChild, 'the Flash helper chat is persisted with its own provider');
  assert.ok(agyChild, 'the AGY helper chat is persisted with its own provider');
  assert.match(flashChild.messages[1].content, /^FLASH:/);
  assert.equal(flashChild.messages[1].model, 'deepseek-flash');
  assert.match(agyChild.messages[1].content, /User query: check the docs/);
  assert.equal(agyChild.messages[1].model, 'gemini-4-neon-medium');

  // The root's own activity links the review child (never the grandchild helper chat) and the
  // helper tools are visible on the reviewer child's own activity.
  const rootDelegated = settled.messages.at(-1).trajectory[0].activity
    .filter(event => event.phase === 'delegated' && event.childSessionId === reviewChild.id);
  const rootTools = rootDelegated.map(event => event.tool && event.tool.name);
  assert.equal(rootTools.includes('claude_review'), true);
  assert.equal(rootTools.includes('flash_inspect'), true);
  assert.equal(rootTools.includes('agy_research'), true);
  assert.equal(rootDelegated.every(event => event.childSessionId === reviewChild.id), true);
  const reviewActivity = reviewChild.messages[1].trajectory[0].activity
    .filter(event => event.phase === 'delegated' && event.childSessionId && event.childSessionId !== reviewChild.id);
  assert.equal(reviewActivity.length >= 2, true, 'the reviewer child shows its own helper links');

  // Each billed call — the reviewer and both helpers — is accounted exactly once with its model.
  assert.equal(state.usage.length, 4);
  const usageIds = new Set(state.usage.map(entry => entry.id));
  assert.equal(usageIds.size, 4);
  const reviewUsage = state.usage.find(entry => entry.value.model === 'claude-opus-5');
  assert.ok(reviewUsage, 'the reviewer usage names the real Claude model');
  assert.equal(state.usage.some(entry => entry.value.model === 'deepseek-flash'), true);
  assert.equal(state.usage.some(entry => entry.value.model === 'gemini-4-neon-medium'), true);
});

test('reviewer helper calls share the root budget of four without deadlocking', async () => {
  const state = {};
  const { reviewer } = makeReviewer(async props => {
    // The reviewer already holds one active slot; each helper call must still be admitted.
    state.helpers = [];
    for (let index = 0; index < 3; index += 1) {
      state.helpers.push(await toolCall(props.planningTools, 'flash_inspect', { prompt: `check ${index}` }));
    }
    // The root budget is four delegations (the review itself plus three helpers), so a fourth
    // helper is refused rather than opening a fresh budget of its own.
    state.overflow = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'one too many' });
    return reviewResult('BUDGETED');
  });
  const { port } = await mount({ runners: helperRunners(), interactiveRunners: { codex: reviewParent(state) },
    claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'budget', provider: 'codex', mode: 'plan' });
  const settled = await waitIdle(port, session.id);

  for (const helper of state.helpers) {
    assert.equal(helper.status, 200, 'a helper call is admitted while the review holds a slot');
    assert.equal(helper.body.isError, undefined);
  }
  assert.equal(state.overflow.status, 429);
  assert.equal(state.overflow.body.error.code, 'planning_budget');
  assert.equal(settled.messages.at(-1).content, 'PARENT');
});

test('the reviewer helper capability is revoked the moment the review settles', async () => {
  const state = {};
  const { reviewer } = makeReviewer(async props => {
    state.helpers = props.planningTools;
    state.flash = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'check' });
    return reviewResult('DONE');
  });
  const { port } = await mount({ runners: helperRunners(), interactiveRunners: { codex: reviewParent(state) },
    claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'revoke', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);
  assert.equal(state.flash.status, 200);

  const late = await toolCall(state.helpers, 'flash_inspect', { prompt: 'late' });
  assert.equal(late.status, 403);
  assert.equal(late.body.error.code, 'planning_forbidden');
});

test('a parent abort kills the reviewer helper capability and its in-flight helper call', async () => {
  const state = {};
  const { reviewer } = makeReviewer(async props => {
    state.helpers = props.planningTools;
    // The helper call is in flight when the parent turn is cancelled: the review-scope capability
    // must be aborted with the parent and the call must settle, never hang the review.
    state.inFlight = await toolCall(props.planningTools, 'flash_inspect', { prompt: 'never ends' });
    return reviewResult('AFTER-ABORT');
  });
  const hangingFlash = async ({ signal }) => new Promise(resolve => {
    state.flashStarted = true;
    const settle = () => resolve({ text: '', status: 'error', kind: 'aborted' });
    if (signal && signal.aborted) settle();
    else if (signal) signal.addEventListener('abort', settle, { once: true });
  });
  const { port } = await mount({
    runners: { ...helperRunners(), flashInspect: hangingFlash },
    interactiveRunners: { codex: reviewParent(state) }, claudeReviewer: reviewer });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'abort me', provider: 'codex', mode: 'plan' });
  for (let attempt = 0; attempt < 400 && !state.flashStarted; attempt += 1) await sleep(5);
  await request(port, `${BASE}/${session.id}/cancel`, { method: 'POST', headers: dashboardHeaders(), body: {} });
  for (let attempt = 0; attempt < 400 && !state.inFlight; attempt += 1) await sleep(5);
  await waitIdle(port, session.id);

  assert.ok(state.inFlight, 'the in-flight helper call settled after the parent abort');
  assert.equal(state.inFlight.body.isError, true);
  const late = await toolCall(state.helpers, 'flash_inspect', { prompt: 'after abort' });
  assert.equal(late.status, 403);
});

test('a real shim review call reaches the backend with the raw review arguments', async () => {
  const state = { tools: null, shim: null, runner: null };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    // The production path: the adapter spawns the owned shim, which validates the raw review
    // arguments and posts them to the parent endpoint. The shim must never forward the validator's
    // normalized value, or the backend's closed-schema re-validation would refuse a valid review.
    const shimServer = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: props.planningTools.url, WAYFARER_PLAN_TOKEN: props.planningTools.token,
        WAYFARER_PLAN_MODE: props.planningTools.mode },
      timeoutMs: 5000, reviewTimeoutMs: 5000 });
    state.shim = await shimServer.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'claude_review', arguments: { prompt: 'audit the diff',
        files: ['cockpit-chat.cjs', { path: 'cockpit-plan-mcp.cjs', startLine: 1, maxLines: 20 }],
        effort: 'high' } } });
    shimServer.close();
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    runClaudeReview: props => {
      state.runner = props;
      return Promise.resolve({ status: 'completed', kind: 'completed', text: 'SHIM-REVIEW',
        provider: 'claude', model: props.arguments.model, usage: { input: 2, output: 2, cached: 0 } });
    } });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'shim review', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.shim.result.isError, undefined, JSON.stringify(state.shim));
  assert.equal(state.shim.result.content[0].text, 'SHIM-REVIEW');
  // The backend normalized once for the runner: the raw forwarded fields came through the shim and
  // the backend's own validator produced the internal keys the runner consumes.
  assert.equal(state.runner.arguments.prompt, 'audit the diff');
  assert.equal(state.runner.arguments.model, 'claude-opus-5-5');
  assert.equal(state.runner.arguments.requestedModel, null);
  assert.equal(state.runner.arguments.fallbackAllowed, true);
  assert.equal(state.runner.arguments.effort, 'high');
  assert.equal(state.runner.arguments.files.length, 2);
});

test('the real sibling review validator gates a bare runClaudeReview seam', async () => {
  const state = { tools: null, response: null, invalid: null, runner: null };
  const codex = adapter(async props => {
    state.tools = props.planningTools;
    state.response = await toolCall(props.planningTools, 'claude_review',
      { prompt: 'audit the cockpit diff', files: ['cockpit-claude-planning.test.cjs'], effort: 'high' });
    state.invalid = await toolCall(props.planningTools, 'claude_review', { prompt: 'audit', model: 'gpt-4' });
    return { text: 'PARENT', model: 'gpt-6-astra' };
  });
  const { port } = await mount({ runners: fakeCli(), interactiveRunners: { codex },
    // No `claudeReviewer` injection: the real sibling module validates, and only the CLI run is
    // replaced by the documented bare `runClaudeReview` seam.
    runClaudeReview: props => {
      state.runner = props;
      return Promise.resolve({ status: 'completed', kind: 'completed', text: 'REAL-VALIDATED',
        provider: 'claude', model: props.arguments.model, usage: { input: 3, output: 2, cached: 0 } });
    } });

  const session = await newSession(port, { mode: 'plan' });
  await startTurn(port, session.id, { text: 'audit', provider: 'codex', mode: 'plan' });
  await waitIdle(port, session.id);

  assert.equal(state.response.status, 200);
  assert.equal(state.response.body.text, 'REAL-VALIDATED');
  // The sibling's own validator produced the exact value: defaulted Opus model, normalized files.
  assert.deepEqual(state.runner.arguments,
    { prompt: 'audit the cockpit diff', files: ['cockpit-claude-planning.test.cjs'],
      model: 'claude-opus-5-5', requestedModel: null, fallbackAllowed: true, effort: 'high' });
  assert.equal(state.runner.timeoutMs, 1800000);
  // An unavailable model is refused by the sibling validator before the runner is reached.
  assert.equal(state.invalid.status, 400);
  assert.equal(state.invalid.body.error.code, 'planning_invalid_model');
});
