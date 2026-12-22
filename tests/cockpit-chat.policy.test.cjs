'use strict';

// Focused chat-level tests for the usage-adaptive quota routing: the runtime must consult the pure
// policy for every auto turn, shift to a healthy other frontier before DSH, avoid a frontier that
// just refused it, and never replay a provider or a partial answer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'test-dashboard-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-policy-chat-'));

function call(chat, options = {}) {
  const chunks = options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))];
  const req = Object.assign(Readable.from(chunks), { method: options.method || 'GET', headers: {} });
  if (options.token !== null) req.headers['x-dashboard-token'] = options.token ?? TOKEN;
  if (options.origin !== null) req.headers.origin = options.origin ?? ORIGIN;
  const res = {
    destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; },
  };
  const url = new URL(`http://127.0.0.1:4000${options.path || BASE}`);
  return chat.handle(req, res, url, {}).then(() => ({ status: res.status, body: res.body }));
}

function fakeChild(script) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.on('data', () => {});
  child.kill = () => { setImmediate(() => child.emit('close', null, 'SIGKILL')); return true; };
  setImmediate(() => script(child));
  return child;
}

const emitJson = (child, value) => { child.stdout.write(`${JSON.stringify(value)}\n`); };
const finish = (child, code) => setImmediate(() => { child.stdout.end(); child.emit('close', code); });
const codexSuccess = (child, args) => {
  emitJson(child, { id: 'resp-codex-1', type: 'item.completed', item: { type: 'agent_message', text: 'Hello from Codex' } });
  emitJson(child, { type: 'turn.completed', model: args[args.indexOf('--model') + 1], usage: { input_tokens: 1, output_tokens: 1 } });
  finish(child, 0);
};
const claudeSuccess = (child, args) => {
  emitJson(child, { type: 'assistant', message: { id: 'msg-claude-1', model: args[args.indexOf('--model') + 1],
    content: [{ type: 'text', text: 'Hello from Claude' }] } });
  emitJson(child, { type: 'result', subtype: 'success', result: 'Hello from Claude', usage: { input_tokens: 1, output_tokens: 1 } });
  finish(child, 0);
};
const quotaFailure = child => { emitJson(child, { type: 'error', error: { message: '429 rate limit exceeded' } }); finish(child, 1); };

/** Spawn double: a frontier CLI is identified by its own fixed argument shape, never by position. */
function frontierRunners({ codex = codexSuccess, claude = claudeSuccess } = {}) {
  const calls = [];
  const spawn = (file, args) => {
    calls.push({ file, args });
    return fakeChild(child => (args.includes('--ask-for-approval') ? codex(child, args) : claude(child, args)));
  };
  return { calls, runners: { spawn, findCli: kind => (kind === 'codex' || kind === 'claude' || kind === 'agy' ? `${kind}.exe` : null) } };
}

function dshRunner() {
  const adapter = () => Promise.resolve({ text: 'dsh answer', status: 'succeeded' });
  adapter.available = () => true;
  adapter.writeCapable = false;
  adapter.close = () => Promise.resolve();
  return adapter;
}

async function waitIdle(chat, id) {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const result = await call(chat, { path: `${BASE}/${id}` });
    if (result.body.session.activeTurn === null) return result.body.session;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('turn did not settle');
}

function makeChat(runners, getResources) {
  const stateRoot = tempDir();
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize, runners,
    ...(getResources ? { getResources } : {}) });
  chat.stateRoot = stateRoot;
  return chat;
}

/** Fresh observations for both frontiers, so the five-minute freshness rule is never the variable. */
function resources(codex, claude) {
  const now = Date.now();
  const reset = Math.floor((now + 3600000) / 1000);
  return () => ({
    at: now,
    codex: { limits: [{ id: 'codex', at: now,
      primary: { usedPercent: codex, resetsAt: reset }, secondary: { usedPercent: 10, resetsAt: reset } }] },
    claude: { quota: { status: 'observed', at: now,
      windows: { five_hour: { usedPercent: claude, resetsAt: reset }, seven_day: { usedPercent: 10, resetsAt: reset } } } },
  });
}

const send = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });

