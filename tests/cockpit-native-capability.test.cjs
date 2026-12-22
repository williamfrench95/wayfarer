'use strict';
// Real backend routes, fake streams and runners. No SDK/CLI/network or live sessions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
const BASE = '/dashboard/api/chat/sessions';
const TOOL = '/dashboard/api/chat/planning-tool';
const ID = '11111111-2222-4333-8444-555555555555';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw Error('Expected state did not arrive');
}
function request(chat, method, route, body, token) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, headers: token ? { authorization: 'Bearer ' + token } : { origin: 'http://127.0.0.1:43210' },
    socket: { remoteAddress: '127.0.0.1', localPort: 43210 },
  });
  const res = { destroyed: false, status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; } };
  return chat.handle(req, res, new URL(route, 'http://127.0.0.1:43210'), {}).then(() => res);
}
function fixture(t, { lead, runners = {}, options = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-capability-'));
  const worktree = path.join(root, 'worktree'), research = path.join(root, 'research'), extra = path.join(root, 'extra');
  for (const dir of [worktree, research, extra]) fs.mkdirSync(dir);
  const config = { stateRoot: path.join(root, 'state'), worktree, researchRoots: [research],
    readRoots: [worktree, extra], memory: false, authorize: () => true,
    executionProfile: 'native', planningBaseUrl: 'http://127.0.0.1:43210' + TOOL,
    runners: { dsh: null, agyWorker: null, findCli: name => ['codex', 'claude'].includes(name) ? name + '.exe' : null,
      ...runners }, interactiveRunners: { codex: lead || (async () => ({ kind: 'ok', text: 'done' })) }, ...options };
  const f = { root, worktree, research, extra, config, chat: createCockpitChat(config) };
  f.req = (method, route, body) => request(f.chat, method, route, body);
  f.tool = (seam, tool, args) => request(f.chat, 'POST', TOOL, { tool, arguments: args }, seam.token);
  f.new = async mode => (await f.req('POST', BASE, { mode: mode || 'plan' })).body.session.id;
  f.send = (id, text = 'Work', mode = 'plan', extra = {}) =>
    f.req('POST', BASE + '/' + id + '/turns', { text, mode, provider: 'codex', ...extra });
  f.detail = async id => (await f.req('GET', BASE + '/' + id)).body.session;
  f.idle = async id => { await until(async () => !(await f.detail(id)).activeTurn); return f.detail(id); };
  f.state = () => JSON.parse(fs.readFileSync(path.join(config.stateRoot, 'cockpit-chat.json'), 'utf8'));
  f.restart = async () => { await f.chat.close(); f.chat = createCockpitChat(config); };
  t.after(async () => { await f.chat.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
const complete = (text = 'Evidence') => ({ status: 'completed', text, started: true });

test('native top-level supports at least five delegations, lazily checks AGY once, and keeps research in its configured root', async t => {
  let checked = 0, ready = false;
  const seen = [], replies = [];
  const agy = async input => { seen.push(input); return complete(); };
  agy.available = () => ready;
  agy.check = async () => { checked++; ready = true; return { available: true, writeCapable: false }; };
  agy.writeCapable = false;
  let f;
  f = fixture(t, { runners: { agyWorker: agy }, lead: async input => {
    await input.onSession(ID);
    for (let i = 0; i < 6; i++) replies.push(await f.tool(input.planningTools, 'worker_dispatch',
      { task: 'Evidence ' + i, kind: i === 0 ? 'research' : 'inspect' }));
    return { kind: 'ok', text: 'Six verified delegations.' };
  } });
  const id = await f.new();
  assert.equal((await f.send(id)).status, 202);
  await f.idle(id);
  assert.equal(checked, 1);
  assert.equal(seen.length, 6);
  assert.ok(replies.every(r => r.status === 200 && !r.body.isError));
  assert.equal(seen[0].worktree, f.research);
  assert.ok(seen.slice(1).every(item => item.worktree === f.worktree && item.mode === 'plan'));
  const caps = (await f.req('GET', BASE)).body.capabilities;
  assert.equal(caps.agyCoding, false);
});

test('native root writer lease is shared with a child but survives parent deadline and child teardown', async t => {
  const worker = deferred(), started = deferred(), calls = [], timers = [];
  const dsh = input => { calls.push(input); started.resolve(); return worker.promise; };
  dsh.available = () => true; dsh.writeCapable = true;
  let f, childReply;
  f = fixture(t, { runners: { dsh }, options: { timers: {
    setTimeout(fn, ms) { if (ms >= 1800000) { const task = { fn, active: true }; timers.push(task); return task; }
      return setTimeout(fn, ms); },
    clearTimeout(id) { if (id && Object.hasOwn(id, 'active')) id.active = false; else clearTimeout(id); },
  } }, lead: async input => {
    await input.onSession(ID);
    childReply = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Patch one file', kind: 'implement' });
    return { kind: 'ok', text: 'Parent ended' };
  } });
  const id = await f.new('build');
  assert.equal((await f.send(id, 'Build', 'build')).status, 202);
  await started.promise;
  assert.equal(calls.length, 1);
  timers.find(timer => timer.active).fn(); // Parent deadline, not child completion.
  await f.idle(id);
  await until(() => calls[0].signal.aborted);
  assert.equal(f.chat.status().writerBusy, true);
  const other = await f.new('build');
  assert.equal((await f.send(other, 'Other', 'build')).status, 409);
  worker.resolve(complete('Late result'));
  await until(() => !f.chat.status().writerBusy);
  await until(() => childReply !== undefined);
  assert.equal(childReply.body.isError, true);
  await f.chat.store.flush();
  const child = f.state().sessions.find(session => session.job?.kind === 'implement');
  assert.notEqual(child.job.state, 'finished');
  assert.equal(child.job.partial, true);
});

test('legacy dsh_implement borrows the native root lease and excludes a simultaneous worker writer', async t => {
  const worker = deferred(), started = deferred();
  let calls = 0, f, busy;
  const dsh = () => { calls++; started.resolve(); return worker.promise; };
  dsh.available = () => true; dsh.writeCapable = true;
  f = fixture(t, { runners: { dsh }, lead: async input => {
    const first = f.tool(input.planningTools, 'dsh_implement', { prompt: 'Legacy task' });
    await started.promise;
    busy = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Other patch', kind: 'implement' });
    worker.resolve(complete());
    assert.equal((await first).body.isError, undefined);
    return { kind: 'ok', text: 'done' };
  } });
  const id = await f.new('build');
  await f.send(id, 'Build', 'build'); await f.idle(id);
  assert.equal(calls, 1);
  assert.equal(busy.body.isError, true);
  assert.equal(f.chat.status().writerBusy, false);
});

test('partial writes are not successful or replayed on a later turn or restart', async t => {
  let calls = 0, f;
  const dsh = async () => { calls++; return { status: 'completed', text: 'Only half applied', partial: true, started: true }; };
  dsh.available = () => true; dsh.writeCapable = true;
  const replies = [];
  f = fixture(t, { runners: { dsh }, lead: async input => {
    await input.onSession(ID);
    replies.push(await f.tool(input.planningTools, 'worker_dispatch', { task: 'Patch once', kind: 'implement' }));
    return { kind: 'ok', text: 'Inspect partial changes.' };
  } });
  const id = await f.new('build');
  await f.send(id, 'Build', 'build'); await f.idle(id);
  await f.restart();
  await f.send(id, 'Continue', 'build'); await f.idle(id);
  assert.equal(calls, 1);
  assert.ok(replies.every(reply => reply.body.isError));
  const job = f.state().sessions.find(s => s.job)?.job;
  assert.equal(job.state, 'partial');
  assert.equal(job.replaySafe, false);
});

test('two workers can run concurrently but a third request never starts', async t => {
  const gate = deferred(); let calls = 0, active = 0, maximum = 0, third, f;
  const agy = async () => { calls++; maximum = Math.max(maximum, ++active); await gate.promise; active--; return complete(); };
  agy.available = () => true;
  f = fixture(t, { runners: { agyWorker: agy }, lead: async input => {
    const a = f.tool(input.planningTools, 'worker_dispatch', { task: 'A', kind: 'inspect' });
    const b = f.tool(input.planningTools, 'worker_dispatch', { task: 'B', kind: 'inspect' });
    await until(() => calls === 2);
    third = await f.tool(input.planningTools, 'worker_dispatch', { task: 'C', kind: 'inspect' });
    gate.resolve(); await Promise.all([a, b]);
    return { kind: 'ok', text: 'done' };
  } });
  const id = await f.new(); await f.send(id); await f.idle(id);
  assert.equal(maximum, 2); assert.equal(calls, 2);
  assert.equal(third.status, 429); assert.equal(third.body.error.code, 'planning_busy');
});

test('readiness timeout is bounded, never promotes coding permission, and offers native lead takeover', async t => {
  let calls = 0, checks = 0, f, reply, received;
  const agy = async () => { calls++; return complete(); };
  agy.available = () => false;
  agy.check = () => { checks++; return new Promise(() => {}); };
  agy.writeCapable = false;
  f = fixture(t, { runners: { agyWorker: agy }, options: { workerReadinessTimeoutMs: 10 },
    lead: async input => {
      received = input;
      reply = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Implement', kind: 'implement' });
      return { kind: 'ok', text: 'Lead took over using native tools.' };
    } });
  const id = await f.new('build'); await f.send(id, 'Build', 'build'); await f.idle(id);
  assert.equal(checks, 1); assert.equal(calls, 0);
  assert.match(reply.body.text, /native tools/i);
  assert.equal(received.executionPolicy.profile, 'native');
  const caps = (await f.req('GET', BASE)).body.capabilities;
  assert.equal(caps.localImplementation.available, true);
  assert.equal(caps.localImplementation.provider, 'native');
});

test('budget pauses are honest and resumable on the same handle after a new user turn', async t => {
  const requests = [], handles = [], replies = []; let turn = 0, f;
  const agy = async input => { requests.push(input); return complete(); }; agy.available = () => true;
  f = fixture(t, { runners: { agyWorker: agy }, options: { nativeBudget: { maxRequests: 2, maxCostUsd: 25, reserveUsd: 0.25 } },
    lead: async input => {
      handles.push(input.nativeSessionId); await input.onSession(ID);
      const count = turn++ === 0 ? 3 : 1;
      for (let i = 0; i < count; i++)
        replies.push(await f.tool(input.planningTools, 'worker_dispatch', { task: 'Task ' + replies.length, kind: 'inspect' }));
      return { kind: 'ok', text: 'Work status' };
    } });
  const id = await f.new(); await f.send(id);
  const paused = await f.idle(id);
  assert.equal(paused.workerBudget.state, 'paused');
  assert.equal(paused.messages.at(-1).trajectory.at(-1).status, 'paused');
  assert.match(paused.messages.at(-1).content, /budget.*paused/i);
  assert.equal(requests.length, 2); assert.equal(replies.at(-1).status, 429);
  await f.send(id, 'Continue budgeted work'); await f.idle(id);
  assert.equal(handles[1], ID); assert.equal(requests.length, 3);
});

test('spending admission reservations stop calls without inventing measured cost', async t => {
  let calls = 0, reply, f;
  const agy = async () => { calls++; return complete(); }; agy.available = () => true;
  f = fixture(t, { runners: { agyWorker: agy }, options: { nativeBudget: { maxRequests: 10, maxCostUsd: 0.5, reserveUsd: 0.25 } },
    lead: async input => {
      for (let i = 0; i < 3; i++) reply = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Task ' + i, kind: 'inspect' });
      return { kind: 'ok', text: 'status' };
    } });
  const id = await f.new(); await f.send(id);
  const done = await f.idle(id);
  assert.equal(calls, 2); assert.equal(reply.body.error.code, 'planning_budget');
  assert.equal(done.workerBudget.observedCostUsd, 0);
  assert.equal(done.workerBudget.reservedUsd, 0.5);
});

for (const [reason, nativeBudget] of [
  ['requests', { maxRequests: 2, maxCostUsd: 25, reserveUsd: 0.25 }],
  ['spending', { maxRequests: 10, maxCostUsd: 0.5, reserveUsd: 0.25 }],
]) test(`two simultaneous delegations cannot share the last slot of the ${reason} budget`, async t => {
  const started = [], release = deferred(), bothStarted = deferred(); let replies, f;
  const agy = async ({ task }) => {
    started.push(task);
    // The first call only uses up the budget; the racers stay open so their runs would overlap.
    if (started.length === 1) return complete();
    if (started.length === 3) bothStarted.resolve();
    await release.promise;
    return complete();
  };
  agy.available = () => true;
  f = fixture(t, { runners: { agyWorker: agy }, options: { nativeBudget }, lead: async input => {
    const dispatch = task => f.tool(input.planningTools, 'worker_dispatch', { task, kind: 'inspect' });
    assert.equal((await dispatch('Leave one slot')).status, 200);
    const racers = [dispatch('Racer A'), dispatch('Racer B')];
    await Promise.race([...racers, bothStarted.promise]);
    release.resolve();
    replies = await Promise.all(racers);
    return { kind: 'ok', text: 'status' };
  } });
  const id = await f.new(); await f.send(id);
  const { workerBudget } = await f.idle(id);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 429]);
  assert.equal(replies.find(reply => reply.status === 429).body.error.code, 'planning_budget');
  assert.equal(started.length, 2, 'the refused call must never reach a worker');
  assert.equal(workerBudget.used, 2);
  assert.equal(workerBudget.reservedUsd, 0.5);
  assert.equal(workerBudget.reason, reason);
});

test('Plan inventory spans approved roots read-only and rejects unapproved paths', async t => {
  let f; const results = [];
  f = fixture(t, { lead: async input => {
    for (const target of [f.worktree, f.extra, f.root])
      results.push(await f.tool(input.planningTools, 'workspace_inspect', { path: target, depth: 1 }));
    const refusal = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Write', kind: 'implement' });
    assert.equal(refusal.status, 400);
    return { kind: 'ok', text: 'Inventory' };
  } });
  fs.mkdirSync(path.join(f.extra, 'repo'));
  const id = await f.new(); await f.send(id); await f.idle(id);
  assert.ok(results.slice(0, 2).every(r => r.status === 200 && !r.body.isError));
  assert.equal(results[2].body.isError, true);
  assert.deepEqual(fs.readdirSync(f.extra), ['repo']);
});

test('restart sanitizes job metadata, normalizes flash, and interrupts running work without replay', async t => {
  let calls = 0;
  const f = fixture(t, { lead: async () => { calls++; return { kind: 'ok', text: 'done' }; } });
  const id = await f.new();
  await f.chat.close();
  const state = f.state(), session = state.sessions.find(s => s.id === id);
  session.job = { id, kind: 'inspect', task: 'API_KEY=do-not-publish', mode: 'plan', provider: 'flash',
    state: 'running', attempts: [{ provider: 'flash', status: 'running', reason: 'API_KEY=hidden', env: { secret: 'secret' } }],
    extraSecret: 'not-public', recovery: 'API_KEY=hidden', worktree: 'attacker', started: true };
  fs.writeFileSync(path.join(f.config.stateRoot, 'cockpit-chat.json'), JSON.stringify(state));
  f.chat = createCockpitChat(f.config);
  await f.chat.store.flush();
  const loaded = await f.detail(id);
  assert.equal(calls, 0); assert.equal(loaded.job.state, 'interrupted');
  assert.equal(loaded.job.provider, 'deepseek'); assert.equal(loaded.job.attempts[0].status, 'interrupted');
  assert.equal(loaded.job.worktree, f.worktree);
  assert.doesNotMatch(JSON.stringify(loaded.job), /do-not-publish|not-public|hidden|"env"/);
});

test('native Plan to Build refreshes governing instructions and accepts explicit native lead editing', async t => {
  const received = [];
  const f = fixture(t, { lead: async input => {
    received.push(input); await input.onSession(ID); return { kind: 'ok', text: 'done' };
  } });
  const id = await f.new(); await f.send(id); await f.idle(id);
  assert.equal((await f.send(id, 'Build now', 'build', { allowEdits: true })).status, 202);
  await f.idle(id);
  assert.equal(received[1].nativeSessionId, undefined); assert.equal(received[1].mode, 'build');
});


for (const oldPolicy of ['native-v6.plan-orchestrator.parent.top', 'native-v7.native-agent.parent.top']) test(`${oldPolicy} is preserved until a user turn; mode changes refresh scoped instructions`, async t => {
  const received = [];
  const f = fixture(t, { lead: async input => {
    received.push(input); await input.onSession(ID); return { kind: 'ok', text: 'new result' };
  } });
  const id = await f.new();
  await f.send(id, 'Original intent'); await f.idle(id); await f.chat.close();
  const state = f.state(), stored = state.sessions.find(s => s.id === id);
  const oldId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  stored.nativeSessions.codex.id = oldId;
  stored.nativeSessions.codex.policy = oldPolicy;
  fs.writeFileSync(path.join(f.config.stateRoot, 'cockpit-chat.json'), JSON.stringify(state));
  // A fixture standing in for provider-owned history: the backend must never clean it up.
  const oldFile = path.join(f.root, 'legacy-native-transcript.json');
  fs.writeFileSync(oldFile, '{"history":"preserve"}');
  f.chat = createCockpitChat(f.config);
  assert.equal((await f.detail(id)).nativeSessions.codex.id, oldId);
  assert.equal(received.length, 1);
  await f.send(id, 'Continue explicitly', 'build'); const done = await f.idle(id);
  assert.equal(received.length, 2);
  assert.equal(received[1].nativeSessionId, undefined);
  assert.match(received[1].prompt, /Original intent/);
  assert.match(received[1].prompt, /Continue explicitly/);
  assert.equal(done.messages.at(-1).trajectory.at(-1).nativeCheckpoint.reason, 'policy_changed');
  assert.equal(fs.readFileSync(oldFile, 'utf8'), '{"history":"preserve"}');
  assert.equal(f.state().sessions.find(s => s.id === id).nativeSessions.codex.policy, 'native-v8.native-agent-build.parent.top');
  await f.send(id, 'Plan next', 'plan'); await f.idle(id);
  assert.equal(received[2].nativeSessionId, undefined, 'Build developer instructions cannot leak into Plan');
  await f.send(id, 'Continue planning', 'plan'); await f.idle(id);
  assert.equal(received[3].nativeSessionId, ID, 'same-mode instructions resume normally');
});

test('external control of a legacy handle is preserved across restart and refuses a user turn', async t => {
  let calls = 0;
  const f = fixture(t, { lead: async input => {
    calls++; await input.onSession(ID); return { kind: 'ok', text: 'done' };
  } });
  const id = await f.new(); await f.send(id); await f.idle(id); await f.chat.close();
  const state = f.state(), stored = state.sessions.find(s => s.id === id);
  stored.nativeControl = 'external';
  stored.nativeSessions.codex.policy = 'native-v6.plan-orchestrator.parent.top';
  fs.writeFileSync(path.join(f.config.stateRoot, 'cockpit-chat.json'), JSON.stringify(state));
  f.chat = createCockpitChat(f.config);
  const refused = await f.send(id, 'Do not reclaim', 'build');
  assert.equal(refused.status, 409); assert.equal(refused.body.error.code, 'native_external');
  assert.equal(calls, 1);
  assert.equal((await f.detail(id)).nativeControl, 'external');
  assert.equal(f.state().sessions.find(s => s.id === id).nativeSessions.codex.policy, 'native-v6.plan-orchestrator.parent.top');
});

test('Git guidance preserves exact process trust but applies read-only scope only to Plan and legacy', async t => {
  for (const executionProfile of ['native', 'legacy']) {
    const received = [];
    const f = fixture(t, { options: { executionProfile,
      gitContextFn: async ({ worktree }) => ({ env: {}, safeDirectories: [worktree] }) },
      lead: async input => { received.push(input); return { kind: 'ok', text: 'done' }; } });
    const id = await f.new();
    await f.send(id); await f.idle(id);
    await f.send(id, 'Build', 'build'); await f.idle(id);
    assert.match(received[0].prompt, /These cockpit tasks are read-only/);
    if (executionProfile === 'native') {
      assert.doesNotMatch(received[1].prompt, /These cockpit tasks are read-only/);
      assert.match(received[1].prompt, /Native Build permits user-authorized repository edits and tests/);
    } else assert.match(received[1].prompt, /These cockpit tasks are read-only/);
    for (const input of received) {
      assert.match(input.prompt, /process-scoped, never persistent/);
      assert.match(input.prompt, /one exact-path safe.directory/);
      assert.match(input.prompt, /never run\s+git config --global \/ --system \/ --local/);
    }
  }
});

test('native root beyond four calls still gives its read-only reviewer only three helpers', async t => {
  let f, reviewReply, overflow, parentOverflow;
  const helpers = [];
  const agy = async () => complete(); agy.available = () => true;
  f = fixture(t, { runners: { agyWorker: agy, flashInspect: async () => complete() },
    options: { runClaudeReview: async input => {
      assert.equal(input.planningTools.mode, 'review');
      for (let i = 0; i < 3; i++) helpers.push(await f.tool(input.planningTools, 'flash_inspect', { prompt: 'Check ' + i }));
      overflow = await f.tool(input.planningTools, 'flash_inspect', { prompt: 'Fifth review call' });
      const forbidden = await f.tool(input.planningTools, 'workspace_inspect', { path: f.worktree });
      assert.equal(forbidden.status, 400);
      return { status: 'completed', text: 'Review complete' };
    } }, lead: async input => {
      for (let i = 0; i < 5; i++)
        await f.tool(input.planningTools, 'worker_dispatch', { task: 'Inspect ' + i, kind: 'inspect' });
      reviewReply = await f.tool(input.planningTools, 'claude_review', { prompt: 'Audit supplied context' });
      parentOverflow = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Root continues', kind: 'inspect' });
      return { kind: 'ok', text: 'done' };
    } });
  const id = await f.new(); await f.send(id); const done = await f.idle(id);
  assert.equal(helpers.length, 3); assert.ok(helpers.every(r => r.status === 200 && !r.body.isError));
  assert.equal(overflow.status, 429);
  assert.equal(overflow.body.error.code, 'planning_budget');
  assert.equal(reviewReply.body.isError, undefined);
  assert.equal(parentOverflow.status, 200); assert.equal(parentOverflow.body.isError, undefined);
  assert.equal(done.workerBudget.state, 'active');
});

test('injected legacy root passes four helper calls without acquiring native execution permissions', async t => {
  let input, fifth, f;
  f = fixture(t, { options: { executionProfile: 'legacy' }, runners: { flashInspect: async () => complete() },
    lead: async props => {
      input = props;
      for (let i = 0; i < 5; i++) fifth = await f.tool(props.planningTools, 'flash_inspect', { prompt: 'Inspect ' + i });
      return { kind: 'ok', text: 'done' };
    } });
  const id = await f.new(); await f.send(id); await f.idle(id);
  assert.equal(input.executionPolicy, undefined);
  assert.equal(fifth.status, 200); assert.equal(fifth.body.isError, undefined);
});


test('worker factory loads operator policy for exactly this worktree before lazy readiness', async t => {
  const module = require('../src/workers/cockpit-agy-worker.cjs');
  const originalFactory = module.createAgyWorker, originalLoader = module.loadAgyWorkerPolicy;
  t.after(() => {
    module.createAgyWorker = originalFactory;
    if (originalLoader) module.loadAgyWorkerPolicy = originalLoader; else delete module.loadAgyWorkerPolicy;
  });
  let loaded, created, calls = 0, ready = false, f;
  module.loadAgyWorkerPolicy = (file, worktree) => { loaded = { file, worktree }; return { attested: true, worktree: 'ignored' }; };
  module.createAgyWorker = policy => {
    created = policy;
    const runner = async () => { calls++; return complete(); };
    runner.available = () => ready;
    runner.check = async () => { ready = true; };
    runner.writeCapable = false;
    return runner;
  };
  f = fixture(t, { options: { runners: { dsh: null, findCli: () => 'mock.exe' } },
    lead: async input => {
      await f.tool(input.planningTools, 'worker_dispatch', { task: 'Inspect policy integration', kind: 'inspect' });
      return { kind: 'ok', text: 'done' };
    } });
  assert.deepEqual(loaded, { file: undefined, worktree: f.worktree });
  assert.equal(created.attested, true);
  assert.equal(created.worktree, f.worktree);
  assert.deepEqual(created.researchRoots, [f.research]);
  const id = await f.new(); await f.send(id); await f.idle(id);
  assert.equal(calls, 1);
  assert.equal((await f.req('GET', BASE)).body.capabilities.agyCoding, false);
});


test('rejecting child and lead promises release all writer holds after actual settlement', async t => {
  let f, reply;
  const dsh = async () => { throw Error('mock child rejection'); };
  dsh.available = () => true; dsh.writeCapable = true;
  f = fixture(t, { runners: { dsh }, lead: async input => {
    reply = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Reject safely', kind: 'implement' });
    throw Error('mock lead rejection');
  } });
  const id = await f.new('build');
  assert.equal((await f.send(id, 'Build', 'build')).status, 202);
  await f.idle(id);
  assert.equal(reply.body.isError, true);
  assert.equal(f.chat.status().writerBusy, false);
  const other = await f.new('build');
  assert.equal((await f.send(other, 'Build independently', 'build')).status, 202);
  await f.idle(other);
  assert.equal(f.chat.status().writerBusy, false);
});


test('AGY billing retains native conversation identity and reported thinking counts exactly once', async t => {
  const records=[]; const agy=async()=>({status:'completed',text:'Inspected fixture',id:ID,model:'gemini-4-neon-medium',usage:{input:120,output:15,cached:40,total:135,thinking:7}});
  agy.available=()=>true; agy.writeCapable=false;
  let f; f=fixture(t,{runners:{agyWorker:agy},options:{onUsage:event=>records.push(event)},lead:async input=>{
    await f.tool(input.planningTools,'worker_dispatch',{kind:'inspect',task:'Inspect one fixture'});
    return {kind:'ok',text:'Review complete'};
  }});
  const id=await f.new();await f.send(id);await f.idle(id);
  const reported=records.filter(e=>e.provider==='agy');assert.equal(reported.length,1);
  assert.equal(reported[0].value.conversation_id,ID);assert.equal(reported[0].value.usage.thinking_tokens,7);
  assert.equal(reported[0].value.usage.input_tokens,120);assert.equal(reported[0].value.usage.total_tokens,135);
});


test('project scope persists across restart and worker dispatch selects the named worktree', async t => {
  let f, scope, workerInput, leadInput, calls = 0;
  const agy = async input => { calls++; workerInput = input; return complete('Verified assigned workspace'); };
  agy.available = () => true; agy.writeCapable = true;
  agy.preflight = async input => ({ available: true, writeCapable: input.mode === 'build' });
  f = fixture(t, { runners: { agyWorker: agy }, lead: async input => {
    leadInput = input; await input.onSession(ID);
    const wrong = await f.tool(input.planningTools, 'worker_dispatch', { task: 'wrong target', kind: 'implement', workspaceId: 'foreign' });
    assert.ok(wrong.status >= 400 || wrong.body.isError); assert.equal(calls, 0);
    const result = await f.tool(input.planningTools, 'worker_dispatch', { task: 'bounded test', kind: 'implement', workspaceId: scope.workspaces[1].id });
    assert.equal(result.body.isError, undefined);
    return { kind: 'ok', text: 'Workspace verified' };
  } });
  const root = fs.realpathSync.native(f.root), repo = path.join(root, 'source'), trees = path.join(root, 'trees');
  fs.mkdirSync(repo); fs.mkdirSync(trees);
  const exec = require('node:child_process').execFileSync;
  const git = (...args) => exec('git', ['-c', 'safe.directory=' + repo, '-C', repo, ...args], { windowsHide: true, stdio: 'pipe' });
  git('init', '-b', 'main'); git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','initial');
  const paths = ['one','two'].map(n => path.join(trees,n));
  for (let i=0;i<paths.length;i++) git('worktree','add','-b','codex/fixture'+i,paths[i],'main');
  const project = (await f.req('POST','/dashboard/api/chat/projects',{name:'Fixture project'})).body.project;
  const configured = await f.req('POST','/dashboard/api/chat/projects/'+project.id+'/access', {
    workspacePaths: paths, worktreeRoot: trees, cacheRoots: [], networkAccess: true });
  assert.equal(configured.status,200); scope=configured.body.execution;
  const id=await f.new('build');
  assert.equal((await f.req('PATCH',BASE+'/'+id,{projectId:project.id,workspaceId:scope.workspaces[0].id})).status,200);
  await f.restart();
  assert.equal((await f.send(id,'Implement in workspace two','build')).status,202);
  await f.idle(id);
  assert.equal(leadInput.worktree,paths[0]); assert.equal(workerInput.worktree,paths[1]);
  assert.deepEqual(leadInput.executionPolicy.writeRoots,paths);
  assert.deepEqual(workerInput.executionPolicy.writeRoots,[paths[1]]);
  assert.equal(workerInput.executionPolicy.revision,leadInput.executionPolicy.revision);
  const child = f.state().sessions.find(s=>s.parentSessionId===id);
  assert.equal(child.job.worktree,paths[1]);
  assert.match(f.state().sessions.find(s=>s.id===id).nativeSessions.codex.policy,/\.scope-[a-f0-9]{16}$/);
  assert.equal((await f.req('POST','/dashboard/api/chat/projects/'+project.id+'/access',{revoke:true})).status,200);
});

test('native sandbox preflight failure has an actionable fixed diagnostic without raw provider data', async t => {
 const f=fixture(t,{lead:async()=>({kind:'error',error:{code:'native_sandbox_unavailable',message:'secret raw detail'}})});
 const id=await f.new();await f.send(id);await f.idle(id);await f.chat.store.flush();
 const assistant=f.state().sessions.find(s=>s.id===id).messages.findLast(m=>m.role==='assistant');
 assert.match(assistant.content,/cannot enforce the configured project scope/);assert.doesNotMatch(JSON.stringify(assistant),/secret raw detail/);
});

test('a named frontier worker runs as a Plan-only child chat and reports back through worker_dispatch', async t => {
  const leafCalls = [];
  const claudeLeaf = async input => {
    leafCalls.push(input);
    if (input.onSession) await input.onSession('22222222-3333-4444-8555-666666666666');
    return { kind: 'ok', text: 'LEAF: the module exports three functions.', model: 'claude-fable-5-1' };
  };
  let reply, refused;
  const f = fixture(t, {
    options: { interactiveRunners: { codex: async input => {
      reply = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Inspect module exports', kind: 'inspect', worker: 'claude' });
      refused = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Patch it', kind: 'implement', worker: 'claude' });
      return { kind: 'ok', text: 'lead done' };
    }, claude: claudeLeaf } },
  });
  const id = await f.new('build');
  await f.send(id, 'Delegate an inspection to Claude', 'build');
  const root = await f.idle(id);
  assert.equal(root.messages.at(-1).content, 'lead done');
  // The leaf ran once, in Plan, through the Claude interactive adapter, with the assignment.
  assert.equal(leafCalls.length, 1);
  assert.equal(leafCalls[0].mode, 'plan');
  assert.match(leafCalls[0].prompt, /Inspect module exports/);
  assert.match(leafCalls[0].prompt, /read-only leaf worker/);
  // The orchestrator received the leaf's text, and the child chat is a persisted subagent session.
  assert.equal(reply.status, 200);
  assert.match(reply.body.text, /Worker claude · completed · child chat /);
  assert.match(reply.body.text, /LEAF: the module exports three functions\./);
  const childId = reply.body.text.match(/child chat ([0-9a-f-]{36})/)[1];
  const child = await f.detail(childId);
  assert.equal(child.relation, 'subagent');
  assert.equal(child.parentSessionId, id);
  assert.equal(child.messages.at(-1).content, 'LEAF: the module exports three functions.');
  // Implementation kinds are refused for frontier workers before anything runs.
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'planning_arguments_invalid');
  assert.equal(leafCalls.length, 1);
});

// worker_dispatch/dsh_implement with an explicit `worktree`: DSH is not pinned to one worktree per chat. These tests let the real cockpit-dsh.cjs auto-wire
// (no `runners.dsh` override), so the real synchronous worktree validation runs; an invalid target
// is refused before any process would be spawned, so no real dsh/python install is required.
function autoWiredFixture(t, { lead } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-dsh-worktree-'));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  const config = { stateRoot: path.join(root, 'state'), worktree, researchRoots: [],
    readRoots: [worktree], memory: false, authorize: () => true,
    executionProfile: 'native', planningBaseUrl: 'http://127.0.0.1:43210' + TOOL,
    runners: { agyWorker: null, findCli: name => ['codex'].includes(name) ? name + '.exe' : null },
    interactiveRunners: { codex: lead || (async () => ({ kind: 'ok', text: 'done' })) } };
  const f = { root, worktree, config, chat: createCockpitChat(config) };
  f.req = (method, route, body) => request(f.chat, method, route, body);
  f.tool = (seam, tool, args) => request(f.chat, 'POST', TOOL, { tool, arguments: args }, seam.token);
  f.new = async mode => (await f.req('POST', BASE, { mode: mode || 'plan' })).body.session.id;
  f.send = (id, text = 'Work', mode = 'plan', extra = {}) =>
    f.req('POST', BASE + '/' + id + '/turns', { text, mode, provider: 'codex', ...extra });
  f.detail = async id => (await f.req('GET', BASE + '/' + id)).body.session;
  f.idle = async id => { await until(async () => !(await f.detail(id)).activeTurn); return f.detail(id); };
  t.after(async () => { await f.chat.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('worker_dispatch refuses a relative or non-worktree explicit path before spawning anything, and omitting it is unaffected', async t => {
  let reply, missingDirReply, notLinkedReply;
  const notWorktree = path.join(os.tmpdir(), 'not-a-worktree-' + Date.now());
  fs.mkdirSync(notWorktree, { recursive: true });
  t.after(() => fs.rmSync(notWorktree, { recursive: true, force: true }));
  const f = autoWiredFixture(t, { lead: async input => {
    // No explicit worktree: falls back to the chat's own default, exactly as before this feature.
    reply = await f.tool(input.planningTools, 'worker_dispatch', { task: 'Implement a fix', kind: 'implement' });
    // A relative path is refused by the schema itself, before any worktree resolution runs.
    missingDirReply = await f.tool(input.planningTools, 'worker_dispatch',
      { task: 'Implement a fix', kind: 'implement', worktree: 'relative/dir' });
    // An absolute path to a real directory that is not an isolated linked worktree is refused by
    // the real cockpit-dsh.cjs validation, with no process ever spawned.
    notLinkedReply = await f.tool(input.planningTools, 'worker_dispatch',
      { task: 'Implement a fix', kind: 'implement', worktree: notWorktree });
    return { kind: 'ok', text: 'lead done' };
  } });
  const id = await f.new('build');
  await f.send(id, 'Delegate implementation work', 'build');
  await f.idle(id);
  assert.equal(reply.status, 200);
  assert.match(reply.body.text, /No suitable worker is ready|Worker /, 'the default-worktree path is unaffected and still answers normally');
  assert.equal(missingDirReply.status, 400);
  assert.equal(missingDirReply.body.error.code, 'planning_arguments_invalid');
  assert.equal(notLinkedReply.status, 200);
  assert.match(notLinkedReply.body.text, /Could not use that worktree/);
  assert.doesNotMatch(notLinkedReply.body.text, /Fatal|TypeError|undefined/);
});

test('dsh_implement refuses the same invalid explicit worktree cleanly, and an omitted one still uses the default worker', async t => {
  let omitted, badPath;
  const notWorktree = path.join(os.tmpdir(), 'not-a-worktree-' + Date.now());
  fs.mkdirSync(notWorktree, { recursive: true });
  t.after(() => fs.rmSync(notWorktree, { recursive: true, force: true }));
  const f = autoWiredFixture(t, { lead: async input => {
    omitted = await f.tool(input.planningTools, 'dsh_implement', { prompt: 'Fix the bug' });
    badPath = await f.tool(input.planningTools, 'dsh_implement', { prompt: 'Fix the bug', worktree: notWorktree });
    return { kind: 'ok', text: 'lead done' };
  } });
  const id = await f.new('build');
  await f.send(id, 'Please fix it', 'build');
  await f.idle(id);
  // The default worker never advertised a verified write capability in this fixture (its own
  // dump-config probe never resolves before the turn ends), so the pre-existing refusal fires --
  // proving the omitted-worktree path is untouched by this change.
  assert.equal(omitted.status, 200);
  assert.match(omitted.body.text, /not available with a verified write capability/);
  assert.equal(badPath.status, 200);
  assert.match(badPath.body.text, /Could not use that worktree/);
});

// A top-level chat with provider 'dsh' may name an explicit worktree too, the same as worker_dispatch/dsh_implement.
test('a top-level DSH turn accepts an explicit worktree, refuses an invalid one cleanly, and is unaffected when omitted', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-dsh-top-level-'));
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(worktree);
  const notWorktree = path.join(root, 'not-a-worktree');
  fs.mkdirSync(notWorktree);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { stateRoot: path.join(root, 'state'), worktree, researchRoots: [], readRoots: [worktree],
    memory: false, authorize: () => true, planningBaseUrl: 'http://127.0.0.1:43210' + TOOL,
    runners: { agyWorker: null, findCli: () => null } };
  const chat = createCockpitChat(config);
  t.after(() => chat.close());
  const send = (id, body) => request(chat, 'POST', BASE + '/' + id + '/turns', body);
  const newSession = async () => (await request(chat, 'POST', BASE, { mode: 'build' })).body.session.id;

  // Omitted: identical to today's behavior (no write-capable default runner in this fixture).
  const plainId = await newSession();
  const plain = await send(plainId, { text: 'go', provider: 'dsh', mode: 'build', allowEdits: true });
  assert.equal(plain.status, 409);
  assert.equal(plain.body.error.code, 'edits_unsupported');

  // A relative path is refused before any worktree resolution runs.
  const relId = await newSession();
  const relative = await send(relId, { text: 'go', provider: 'dsh', mode: 'plan', worktree: 'relative/dir' });
  assert.equal(relative.status, 400);
  assert.equal(relative.body.error.code, 'worktree_invalid');

  // An absolute path to a real directory that is not an isolated linked worktree is refused by the
  // real cockpit-dsh.cjs construction check, cleanly, with no process ever spawned.
  const badId = await newSession();
  const bad = await send(badId, { text: 'go', provider: 'dsh', mode: 'plan', worktree: notWorktree });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'worktree_invalid');
  assert.match(bad.body.error.message, /Could not use that worktree/);
});
