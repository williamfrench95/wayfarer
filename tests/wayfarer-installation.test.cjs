'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { prepareOptions } = require('../wayfarer.cjs');
const { createBridge } = require('../src/bridge/selective-bridge.js');
const { createCockpitChat } = require('../src/chat/cockpit-chat.cjs');
const BASE = '/dashboard/api/chat';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-installation-'));
  for (const name of ['state', 'home', 'Atlas']) fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(path.join(root, 'Atlas', 'preserved.txt'), 'unchanged');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, state: path.join(root, 'state'), home: path.join(root, 'home'), project: path.join(root, 'Atlas') };
}
async function call(chat, method, route, body) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
    { method, headers: {} });
  const res = { writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
  await chat.handle(req, res, new URL('http://127.0.0.1' + BASE + route), {});
  return res;
}

test('standalone boots with a fixture home and no Atlas checkout dependency', async t => {
  const f = fixture(t);
  const options = prepareOptions({ stateRoot: f.state, userHome: f.home, port: 0, accountChecks: false });
  assert.equal(path.relative(options.chatWorktree, fs.realpathSync(path.resolve(__dirname, '..'))), '');
  const bridge = createBridge({ ...options, chatMemory: false, chatRunners: { dsh: null, findCli: () => null },
    chatInteractiveRunners: {}, keys: {}, authenticate: () => false, log: () => {} });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  t.after(async () => { const closed = once(bridge.server, 'close'); bridge.stop(); bridge.server.closeAllConnections(); await closed; });
  const url = 'http://127.0.0.1:' + bridge.server.address().port;
  const page = await fetch(url + '/dashboard');
  assert.equal(page.status, 200);
  const nonce = (await page.text()).match(/name="dashboard-token" content="([^"]+)"/)[1];
  const response = await fetch(url + BASE + '/sessions', { headers: { 'x-dashboard-token': nonce } });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.workspace.kind, 'backend');
  assert.equal(data.workspace.path, options.chatWorktree);
  assert.equal(data.workspace.projectGroupsSelectWorkspace, true);
  assert.equal(fs.readFileSync(path.join(f.project, 'preserved.txt'), 'utf8'), 'unchanged');
  const collector = require('../src/telemetry/resource-worker.cjs');
  // Every loaded local source module comes from this installation. Native
  // authentication/providercalls are disabled and all mutable state is fixture-owned.
  for (const filename of Object.keys(require.cache)) {
    assert.ok(path.relative(path.resolve(__dirname, '..'), filename).split(path.sep)[0] !== '..', filename);
  }
  assert.ok(collector);
});

test('unconfigured chat labels grant no Build access while Plan can inspect the launch workspace', async t => {
  const f = fixture(t);
  const options = prepareOptions({ stateRoot: f.state, userHome: f.home, projectRoot: f.project, accountChecks: false });
  const seen = [];
  const chat = createCockpitChat({ stateRoot: options.resourceStateRoot, worktree: options.chatWorktree,
    installationContext: options.chatInstallationContext, protectedRoots: options.chatProtectedRoots,
    readRoots: options.chatReadRoots, executionProfile: 'native', authorize: () => true, memory: false,
    gitContextFn: async () => ({ available: false }),
    runners: { dsh: null, findCli: provider => provider === 'codex' ? 'fixture-codex' : null },
    interactiveRunners: { codex: async args => { seen.push(args); return { status: 'completed', text: 'fixture answer', model: args.model }; } } });
  t.after(() => chat.close());
  const group = (await call(chat, 'POST', '/projects', { name: 'Another chat group' })).body.project;
  const created = await call(chat, 'POST', '/sessions', { mode: 'build', projectId: group.id });
  const id = created.body.session.id;
  const refused = await call(chat, 'POST', `/sessions/${id}/turns`, { text: 'Build', provider: 'codex', mode: 'build' });
  assert.equal(refused.status, 409); assert.equal(refused.body.error.code, 'project_access_required');
  assert.equal(seen.length, 0);
  const result = await call(chat, 'POST', `/sessions/${id}/turns`, { text: 'Inspect this fixture', provider: 'codex', model: 'gpt-6-astra', mode: 'plan' });
  assert.equal(result.status, 202, JSON.stringify(result.body));
  for (let i = 0; i < 300; i++) {
    const detail = await call(chat, 'GET', `/sessions/${id}`);
    if (!detail.body.session.activeTurn) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].worktree, options.chatWorktree);
  assert.ok(seen[0].gitEnv, 'discovery failure still supplies a sanitized child environment');
  assert.equal(seen[0].gitEnv.GIT_DIR, undefined);
  assert.equal(seen[0].gitEnv.HOME, options.installationContext.userHome);
  assert.deepEqual(seen[0].executionPolicy.writeRoots, [options.chatWorktree]);
  assert.ok(seen[0].executionPolicy.protectedRoots.includes(options.installationContext.installRoot));
  const listed = (await call(chat, 'GET', '/sessions')).body;
  assert.equal(listed.workspace.path, options.chatWorktree);
  assert.equal(listed.workspace.projectGroupsSelectWorkspace, true);
});

