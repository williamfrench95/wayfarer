'use strict';
// Model = agent. Codex's model picker offers `claude-code`, `dsh` and `agy-research` beside
// `deepseek-flash` (catalog/codex-models.json), and Claude Code — pointed at the bridge through an
// opt-in launcher — can name `codex-astra`, `codex-sol`, `deepseek-flash`, `dsh` or `agy-research`.
// A request for one of them never leaves this machine: it becomes a turn on a Wayfarer chat tied
// to the caller's thread, run by the named agent with its own tools and its own permission system
// (docs/PERMISSIONS.md), and the answer is streamed back in the caller's own wire format. The run
// is a normal Wayfarer chat, so it is visible in the console, gets the memory envelope, and its
// approval cards appear there.
//
// The driver talks to the chat through its own HTTP handler with the per-process dashboard token,
// exactly like the console does; it never reaches into the chat's internals.
const { Readable } = require('node:stream');
const crypto = require('node:crypto');

const { CLAUDE_PINS, AGY_MODELS, ENTRIM } = require('../chat/cockpit-models.cjs');
const workerPins = {
  'dsh-v4-pro': { provider: 'dsh', model: 'deepseek-v4-pro', label: 'DSH V4 Pro' },
  'dsh-entrim-flash-1214': { provider: 'dsh', model: ENTRIM, label: 'DSH Entrim Flash 1214' },
  ...Object.fromEntries(AGY_MODELS.map(model => ['agy-' + model, { provider: 'agy', model, label: 'AGY ' + model }])),
};
// Codex picker slugs.
const AGENT_MODELS = Object.freeze({
  'claude-code': { provider: 'claude', label: 'Claude Code' },
  ...Object.fromEntries(CLAUDE_PINS.map(model => [model, { provider: 'claude', model, label: model }])),
  dsh: { provider: 'dsh', label: 'DSH' },
  'agy-research': { provider: 'agy', label: 'AGY research' },
  ...workerPins,
});
// Claude Code picker slugs (Messages API side).
const CLAUDE_SIDE_MODELS = Object.freeze({
  'codex-astra': { provider: 'codex', model: 'gpt-6-astra', label: 'Codex Astra' },
  'codex-sol': { provider: 'codex', model: 'gpt-5.6-sol', label: 'Codex Sol' },
  'codex-gpt-6.3-astra': { provider: 'codex', model: 'gpt-6.3-astra', label: 'Codex GPT-6.3 Astra' },
  'codex-gpt-6.2-sol': { provider: 'codex', model: 'gpt-6.2-sol', label: 'Codex GPT-6.2 Sol' },
  'codex-gpt-6.2-astra': { provider: 'codex', model: 'gpt-6.2-astra', label: 'Codex GPT-6.2 Astra' },
  'codex-gpt-6.1-terra': { provider: 'codex', model: 'gpt-6.1-terra', label: 'Codex GPT-6.1 Terra' },
  'codex-gpt-6-luna': { provider: 'codex', model: 'gpt-6-luna', label: 'Codex GPT-6 Luna' },
  'deepseek-v4-pro': { provider: 'deepseek', model: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  'deepseek-flash': { provider: 'deepseek', model: 'deepseek-flash', label: 'DeepSeek Flash' },
  dsh: { provider: 'dsh', label: 'DSH' },
  'agy-research': { provider: 'agy', label: 'AGY research' },
  ...workerPins,
});
const BASE = '/dashboard/api/chat/sessions';
const TEXT_LIMIT = 64 * 1024;
const CONTEXT_MESSAGES = 6;
const CONTEXT_CHARS = 6000;
const POLL_MS = 400;
const KEEPALIVE_MS = 15000;
const TITLE_LIMIT = 80;

const isAgentModel = model => typeof model === 'string' && Object.prototype.hasOwnProperty.call(AGENT_MODELS, model);
const isClaudeSideModel = model => typeof model === 'string' && Object.prototype.hasOwnProperty.call(CLAUDE_SIDE_MODELS, model);

// ---- Codex (Responses API) request shape ------------------------------------------------------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && typeof part.text === 'string' && /text$/.test(String(part.type || 'text')))
    .map(part => part.text).join('\n');
}

