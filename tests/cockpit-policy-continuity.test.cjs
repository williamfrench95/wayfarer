'use strict';

// Governing-policy continuity for provider-native handles in cockpit-chat.cjs.
//
// A provider-native thread may only be resumed by a turn whose own governing capability scope
// matches the one that created the handle. These are the focused regressions: a same-policy turn
// resumes, a legacy or version-mismatched handle starts a fresh bounded checkpoint without losing
// any Wayfarer message, a Plan->Build (or reviewer) switch resets safely across a store reload, and
// the current policy version keeps resuming normally. Every adapter is injected, so no CLI runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');

const TOKEN = 'policy-continuity-nonce';
const ORIGIN = 'http://127.0.0.1:4000';
const BASE = '/dashboard/api/chat/sessions';
const NATIVE_CODEX = '0f6b6a4e-2f5c-4a1e-9c4a-1f2c3d4e5f60';
const NATIVE_CLAUDE = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const PLAN_POLICY = 'native-v8.plan-orchestrator.parent.top';
const BUILD_POLICY = 'native-v8.build-orchestrator.parent.top';
const REVIEWER_POLICY = 'native-v8.leaf.reviewer.top';
// A top-level Claude review-role turn (`spawn Opus`) owns the review scope, so its native handle
// carries the review-orchestrator fingerprint rather than the strict leaf one.
const REVIEW_POLICY = 'native-v8.review-orchestrator.reviewer.top';

const authorize = (req, level) => {
  if (req.headers.origin && req.headers.origin !== ORIGIN) return false;
  if (level === 'write' && req.headers.origin !== ORIGIN) return false;
  return req.headers['x-dashboard-token'] === TOKEN;
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-policy-'));

function call(chat, options = {}) {
  const chunks = options.body === undefined ? []
    : [Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))];
  const req = Object.assign(Readable.from(chunks), { method: options.method || 'GET',
    headers: { 'x-dashboard-token': TOKEN, origin: ORIGIN } });
  const res = { destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; } };
  const url = new URL(`${ORIGIN}${options.path || BASE}`);
  return chat.handle(req, res, url, {}).then(() => ({ status: res.status, body: res.body }));
}

/** An injected interactive adapter double that records every call it is handed. */
function adapter(run) {
  const seen = [];
  const runner = options => { seen.push(options); return Promise.resolve().then(() => run(options)); };
  return { seen, runner };
}

/** The ordinary adapter: it announces its provider-native id before it answers. */
const answers = (text, nativeId) => async options => {
  if (nativeId) await options.onSession(nativeId);
  return { text, model: options.model, kind: 'ok' };
};

function makeChat({ codex, claude, stateRoot = tempDir(), planningBaseUrl } = {}) {
  const chat = createCockpitChat({ stateRoot, worktree: stateRoot, authorize, memory: false,
    ...(planningBaseUrl ? { planningBaseUrl } : {}),
    runners: { findCli: kind => (['codex', 'claude'].includes(kind) ? `${kind}.exe` : null) },
    interactiveRunners: { ...(codex ? { codex: codex.runner } : {}),
      ...(claude ? { claude: claude.runner } : {}) } });
  chat.stateRoot = stateRoot;
  return chat;
}

const newSession = (chat, body = { mode: 'plan' }) => call(chat, { method: 'POST', path: BASE, body });
const detail = (chat, id) => call(chat, { path: `${BASE}/${id}` });
const send = (chat, id, body) => call(chat, { method: 'POST', path: `${BASE}/${id}/turns`, body });
const statePath = chat => path.join(chat.stateRoot, 'cockpit-chat.json');
const readState = chat => JSON.parse(fs.readFileSync(statePath(chat), 'utf8'));
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };

async function idle(chat, id) {
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    const body = (await detail(chat, id)).body;
    if (body.session && body.session.activeTurn === null) return body.session;
    await settle();
  }
  throw new Error('the turn never settled');
}

