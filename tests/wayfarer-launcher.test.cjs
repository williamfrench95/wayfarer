'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const REPO_ROOT = path.resolve(__dirname, '..');
const launcherPath = path.join(REPO_ROOT, 'wayfarer.cjs');
const { prepareOptions, start } = require('../wayfarer.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-launcher-'));
  t.after(() => {
    const absolute = path.resolve(root);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith('wayfarer-launcher-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const dir = name => { const p = path.join(root, name); fs.mkdirSync(p); return p; };
  return { root, dir, config: { installRoot: dir('install'), stateRoot: dir('state'), userHome: dir('home') } };
}
const canonical = p => {
  const real = fs.realpathSync.native(fs.realpathSync(p));
  return process.platform === 'win32' ? real.toLowerCase() : real;
};
function fakeBridge(error, sync = false) {
  const server = new EventEmitter();
  const calls = [];
  let stops = 0;
  server.listen = (port, host) => {
    calls.push({ port, host });
    if (error && sync) throw error;
    queueMicrotask(() => server.emit(error ? 'error' : 'listening', error));
  };
  server.address = () => ({ address: '127.0.0.1', port: 49123, family: 'IPv4' });
  return { server, calls, get stops() { return stops; }, stop() { stops++; } };
}

// Evaluate only the launcher with a supplied os.homedir/process. No actual home
// or authentication files are consulted, and production createBridge is forbidden.
function loadIsolated({ home, env = {}, argv = [], bridge, fsApi = fs } = {}) {
  const nativeRequire = createRequire(launcherPath);
  const module = { exports: {} };
  const output = [];
  const processFake = new EventEmitter();
  Object.assign(processFake, { env, argv: ['node', launcherPath, ...argv],
    stdout: { write: s => output.push(s) }, stderr: { write: s => output.push(s) } });
  function isolatedRequire(id) {
    if (id === 'node:fs') return fsApi;
    if (id === 'node:os') return { ...os, homedir: () => home };
    if (id === './src/bridge/selective-bridge.js') {
      assert.ok(bridge, 'production bridge must not load in this test');
      return { createBridge: options => { bridge.received = options; return bridge; } };
    }
    return nativeRequire(id);
  }
  const wrapper = vm.runInThisContext(`(function(require,module,exports,__dirname,process){\n${fs.readFileSync(launcherPath, 'utf8').replace(/^#![^\n]*\n/, '')}\n})`, { filename: launcherPath });
  wrapper(isolatedRequire, module, module.exports, REPO_ROOT, processFake);
  return { api: module.exports, output, processFake };
}

test('backend options use canonical boundary workspace, native home and isolated state', t => {
  const { config } = fixture(t);
  const options = prepareOptions(Object.freeze({ ...config }));
  const c = options.installationContext;
  assert.equal(c.kind, 'backend');
  assert.equal(c.workspace, canonical(config.installRoot));
  assert.equal(c.worktree, null);
  assert.equal(options.chatWorktree, c.workspace);
  assert.deepEqual(options.chatReadRoots, [c.workspace]);
  assert.deepEqual(options.chatProtectedRoots, [c.stateRoot]);
  assert.equal(options.chatInstallationContext, c);
  assert.equal(options.resourceStateRoot, canonical(config.stateRoot));
  assert.equal(options.resourceHome, canonical(config.userHome));
  assert.equal(options.cwd, c.installRoot);
  assert.equal(options.accountChecks, true);
  assert.equal(options.restartSupported, false);
  assert.equal(options.port, 4000);
  assert.equal(options.host, '127.0.0.1');
  assert.deepEqual(c.githubRepositories, []);
  assert.deepEqual(c.netlifySiteIds, []);
  assert.equal(options.ecosystemRoot, undefined);
  assert.match(options.adminToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readdirSync(config.installRoot), []);
  assert.deepEqual(fs.readdirSync(config.userHome), []);
  assert.deepEqual(fs.readdirSync(config.stateRoot), ['admin-token.txt', 'installation-context.json']);
});

test('explicit project and service scopes cannot be replaced by arbitrary bridge options', t => {
  const { config, dir } = fixture(t);
  const projectRoot = dir('project');
  const githubRepositories = Object.freeze(['Owner/Repo', 'owner/second']);
  const netlifySiteIds = Object.freeze(['site-one', 'Site-Two']);
  const o = prepareOptions({ ...config, projectRoot, githubRepositories, netlifySiteIds,
    restartSupported: true, chatReadRoots: [os.tmpdir()], chatProtectedRoots: [],
    chatWorktree: config.userHome, installationContext: {}, adminToken: 'injected' });
  assert.equal(o.chatWorktree, canonical(projectRoot));
  assert.deepEqual(o.chatReadRoots, [canonical(projectRoot)]);
  assert.deepEqual(o.chatProtectedRoots, [canonical(config.installRoot), canonical(config.stateRoot)]);
  assert.deepEqual(o.installationContext.githubRepositories, ['owner/repo', 'owner/second']);
  assert.deepEqual(o.installationContext.netlifySiteIds, netlifySiteIds);
  assert.equal(o.restartSupported, false);
  assert.notEqual(o.adminToken, 'injected');
});

test('token is created once and reused without overwriting bytes or modification time', t => {
  const { config } = fixture(t);
  const first = prepareOptions(config);
  const filename = path.join(config.stateRoot, 'admin-token.txt');
  const bytes = fs.readFileSync(filename);
  const mtime = fs.statSync(filename).mtimeMs;
  assert.equal(prepareOptions(config).adminToken, first.adminToken);
  assert.deepEqual(fs.readFileSync(filename), bytes);
  assert.equal(fs.statSync(filename).mtimeMs, mtime);
  if (process.platform !== 'win32') assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
});

test('tokens are independent for different selected state roots', t => {
  const { config, dir } = fixture(t);
  assert.notEqual(prepareOptions(config).adminToken, prepareOptions({ ...config, stateRoot: dir('second-state') }).adminToken);
});

test('missing state, overlapping roots and invalid ports fail before token creation', t => {
  const { config, root } = fixture(t);
  for (const stateRoot of [undefined, '', path.join(root, 'missing'), config.installRoot]) {
    assert.throws(() => prepareOptions({ ...config, stateRoot }));
  }
  assert.equal(fs.existsSync(path.join(root, 'missing')), false);
  assert.throws(() => prepareOptions({ ...config, projectRoot: config.stateRoot }));
  for (const port of [-1, 65536, 1.5, NaN, null, '', '12x', true, '1e3']) {
    assert.throws(() => prepareOptions({ ...config, port }), /port/);
  }
  assert.deepEqual(fs.readdirSync(config.stateRoot), []);
  assert.deepEqual(fs.readdirSync(config.installRoot), []);
});

test('service scope arrays are validated without coercion', t => {
  const { config } = fixture(t);
  for (const key of ['githubRepositories', 'netlifySiteIds']) {
    for (const value of ['abc', null, {}, [123]]) assert.throws(() => prepareOptions({ ...config, [key]: value }));
  }
  assert.deepEqual(fs.readdirSync(config.stateRoot), []);
});

test('existing empty token, directory and hardlink are refused without replacement', t => {
  const { config, root } = fixture(t);
  const token = path.join(config.stateRoot, 'admin-token.txt');
  prepareOptions(config);
  fs.writeFileSync(token, '');
  assert.throws(() => prepareOptions(config), /token/);
  assert.equal(fs.readFileSync(token, 'utf8'), '');
  fs.unlinkSync(token);
  fs.mkdirSync(token);
  assert.throws(() => prepareOptions(config), /regular/);
  fs.rmdirSync(token);
  const target = path.join(root, 'fixture-token');
  fs.writeFileSync(target, 'fixture-only-secret');
  fs.linkSync(target, token);
  assert.throws(() => prepareOptions(config), /regular/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'fixture-only-secret');
});

test('default native user home uses os.homedir without legacy inference or global mutation', t => {
  const { config, dir } = fixture(t);
  const legacy = dir('legacy-decoy');
  const env = Object.freeze({ SELECTIVE_BRIDGE_HOME: legacy, MISSION_CONTROL_REPO: legacy });
  const { api } = loadIsolated({ home: config.userHome, env });
  const { userHome, ...noHome } = config;
  assert.equal(api.prepareOptions(noHome).resourceHome, canonical(userHome));
  assert.throws(() => api.prepareOptions({ installRoot: config.installRoot }), /explicit --state-root/);
  assert.deepEqual(fs.readdirSync(legacy), []);
});

test('start forwards trusted options, binds once to loopback with port zero and preserves globals', async t => {
  const { config } = fixture(t);
  const beforeEnv = { ...process.env };
  const beforeCwd = process.cwd();
  const bridge = fakeBridge();
  let received;
  const result = await start({ ...config, port: 0 }, { createBridge: options => { received = options; return bridge; } });
  assert.equal(result.server, bridge.server);
  assert.equal(result.options, received);
  assert.equal(result.context, received.installationContext);
  assert.equal(received.accountChecks, true);
  assert.equal(received.cwd, canonical(config.installRoot));
  assert.deepEqual(bridge.calls, [{ port: 0, host: '127.0.0.1' }]);
  assert.equal(bridge.stops, 0);
  assert.equal(bridge.server.listenerCount('error'), 0);
  assert.equal(bridge.server.listenerCount('listening'), 0);
  assert.equal(process.cwd(), beforeCwd);
  assert.deepEqual({ ...process.env }, beforeEnv);
});

for (const sync of [false, true]) {
  test(`EADDRINUSE ${sync ? 'throw' : 'event'} rejects without retry and stops only the new bridge`, async t => {
    const { config } = fixture(t);
    const error = Object.assign(new Error('address in use'), { code: 'EADDRINUSE' });
    const bridge = fakeBridge(error, sync);
    await assert.rejects(start(config, { createBridge: () => bridge }), e => e === error);
    assert.deepEqual(bridge.calls, [{ port: 4000, host: '127.0.0.1' }]);
    assert.equal(bridge.stops, 1);
    assert.equal(bridge.server.listenerCount('listening'), 0);
    assert.equal(bridge.server.listenerCount('error'), 0);
  });
}

test('explicit offline account-check option is forwarded but never implied by environment', t => {
  const { config } = fixture(t);
  assert.equal(prepareOptions({ ...config, accountChecks: false }).accountChecks, false);
  assert.throws(() => prepareOptions({ ...config, accountChecks: 'false' }), /accountChecks/);
});

test('CLI parser forwards repeatable scope flags and defaults installation to launcher directory', async t => {
  const { config, dir } = fixture(t);
  const bridge = fakeBridge();
  const isolated = loadIsolated({ home: config.userHome, bridge });
  const project = dir('cli-project');
  await isolated.api.main(['--state-root', config.stateRoot, '--project-root', project,
    '--github-repository', 'owner/one', '--github-repository', 'owner/two',
    '--netlify-site', 'site-one', '--netlify-site', 'site-two', '--port', '0']);
  assert.equal(bridge.received.installationContext.installRoot, canonical(REPO_ROOT));
  assert.equal(bridge.received.resourceHome, canonical(config.userHome));
  assert.deepEqual(bridge.received.installationContext.githubRepositories, ['owner/one', 'owner/two']);
  assert.deepEqual(bridge.received.installationContext.netlifySiteIds, ['site-one', 'site-two']);
  assert.deepEqual(bridge.calls, [{ port: 0, host: '127.0.0.1' }]);
  assert.match(isolated.output.join(''), /127\.0\.0\.1:49123/);
  assert.ok(!isolated.output.join('').includes(bridge.received.adminToken));
  isolated.processFake.emit('SIGTERM');
  assert.equal(bridge.stops, 1);
  assert.equal(isolated.processFake.listenerCount('SIGINT'), 0);
});

test('CLI help and malformed arguments never load a production bridge', async t => {
  const { config } = fixture(t);
  const { api, output } = loadIsolated({ home: config.userHome });
  await api.main(['--help']);
  assert.match(output.join(''), /--state-root/);
  for (const args of [[], ['--state-root'], ['--unknown'], ['positional'], ['--port', 'wrong', '--state-root', config.stateRoot]]) {
    await assert.rejects(api.main(args));
  }
  assert.deepEqual(fs.readdirSync(config.stateRoot), []);
});

test('executable CLI reports errors and does not infer legacy state from a different cwd', t => {
  const { config } = fixture(t);
  const result = spawnSync(process.execPath, [launcherPath], { encoding: 'utf8', cwd: config.userHome,
    windowsHide: true, timeout: 5000, env: { ...process.env, SELECTIVE_BRIDGE_HOME: config.stateRoot, MISSION_CONTROL_REPO: config.installRoot } });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /explicit --state-root/);
  assert.deepEqual(fs.readdirSync(config.stateRoot), []);
});


const bindingFile = config => path.join(config.stateRoot, 'installation-context.json');
const readBinding = config => JSON.parse(fs.readFileSync(bindingFile(config), 'utf8'));

test('fresh state gets schema 1 canonical binding with normalized set scopes', t => {
  const { config, dir } = fixture(t);
  const selected = { ...config, projectRoot: dir('project'),
    githubRepositories: ['Zed/Repo', 'Owner/Repo', 'OWNER/REPO'],
    netlifySiteIds: ['site-z', 'Site-A', 'site-z'] };
  const first = prepareOptions(selected);
  assert.deepEqual(readBinding(config), {
    schema: 1, userHome: canonical(config.userHome), installRoot: canonical(config.installRoot), workspace: canonical(selected.projectRoot),
    kind: 'project', githubRepositories: ['owner/repo', 'zed/repo'], netlifySiteIds: ['Site-A', 'site-z'],
  });
  const bytes = fs.readFileSync(bindingFile(config));
  const mtime = fs.statSync(bindingFile(config)).mtimeMs;
  const next = prepareOptions({ ...selected, githubRepositories: ['owner/repo', 'zed/repo'],
    netlifySiteIds: ['Site-A', 'site-z'], port: 0 });
  assert.equal(first.adminToken, next.adminToken);
  assert.deepEqual(fs.readFileSync(bindingFile(config)), bytes);
  assert.equal(fs.statSync(bindingFile(config)).mtimeMs, mtime);
  if (process.platform !== 'win32') assert.equal(fs.statSync(bindingFile(config)).mode & 0o777, 0o600);
});

test('unbound runtime state including conversations and tokens is refused unchanged', t => {
  const { config, dir } = fixture(t);
  for (const name of ['cockpit-chat.json', 'admin-token.txt', 'native-session.json']) {
    const stateRoot = dir(`unbound-${name}`);
    const filename = path.join(stateRoot, name);
    const bytes = '{"nativeHandle":"fixture-only","messages":[]}';
    fs.writeFileSync(filename, bytes);
    assert.throws(() => prepareOptions({ ...config, stateRoot }), /fresh|unbound/i);
    assert.equal(fs.readFileSync(filename, 'utf8'), bytes);
    assert.deepEqual(fs.readdirSync(stateRoot), [name]);
  }
});

test('binding mismatches refuse before token creation and preserve conversations', t => {
  const { config, dir } = fixture(t);
  const projectRoot = dir('project-a');
  const otherProject = dir('project-b');
  const otherInstall = dir('other-install');
  const selected = { ...config, projectRoot, githubRepositories: ['owner/repo'], netlifySiteIds: ['Site'] };
  prepareOptions(selected);
  fs.unlinkSync(path.join(config.stateRoot, 'admin-token.txt'));
  const chat = path.join(config.stateRoot, 'cockpit-chat.json');
  const content = '{"nativeHandle":"fixture-only","messages":["keep"]}';
  fs.writeFileSync(chat, content);
  const bytes = fs.readFileSync(bindingFile(config));
  for (const change of [{ projectRoot: otherProject }, { projectRoot: undefined },
    { installRoot: otherInstall }, { userHome: dir('other-home') }, { githubRepositories: [] },
    { githubRepositories: ['owner/repo', 'owner/extra'] }, { netlifySiteIds: ['site'] }]) {
    assert.throws(() => prepareOptions({ ...selected, ...change }), /binding.*mismatch/i);
    assert.equal(fs.existsSync(path.join(config.stateRoot, 'admin-token.txt')), false);
    assert.deepEqual(fs.readFileSync(bindingFile(config)), bytes);
    assert.equal(fs.readFileSync(chat, 'utf8'), content);
  }
  assert.match(prepareOptions(selected).adminToken, /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(chat, 'utf8'), content);
});

test('backend binding prevents later project selection in the same state', t => {
  const { config, dir } = fixture(t);
  const first = prepareOptions(config);
  assert.equal(readBinding(config).workspace, canonical(config.installRoot));
  assert.equal(readBinding(config).kind, 'backend');
  assert.throws(() => prepareOptions({ ...config, projectRoot: dir('project') }), /binding.*mismatch/i);
  assert.equal(fs.readFileSync(path.join(config.stateRoot, 'admin-token.txt'), 'utf8').trim(), first.adminToken);
});

test('malformed, unsupported or nonexact binding is never replaced or followed by token creation', t => {
  const { config } = fixture(t);
  prepareOptions(config);
  const original = readBinding(config);
  fs.unlinkSync(path.join(config.stateRoot, 'admin-token.txt'));
  for (const value of ['', '{', 'null', '[]', JSON.stringify({ ...original, schema: 2 }),
    JSON.stringify({ ...original, extra: true }), JSON.stringify({ ...original, workspace: null }),
    JSON.stringify({ ...original, githubRepositories: 'owner/repo' }), ' '.repeat(65537)]) {
    fs.writeFileSync(bindingFile(config), value);
    assert.throws(() => prepareOptions(config), /installation-context|binding/i);
    assert.equal(fs.readFileSync(bindingFile(config), 'utf8'), value);
    assert.equal(fs.existsSync(path.join(config.stateRoot, 'admin-token.txt')), false);
  }
});

test('binding directory and hardlink are refused without altering their targets', t => {
  const { config, root } = fixture(t);
  const filename = bindingFile(config);
  fs.mkdirSync(filename);
  assert.throws(() => prepareOptions(config), /regular/);
  fs.rmdirSync(filename);
  const target = path.join(root, 'binding-target');
  fs.writeFileSync(target, '{}');
  fs.linkSync(target, filename);
  assert.throws(() => prepareOptions(config), /regular/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{}');
  assert.equal(fs.existsSync(path.join(config.stateRoot, 'admin-token.txt')), false);
});

test('state junction into installation or project code is rejected before writes', t => {
  const { config, dir, root } = fixture(t);
  const projectRoot = dir('project');
  for (const [name, target] of [['install-link', config.installRoot], ['project-link', projectRoot]]) {
    const link = path.join(root, name);
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => prepareOptions({ ...config, projectRoot, stateRoot: link }), /overlap/);
    assert.deepEqual(fs.readdirSync(target), []);
  }
});

test('canonical state and project aliases reuse exact binding without replacing it', t => {
  const { config, dir, root } = fixture(t);
  const projectRoot = dir('project');
  const first = prepareOptions({ ...config, projectRoot });
  const projectAlias = path.join(root, 'project-alias');
  const stateAlias = path.join(root, 'state-alias');
  for (const [target, link] of [[projectRoot, projectAlias], [config.stateRoot, stateAlias]]) {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  assert.equal(prepareOptions({ ...config, stateRoot: stateAlias, projectRoot: projectAlias }).adminToken, first.adminToken);
});

test('CLI project switch refuses before bridge creation while a fresh state permits selection', async t => {
  const { config, dir } = fixture(t);
  const projectA = dir('project-a');
  const projectB = dir('project-b');
  const bridge = fakeBridge();
  const first = loadIsolated({ home: config.userHome, bridge });
  await first.api.main(['--state-root', config.stateRoot, '--project-root', projectA]);
  first.processFake.emit('SIGTERM');
  const bytes = fs.readFileSync(bindingFile(config));
  const next = loadIsolated({ home: config.userHome });
  await assert.rejects(next.api.main(['--state-root', config.stateRoot, '--project-root', projectB]), /binding.*mismatch/i);
  assert.deepEqual(fs.readFileSync(bindingFile(config)), bytes);
  const freshBridge = fakeBridge();
  const fresh = loadIsolated({ home: config.userHome, bridge: freshBridge });
  await fresh.api.main(['--state-root', dir('new-state'), '--project-root', projectB]);
  assert.equal(freshBridge.received.chatWorktree, canonical(projectB));
  fresh.processFake.emit('SIGTERM');
});

test('trusted context reaches bridge and scope assertions reject forged or backend write contexts', async t => {
  const { config } = fixture(t);
  const { assertServiceScope } = require('../src/bridge/wayfarer-boundary.cjs');
  await start({ ...config, githubRepositories: ['owner/repo'], chatInstallationContext: {}, chatProtectedRoots: [] }, {
    createBridge(options) {
      const c = options.chatInstallationContext;
      assert.equal(c, options.installationContext);
      assert.equal(options.chatProtectedRoots, c.protectedRoots);
      assert.equal(options.chatWorktree, c.workspace);
      assert.ok(Object.isFrozen(c));
      assert.ok(Object.isFrozen(options.chatProtectedRoots));
      assert.equal(assertServiceScope(c, { service: 'github', repository: 'owner/repo', write: false }), true);
      assert.throws(() => assertServiceScope(c, { service: 'github', repository: 'owner/repo' }), /backend/);
      assert.throws(() => assertServiceScope({ ...c }, { service: 'github', repository: 'owner/repo', write: false }), /context/);
      return fakeBridge();
    },
  });
});


test('binding symlink is refused before token access even when it targets valid JSON', t => {
  const { config } = fixture(t);
  prepareOptions(config);
  const binding = canonical(bindingFile(config));
  let tokenAccess = false;
  const { api } = loadIsolated({ home: config.userHome, fsApi: { ...fs,
    lstatSync(filename, options) {
      const stat = fs.lstatSync(filename, options);
      // Deterministic file-symlink metadata, also on hosts without symlink privileges.
      if (canonical(filename) === binding) stat.isSymbolicLink = () => true;
      return stat;
    },
    openSync(filename, ...args) {
      if (path.basename(filename) === 'admin-token.txt') tokenAccess = true;
      return fs.openSync(filename, ...args);
    },
  } });
  assert.throws(() => api.prepareOptions(config), /installation-context.*regular/);
  assert.equal(tokenAccess, false);
});

for (const replacement of ['descriptor', 'symlink', 'hardlink']) {
  test(`binding ${replacement} replacement at open is refused before token writes`, t => {
    const { config } = fixture(t);
    prepareOptions(config);
    fs.unlinkSync(path.join(config.stateRoot, 'admin-token.txt'));
    let opened = false;
    const { api } = loadIsolated({ home: config.userHome, fsApi: { ...fs,
      openSync(filename, ...args) {
        const fd = fs.openSync(filename, ...args);
        if (path.basename(filename) === 'installation-context.json') opened = true;
        return fd;
      },
      fstatSync(fd, options) {
        const stat = fs.fstatSync(fd, options);
        if (opened && replacement === 'descriptor') {
          const replaced = 2n ** 60n + 1n;
          stat.ino = options?.bigint ? replaced : Number(replaced);
        }
        return stat;
      },
      lstatSync(filename, options) {
        const stat = fs.lstatSync(filename, options);
        if (replacement === 'descriptor') {
          // Adjacent large file identities collapse to the same Number.
          const original = 2n ** 60n;
          stat.ino = options?.bigint ? original : Number(original);
        }
        if (opened && path.basename(filename) === 'installation-context.json') {
          if (replacement === 'symlink') stat.isSymbolicLink = () => true;
          if (replacement === 'hardlink') stat.nlink = options?.bigint ? 2n : 2;
        }
        return stat;
      },
    } });
    assert.throws(() => api.prepareOptions(config), /installation-context.*changed/);
    assert.equal(fs.existsSync(path.join(config.stateRoot, 'admin-token.txt')), false);
  });
}

for (const matching of [true, false]) {
  test(`exclusive binding creation ${matching ? 'reuses an exact' : 'refuses a different'} concurrent winner`, t => {
    const { config } = fixture(t);
    const expected = { schema: 1, userHome: canonical(config.userHome), installRoot: canonical(config.installRoot),
      workspace: matching ? canonical(config.installRoot) : 'different-workspace',
      kind: 'backend', githubRepositories: [], netlifySiteIds: [] };
    const winnerBytes = JSON.stringify(expected);
    let competed = false;
    const { api } = loadIsolated({ home: config.userHome, fsApi: { ...fs,
      openSync(filename, flags, ...args) {
        if (path.basename(filename) === 'installation-context.json' && flags === 'wx') {
          assert.equal(competed, false);
          competed = true;
          fs.writeFileSync(filename, winnerBytes, { flag: 'wx' });
        }
        return fs.openSync(filename, flags, ...args);
      },
    } });
    if (matching) assert.match(api.prepareOptions(config).adminToken, /^[a-f0-9]{64}$/);
    else {
      assert.throws(() => api.prepareOptions(config), /binding.*mismatch/i);
      assert.equal(fs.existsSync(path.join(config.stateRoot, 'admin-token.txt')), false);
    }
    assert.equal(competed, true);
    assert.equal(fs.readFileSync(bindingFile(config), 'utf8'), winnerBytes);
  });
}


test('binding without userHome cannot silently adopt a native identity', t => {
  const { config } = fixture(t);
  prepareOptions(config);
  const legacy = readBinding(config);
  delete legacy.userHome;
  const bytes = JSON.stringify(legacy);
  fs.writeFileSync(bindingFile(config), bytes);
  fs.unlinkSync(path.join(config.stateRoot, 'admin-token.txt'));
  assert.throws(() => prepareOptions(config), /binding.*mismatch/i);
  assert.equal(fs.readFileSync(bindingFile(config), 'utf8'), bytes);
  assert.equal(fs.existsSync(path.join(config.stateRoot, 'admin-token.txt')), false);
});