test('Codex at 94% and Claude at 69% dispatches Claude without touching the Codex CLI', async () => {
  const wired = frontierRunners();
  const chat = makeChat({ ...wired.runners, dsh: dshRunner() }, resources(94, 69));
  const id = (await call(chat, { method: 'POST', body: { text: 'Anything left?' } })).body.session.id;
  await send(chat, id, { text: 'Anything left?', provider: 'auto' });
  const settled = await waitIdle(chat, id);
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).model], ['claude', 'claude-fable-5-2']);
  assert.equal(settled.messages.at(-1).content, 'Hello from Claude');
  assert.equal(wired.calls.length, 1);
  assert.ok(wired.calls[0].args.includes('claude-fable-5-2'));
  await chat.close();
  const stored = JSON.parse(fs.readFileSync(path.join(chat.stateRoot, 'cockpit-chat.json'), 'utf8'));
  const assistant = stored.sessions[0].messages.filter(message => message.role === 'assistant').at(-1);
  assert.equal(assistant.routing, 'quota_shift');
});

test('both frontiers pressured dispatches DSH directly, and a manual pin is preserved', async () => {
  const wired = frontierRunners();
  const pressured = makeChat({ ...wired.runners, dsh: dshRunner() }, resources(94, 94));
  const pressuredId = (await call(pressured, { method: 'POST', body: {} })).body.session.id;
  await send(pressured, pressuredId, { text: 'Anything left?', provider: 'auto' });
  const settled = await waitIdle(pressured, pressuredId);
  assert.deepEqual([settled.messages.at(-1).provider, settled.messages.at(-1).content], ['dsh', 'dsh answer']);
  assert.equal(wired.calls.length, 0);
  await pressured.close();

  const manual = makeChat({ ...wired.runners, dsh: dshRunner() }, resources(94, 69));
  const manualId = (await call(manual, { method: 'POST', body: {} })).body.session.id;
  await send(manual, manualId, { text: 'Pin me', provider: 'codex' });
  const pinned = await waitIdle(manual, manualId);
  assert.deepEqual([pinned.messages.at(-1).provider, pinned.messages.at(-1).model], ['codex', 'gpt-6-astra']);
  assert.equal(wired.calls.length, 1);
  await manual.close();
});

test('a 429 shifts in-turn and the next turn avoids the frontier that refused', async () => {
  const wired = frontierRunners({ codex: quotaFailure });
  const chat = makeChat({ ...wired.runners, dsh: dshRunner() }, resources(10, 69));
  const id = (await call(chat, { method: 'POST', body: {} })).body.session.id;
  await send(chat, id, { text: 'Review', provider: 'auto' });
  const first = await waitIdle(chat, id);
  assert.deepEqual([first.messages.at(-1).provider, first.messages.at(-1).content], ['claude', 'Hello from Claude']);
  assert.deepEqual(first.messages.at(-1).trajectory.map(entry => [entry.model, entry.status]),
    [['gpt-6-astra', 'error'], ['claude-fable-5-2', 'completed']]);

  // The refusal's cooldown keeps the next turn off Codex even though its window is healthy again.
  await send(chat, id, { text: 'Again', provider: 'auto' });
  const second = await waitIdle(chat, id);
  assert.deepEqual([second.messages.at(-1).provider, second.messages.at(-1).content], ['claude', 'Hello from Claude']);
  assert.equal(wired.calls.filter(entry => entry.args.includes('--ask-for-approval')).length, 1);
  await chat.close();
});

test('sequential 429s walk Codex to Claude to DSH, each provider once and never a replay', async () => {
  const wired = frontierRunners({ codex: quotaFailure, claude: quotaFailure });
  const chat = makeChat({ ...wired.runners, dsh: dshRunner() }, resources(10, 10));
  const id = (await call(chat, { method: 'POST', body: {} })).body.session.id;
  await send(chat, id, { text: 'Anything left?', provider: 'auto' });
  const settled = await waitIdle(chat, id);
  const assistant = settled.messages.at(-1);
  assert.deepEqual(assistant.trajectory.map(entry => entry.status), ['error', 'error', 'completed']);
  assert.deepEqual(assistant.trajectory.map(entry => entry.model),
    ['gpt-6-astra', 'claude-fable-5-2', 'deepseek-flash']);
  assert.deepEqual([assistant.provider, assistant.content], ['dsh', 'dsh answer']);
  // Exactly one attempt per distinct provider: the sequence is bounded and never loops.
  assert.equal(wired.calls.filter(entry => entry.args.includes('--ask-for-approval')).length, 1);
  assert.equal(wired.calls.length, 2);
  await chat.close();
});