test('a same-policy turn resumes, and a Plan->Build switch resets safely', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const chat = makeChat({ codex });
  const created = (await newSession(chat)).body.session;

  // Turn 1 (Plan) creates the handle under the plan-orchestrator policy and carries the history.
  assert.equal((await send(chat, created.id, { text: 'first', provider: 'codex' })).status, 202);
  let settled = await idle(chat, created.id);
  assert.equal(settled.nativeSessions.codex.policy, PLAN_POLICY);
  assert.equal(codex.seen[0].nativeSessionId, undefined);
  assert.match(codex.seen[0].prompt, /User: first/);

  // Turn 2 (same Plan policy) resumes the thread and sends only the unseen delta.
  await send(chat, created.id, { text: 'second', provider: 'codex' });
  settled = await idle(chat, created.id);
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX);
  assert.equal(codex.seen[1].prompt.includes('User: first'), false);
  assert.equal(settled.nativeSessions.codex.policy, PLAN_POLICY);

  // Turn 3 switches the session to Build: a different governing scope must not resume, and the
  // whole conversation travels so nothing is lost.
  await send(chat, created.id, { text: 'third', provider: 'codex', mode: 'build' });
  settled = await idle(chat, created.id);
  assert.equal(codex.seen[2].nativeSessionId, undefined, 'Build never resumes a Plan handle');
  assert.match(codex.seen[2].prompt, /User: first/);
  assert.match(codex.seen[2].prompt, /User: second/);
  assert.equal(settled.nativeSessions.codex.policy, BUILD_POLICY);

  // Turn 4 is the same Build policy, so it resumes the fresh Build checkpoint.
  await send(chat, created.id, { text: 'fourth', provider: 'codex' });
  settled = await idle(chat, created.id);
  assert.equal(codex.seen[3].nativeSessionId, NATIVE_CODEX);
  assert.equal(settled.nativeSessions.codex.policy, BUILD_POLICY);
  await chat.close();
});

test('a legacy handle with no fingerprint starts fresh, keeps every message and re-arms a resume', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const stateRoot = tempDir();
  const first = makeChat({ codex, stateRoot });
  const created = (await newSession(first)).body.session;
  await send(first, created.id, { text: 'original intent', provider: 'codex' });
  await idle(first, created.id);
  await first.close();

  // Simulate a store written by an older cockpit: the handle has an id and watermark but no policy.
  const stored = readState(first);
  const legacy = stored.sessions[0].nativeSessions.codex;
  delete legacy.policy;
  fs.writeFileSync(statePath(first), JSON.stringify(stored));
  const before = stored.sessions[0].messages.map(message => message.content);

  // A reload reads the legacy handle, and the next Plan turn must NOT resume it.
  const second = makeChat({ codex, stateRoot });
  await send(second, created.id, { text: 'after the upgrade', provider: 'codex' });
  const settled = await idle(second, created.id);
  assert.equal(codex.seen[1].nativeSessionId, undefined, 'a legacy handle is never resumed');
  // The bounded conversation is intact and the original intent still travels.
  assert.match(codex.seen[1].prompt, /User: original intent/);
  const after = settled.messages.map(message => message.content);
  assert.deepEqual(after.slice(0, before.length), before, 'no Wayfarer message was deleted');
  assert.equal(after.length, before.length + 2);

  // The reset handle now carries the current policy, so the following same-policy turn resumes.
  assert.equal(settled.nativeSessions.codex.policy, PLAN_POLICY);
  await send(second, created.id, { text: 'resume me', provider: 'codex' });
  assert.equal(codex.seen[2].nativeSessionId, NATIVE_CODEX, 'the re-armed handle resumes next turn');
  await second.close();
});

test('a mismatched policy version is reset rather than reinterpreted', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const stateRoot = tempDir();
  const first = makeChat({ codex, stateRoot });
  const created = (await newSession(first)).body.session;
  await send(first, created.id, { text: 'hello', provider: 'codex' });
  await idle(first, created.id);
  await first.close();

  // A handle from an older governing-policy version must not be resumed by the current one.
  const stored = readState(first);
  stored.sessions[0].nativeSessions.codex.policy = 'native-v1.plan-orchestrator.parent.top';
  fs.writeFileSync(statePath(first), JSON.stringify(stored));

  const second = makeChat({ codex, stateRoot });
  await send(second, created.id, { text: 'again', provider: 'codex' });
  const settled = await idle(second, created.id);
  assert.equal(codex.seen[1].nativeSessionId, undefined);
  assert.match(codex.seen[1].prompt, /User: hello/);
  assert.equal(settled.nativeSessions.codex.policy, PLAN_POLICY);
  await second.close();
});