/** Codex puts its working folder, sandbox mode and approval policy in an environment block. */
function parseEnvironment(items) {
  const env = { cwd: null, sandbox: null, approval: null };
  for (const item of items) {
    const block = textOf(item?.content).match(/<environment_context>([\s\S]*?)<\/environment_context>/);
    if (!block) continue;
    const pick = tag => { const m = block[1].match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>')); return m ? m[1].trim() : null; };
    env.cwd = pick('cwd') || env.cwd;
    env.sandbox = pick('sandbox_mode') || env.sandbox;
    env.approval = pick('approval_policy') || env.approval;
  }
  return env;
}

const stripBlocks = text => String(text || '')
  .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
  .replace(/<user_instructions>[\s\S]*?<\/user_instructions>/g, '')
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  .trim();

const isMessage = (item, role) => !!item && (item.type === 'message' || item.type === undefined) && item.role === role;

/** The newest user message is the one being answered; everything before it is thread history. */
function conversation(items) {
  const turns = [];
  for (const item of items) {
    if (isMessage(item, 'user')) { const text = stripBlocks(textOf(item.content)); if (text) turns.push({ role: 'user', text }); }
    else if (isMessage(item, 'assistant')) { const text = textOf(item.content).trim(); if (text) turns.push({ role: 'assistant', text }); }
  }
  const last = turns.length && turns[turns.length - 1].role === 'user' ? turns.pop() : null;
  return { latest: last ? last.text.slice(0, TEXT_LIMIT) : '', history: turns };
}

function modeFor(agent, env) {
  if (agent.provider === 'agy') return 'plan';
  return env.sandbox && env.sandbox !== 'read-only' ? 'build' : 'plan';
}

// ---- Claude Code (Messages API) request shape -------------------------------------------------

function messagesTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

/** Claude Code resends the whole conversation; tool_use/tool_result blocks are its own business. */
function messagesConversation(messages) {
  const turns = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const text = stripBlocks(messagesTextOf(message.content));
    if (text) turns.push({ role: message.role, text });
  }
  const last = turns.length && turns[turns.length - 1].role === 'user' ? turns.pop() : null;
  return { latest: last ? last.text.slice(0, TEXT_LIMIT) : '', history: turns };
}

// ---- The shared chat driver -------------------------------------------------------------------

/**
 * @param {object} options
 * @param {object} options.chat   the cockpit chat (its `handle(req, res, url, headers)`)
 * @param {string} options.token  the per-process dashboard token
 * @param {string} options.host   the listening authority, e.g. `127.0.0.1:4000`
 */