test('the standalone launcher raises the proxy body cap so a long Codex thread with screenshots is not refused', async t => {
  const { createBridge } = require('../src/bridge/selective-bridge.js');
  const f = fixture(t);
  const options = prepareOptions({ stateRoot: f.state, userHome: f.home, port: 0, accountChecks: false });
  assert.equal(options.bodyLimit, 256 * 1024 * 1024);
  assert.equal(prepareOptions({ stateRoot: f.state, userHome: f.home, port: 0, accountChecks: false, bodyLimitBytes: 64 * 1024 * 1024 }).bodyLimit, 64 * 1024 * 1024);
  assert.throws(() => prepareOptions({ stateRoot: f.state, userHome: f.home, port: 0, accountChecks: false, bodyLimitBytes: 10 }), /bodyLimitBytes/);
  // A 40 MiB request (over the old 32 MiB cap) reaches the upstream instead of a 413.
  const http = require('node:http');
  let upstreamBytes = 0;
  const upstream = http.createServer((req, res) => { req.on('data', chunk => { upstreamBytes += chunk.length; }); req.on('end', () => res.end('{}')); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const target = 'http://127.0.0.1:' + upstream.address().port;
  const bridge = createBridge({ ...options, chatMemory: false, chatRunners: { dsh: null, findCli: () => null }, chatInteractiveRunners: {},
    keys: {}, targets: { openai: target, deepseek: target }, authenticate: auth => auth === 'Bearer test', log: () => {} });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  t.after(async () => { const closed = once(bridge.server, 'close'); bridge.stop(); bridge.server.closeAllConnections(); upstream.close(); upstream.closeAllConnections(); await closed; });
  const url = 'http://127.0.0.1:' + bridge.server.address().port;
  const big = JSON.stringify({ model: 'gpt-6-astra', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(40 * 1024 * 1024) }] }] });
  const response = await fetch(url + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' }, body: big });
  assert.equal(response.status, 200);
  assert.ok(upstreamBytes > 40 * 1024 * 1024, 'the large body was forwarded');
});

test('the work map lists the workspace worktrees when only the launcher names the root', async t => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-C', f.project, ...args], { windowsHide: true, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'fixture');
  git('worktree', 'add', '-b', 'feature', path.join(f.root, 'feature-worktree'));
  const options = prepareOptions({ stateRoot: f.state, userHome: f.home, projectRoot: f.project, port: 0, accountChecks: false });
  assert.equal(options.ecosystemRoot, undefined, 'a standalone install has no ecosystem root');
  const bridge = createBridge({ ...options, chatMemory: false, chatRunners: { dsh: null, findCli: () => null },
    chatInteractiveRunners: {}, keys: {}, authenticate: () => false, log: () => {} });
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  t.after(async () => { const closed = once(bridge.server, 'close'); bridge.stop(); bridge.server.closeAllConnections(); await closed; });

  const deadline = Date.now() + 15000;
  let worktrees = [];
  while (worktrees.length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    worktrees = bridge.dashboard.snapshot().topology.worktrees;
  }
  assert.deepEqual(worktrees.map(entry => entry.branch).sort(), ['feature', 'main']);
  assert.deepEqual(bridge.dashboard.snapshot().topology.errors, []);
});