test('an arbitrary fingerprint string is refused, not treated as a matching policy', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const stateRoot = tempDir();
  const first = makeChat({ codex, stateRoot });
  const created = (await newSession(first)).body.session;
  await send(first, created.id, { text: 'hello', provider: 'codex' });
  await idle(first, created.id);
  await first.close();

  // A hand-edited store cannot smuggle in a made-up fingerprint: only a well-formed token of the
  // exact current policy is resumable, and anything else starts a fresh bounded checkpoint.
  const stored = readState(first);
  stored.sessions[0].nativeSessions.codex.policy = 'whatever-the-store-says';
  fs.writeFileSync(statePath(first), JSON.stringify(stored));

  const second = makeChat({ codex, stateRoot });
  await send(second, created.id, { text: 'again', provider: 'codex' });
  const settled = await idle(second, created.id);
  assert.equal(codex.seen[1].nativeSessionId, undefined);
  assert.equal(settled.nativeSessions.codex.policy, PLAN_POLICY);
  await second.close();
});

test('a Claude reviewer turn resets a plan-orchestrator handle and re-arms its own scope', async () => {
  const claude = adapter(answers('claude answer', NATIVE_CLAUDE));
  // A trusted planning base URL makes the review-role turn eligible in this socket-less harness, so
  // the review scope is really minted and the reviewer prefix really travels.
  const chat = makeChat({ claude, planningBaseUrl: 'http://127.0.0.1:9/dashboard/api/chat/planning-tool' });
  const created = (await newSession(chat)).body.session;

  // A Plan turn owns the orchestrator policy and a native handle.
  await send(chat, created.id, { text: 'plan the work', provider: 'claude' });
  let settled = await idle(chat, created.id);
  assert.equal(settled.nativeSessions.claude.policy, PLAN_POLICY);

  // The review-role turn owns only the review scope, so it must not resume the Plan handle.
  await send(chat, created.id, { text: 'spawn Opus verify the last change', provider: 'auto' });
  settled = await idle(chat, created.id);
  assert.equal(claude.seen[1].nativeSessionId, undefined,
    'a reviewer never resumes a plan-orchestrator handle');
  assert.match(claude.seen[1].prompt, /^Role: read-only verification\./);
  assert.match(claude.seen[1].prompt, /flash_inspect/);
  assert.match(claude.seen[1].prompt, /User: plan the work/);
  assert.equal(settled.nativeSessions.claude.policy, REVIEW_POLICY);

  // The next review-role turn shares that policy, so it resumes the review checkpoint.
  await send(chat, created.id, { text: 'spawn Opus verify it once more', provider: 'auto' });
  settled = await idle(chat, created.id);
  assert.equal(claude.seen[2].nativeSessionId, NATIVE_CLAUDE, 'the same review scope resumes');
  assert.equal(settled.nativeSessions.claude.policy, REVIEW_POLICY);

  // Shifting back to a normal Plan turn never resumes the reviewer's handle.
  await send(chat, created.id, { text: 'now plan normally', provider: 'claude' });
  settled = await idle(chat, created.id);
  assert.equal(claude.seen[3].nativeSessionId, undefined, 'an orchestrator turn resets the review handle');
  assert.equal(settled.nativeSessions.claude.policy, PLAN_POLICY);
  await chat.close();
});

test('a non-Claude reviewer role keeps the strict leaf reviewer fingerprint', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const chat = makeChat({ codex, planningBaseUrl: 'http://127.0.0.1:9/dashboard/api/chat/planning-tool' });
  const created = (await newSession(chat)).body.session;

  // `run in Sol` is a non-Claude review role: it stays a strict leaf with no helpers at all.
  await send(chat, created.id, { text: 'run in Sol verify the last change', provider: 'auto' });
  const settled = await idle(chat, created.id);

  assert.equal(settled.nativeSessions.codex.policy, REVIEWER_POLICY);
  assert.match(codex.seen[0].prompt, /^Do not spawn, delegate to, or invoke any other agent/);
  assert.match(codex.seen[0].prompt, /Role: read-only verification\./);
  assert.equal(codex.seen[0].prompt.includes('flash_inspect'), false);
  await chat.close();
});

test('the current policy version resumes normally across a storage reload', async () => {
  const codex = adapter(answers('codex answer', NATIVE_CODEX));
  const stateRoot = tempDir();
  const first = makeChat({ codex, stateRoot });
  const created = (await newSession(first)).body.session;
  await send(first, created.id, { text: 'persist me', provider: 'codex' });
  await idle(first, created.id);
  await first.close();
  assert.equal(readState(first).sessions[0].nativeSessions.codex.policy, PLAN_POLICY);

  const second = makeChat({ codex, stateRoot });
  await send(second, created.id, { text: 'still here', provider: 'codex' });
  await idle(second, created.id);
  assert.equal(codex.seen[1].nativeSessionId, NATIVE_CODEX, 'the persisted handle resumes after a reload');
  assert.equal(codex.seen[1].prompt.includes('User: persist me'), false);
  await second.close();
});