function createChatDriver({ chat, token, host, timers = { setTimeout, clearTimeout }, timeoutMs = 30 * 60 * 1000 } = {}) {
  if (!chat || typeof chat.handle !== 'function') throw new TypeError('createChatDriver requires the cockpit chat.');
  if (typeof token !== 'string' || !token) throw new TypeError('createChatDriver requires the dashboard token.');
  const authority = typeof host === 'string' && host ? host : '127.0.0.1';
  const port = Number((authority.split(':')[1]) || 80) || 80;
  // Caller thread + mode → Wayfarer session. In memory only: after a restart a fresh session is
  // created and seeded with the thread's recent history, which the caller resends every request.
  const sessions = new Map();

  async function call(method, route, body) {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url: route,
      headers: { host: authority, origin: 'http://' + authority, 'x-dashboard-token': token, 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1', localPort: port },
    });
    const res = { destroyed: false, status: 0, body: null, headersSent: false,
      writeHead(status) { this.status = status; this.headersSent = true; },
      setHeader() {}, write() {}, end(payload) { try { this.body = payload ? JSON.parse(payload) : null; } catch { this.body = null; } } };
    await chat.handle(req, res, new URL(route, 'http://' + authority), {});
    return res;
  }

  async function sessionFor(threadKey, mode) {
    const key = threadKey + '|' + mode;
    const known = sessions.get(key);
    if (known) {
      const check = await call('GET', BASE + '/' + known);
      if (check.status === 200 && check.body?.session && !check.body.session.activeTurn) return { id: known, fresh: false };
      if (check.status === 200 && check.body?.session?.activeTurn) return { id: known, fresh: false, busy: true };
    }
    const created = await call('POST', BASE, { mode });
    if (created.status !== 200 && created.status !== 201) throw new Error('chat_session_unavailable');
    const id = created.body.session.id;
    sessions.set(key, id);
    return { id, fresh: true };
  }

  // A fresh session's first prompt opens with a short header (the chat takes its title from the
  // first line) and the thread's recent history.
  function seeded(latest, history, fresh, cwd, origin, label) {
    if (!fresh) return latest;
    const header = (origin + ' thread · ' + label + ': ' + latest.replace(/\s+/g, ' ')).slice(0, TITLE_LIMIT);
    const recent = history.slice(-CONTEXT_MESSAGES);
    let quoted = ''; let used = 0;
    for (const turn of recent) {
      const line = (turn.role === 'user' ? 'User: ' : 'Assistant: ') + turn.text.replace(/\s+/g, ' ').slice(0, 1500);
      if (used + line.length > CONTEXT_CHARS) break;
      quoted += line + '\n'; used += line.length;
    }
    return header + '\n\n'
      + (quoted ? 'Context from the ' + origin + ' thread this request comes from (already answered there; do not repeat it):\n' + quoted : '')
      + (cwd ? origin + ' working folder: ' + cwd + '\n' : '') + '\nCurrent request:\n' + latest;
  }

  /**
   * Run one caller request as a Wayfarer turn. Streams partial text through `onDelta(fullText)`,
   * announces a pending approval through `onWaiting()`, and resolves with the final assistant text.
   * @returns {Promise<{text: string, usage: object|null, synthetic: boolean, status: string}>}
   */
  async function runTurn({ origin, label, threadKey, mode, provider, model, allowEdits, latest, history, cwd, signal, onDelta, onWaiting, log, id }) {
    const started = Date.now();
    if (!latest) return { text: '', usage: null, synthetic: true, status: 'error', note: 'Wayfarer: no user message was found in this request.' };
    let target;
    try { target = await sessionFor(threadKey, mode); }
    catch (error) { return { text: '', usage: null, synthetic: true, status: 'error', note: 'Wayfarer could not open a chat session for this thread (' + (error?.message || 'unknown') + '). Is the bridge chat mounted?' }; }
    if (target.busy) return { text: '', usage: null, synthetic: true, status: 'error', note: 'Wayfarer: the linked chat still has a turn running; wait for it to finish (or open the console) before sending again.' };
    const prompt = seeded(latest, history, target.fresh, cwd, origin, label);
    const turnBody = { text: prompt, provider, mode, allowEdits: allowEdits === true, ...(model ? { model } : {}) };
    const accepted = await call('POST', BASE + '/' + target.id + '/turns', turnBody);
    if (accepted.status !== 202) {
      const reason = accepted.body?.error?.message || ('HTTP ' + accepted.status);
      return { text: '', usage: null, synthetic: true, status: 'error', note: 'Wayfarer refused the turn: ' + reason };
    }
    const turnId = accepted.body.turnId;
    log?.({ event: 'agent_turn', id, origin, provider, model: model || null, mode, sessionId: target.id, turnId });
    let waitingNoted = false;
    let detail = null;
    const deadline = started + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await call('POST', BASE + '/' + target.id + '/cancel', {}).catch(() => {});
        return { text: '', usage: null, synthetic: true, status: 'cancelled' };
      }
      const state = await call('GET', BASE + '/' + target.id);
      const session = state.status === 200 ? state.body?.session : null;
      const turn = session?.activeTurn;
      if (session && (!turn || turn.id !== turnId)) { detail = session; break; }
      if (turn?.partialText) onDelta?.(turn.partialText);
      if (turn?.status === 'waiting_for_user' && !waitingNoted) { waitingNoted = true; onWaiting?.(); }
      await new Promise(resolve => timers.setTimeout(resolve, POLL_MS));
    }
    if (!detail) {
      await call('POST', BASE + '/' + target.id + '/cancel', {}).catch(() => {});
      return { text: '', usage: null, synthetic: true, status: 'timeout', note: '\n[Wayfarer: the ' + label + ' turn exceeded the time limit and was cancelled]' };
    }
    const reply = [...(detail.messages || [])].reverse().find(message => message.role === 'assistant' && message.turnId === turnId)
      || [...(detail.messages || [])].reverse().find(message => message.role === 'assistant');
    const usage = reply?.trajectory?.[reply.trajectory.length - 1]?.usage || null;
    return { text: typeof reply?.content === 'string' ? reply.content : '', usage, synthetic: reply?.synthetic === true, status: 'completed',
      note: reply?.synthetic ? '\n[Wayfarer: this turn did not complete normally; see the console for the trajectory]' : '' };
  }

  return { runTurn, sessions, authority };
}

// ---- Codex facade: OpenAI Responses stream ---------------------------------------------------

function sse(res, event, data) {
  if (res.destroyed || res.writableEnded) return;
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function createAgentRoute(options = {}) {
  const driver = options.driver || createChatDriver(options);
  const authority = driver.authority;

  async function serve({ id, body, req, res, signal, log }) {
    const model = body.model;
    const agent = AGENT_MODELS[model];
    const items = Array.isArray(body.input) ? body.input : [];
    const env = parseEnvironment(items);
    const { latest, history } = conversation(items);
    const responseId = 'resp_wayfarer_' + (id || crypto.randomUUID()).replace(/-/g, '').slice(0, 24);
    let seq = 0;
    const emit = (event, data) => sse(res, event, { type: event, sequence_number: seq++, ...data });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-bridge-request-id': id || '', 'x-accel-buffering': 'no' });
    emit('response.created', { response: { id: responseId, object: 'response', status: 'in_progress', model, output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { id: 'msg_' + responseId, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
    emit('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    let text = ''; let sent = 0;
    const flush = full => {
      if (typeof full !== 'string' || full.length <= sent) return;
      const delta = full.slice(sent); sent = full.length; text = full;
      emit('response.output_text.delta', { output_index: 0, content_index: 0, delta });
    };
    const keepalive = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n'); }, KEEPALIVE_MS);
    let outcome;
    try {
      const threadKey = String(req?.headers?.session_id || req?.headers?.conversation_id || crypto.createHash('sha256')
        .update((history[0]?.text || latest).slice(0, 2000)).digest('hex').slice(0, 24));
      outcome = await driver.runTurn({ origin: 'Codex', label: agent.label, threadKey, mode: modeFor(agent, env), provider: agent.provider, model: agent.model,
        allowEdits: agent.provider === 'dsh' && modeFor(agent, env) === 'build', latest, history, cwd: env.cwd, signal, log, id,
        onDelta: flush,
        onWaiting: () => emit('response.output_text.delta', { output_index: 0, content_index: 0,
          delta: '\n[Wayfarer is waiting for your approval — open http://' + authority + '/dashboard to answer]\n' }) });
    } finally { clearInterval(keepalive); }
    if (outcome.status === 'cancelled') return;
    flush(outcome.text || text);
    if (outcome.note) { emit('response.output_text.delta', { output_index: 0, content_index: 0, delta: outcome.note }); text += outcome.note; }
    emit('response.output_text.done', { output_index: 0, content_index: 0, text });
    const item = { id: 'msg_' + responseId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    emit('response.content_part.done', { output_index: 0, content_index: 0, part: item.content[0] });
    emit('response.output_item.done', { output_index: 0, item });
    const usage = outcome.usage;
    emit('response.completed', { response: { id: responseId, object: 'response', status: 'completed', model, output: [item],
      usage: { input_tokens: usage?.input || 0, output_tokens: usage?.output || 0, total_tokens: (usage?.input || 0) + (usage?.output || 0),
        input_tokens_details: { cached_tokens: usage?.cached || 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    if (!res.writableEnded) res.end();
  }

  return { handles: isAgentModel, serve, models: Object.keys(AGENT_MODELS), sessions: driver.sessions, driver };
}

// ---- Claude Code facade: Anthropic Messages stream --------------------------------------------

function createClaudeSideRoute(options = {}) {
  const driver = options.driver || createChatDriver(options);
  const authority = driver.authority;

  async function serve({ id, body, res, signal, log }) {
    const model = body.model;
    const agent = CLAUDE_SIDE_MODELS[model];
    const { latest, history } = messagesConversation(body.messages);
    const messageId = 'msg_wayfarer_' + (id || crypto.randomUUID()).replace(/-/g, '').slice(0, 24);
    const emit = (event, data) => sse(res, event, { type: event, ...data });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-bridge-request-id': id || '', 'x-accel-buffering': 'no' });
    emit('message_start', { message: { id: messageId, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 } } });
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    let text = ''; let sent = 0;
    const flush = full => {
      if (typeof full !== 'string' || full.length <= sent) return;
      const delta = full.slice(sent); sent = full.length; text = full;
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } });
    };
    const keepalive = setInterval(() => { if (!res.destroyed && !res.writableEnded) emit('ping', {}); }, KEEPALIVE_MS);
    let outcome;
    try {
      const threadKey = String(body.metadata?.user_id || crypto.createHash('sha256').update((history[0]?.text || latest).slice(0, 2000)).digest('hex').slice(0, 24));
      // Claude Code carries no sandbox signal on the wire: frontier and research agents run in
      // Plan; picking DSH means "implement", so DSH runs in Build inside its linked worktree.
      const mode = agent.provider === 'dsh' ? 'build' : 'plan';
      outcome = await driver.runTurn({ origin: 'Claude Code', label: agent.label, threadKey, mode, provider: agent.provider, model: agent.model || null,
        allowEdits: agent.provider === 'dsh', latest, history, cwd: null, signal, log, id,
        onDelta: flush,
        onWaiting: () => emit('content_block_delta', { index: 0, delta: { type: 'text_delta',
          text: '\n[Wayfarer is waiting for your approval — open http://' + authority + '/dashboard to answer]\n' } }) });
    } finally { clearInterval(keepalive); }
    if (outcome.status === 'cancelled') return;
    flush(outcome.text || text);
    if (outcome.note) { emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: outcome.note } }); text += outcome.note; }
    emit('content_block_stop', { index: 0 });
    const usage = outcome.usage;
    emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage?.output || 0 } });
    emit('message_stop', {});
    if (!res.writableEnded) res.end();
  }

  return { handles: isClaudeSideModel, serve, models: Object.keys(CLAUDE_SIDE_MODELS), sessions: driver.sessions, driver };
}

module.exports = { createChatDriver, createAgentRoute, createClaudeSideRoute, AGENT_MODELS, CLAUDE_SIDE_MODELS,
  isAgentModel, isClaudeSideModel, parseEnvironment, conversation, messagesConversation, modeFor };
