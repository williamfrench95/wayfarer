'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Reuse the existing offscreen DOM fixture without changing its file or
// registering its rich-message tests. Run the unmodified UI IIFE and intercept
// only its mocked responses/timers; no server, provider, or dependency needed.
const fixtureFile = path.join(__dirname, 'wayfarer.rich.test.cjs');
const fixtureSource = fs.readFileSync(fixtureFile, 'utf8');
function harness(workspace) {
  const model = { workspace };
  const timers = new Map();
  let nextTimer = 0;
  let bootPath;
  const sandbox = {
    __dirname, console, setTimeout, clearTimeout, setImmediate, AbortController,
    module: { exports: {} },
    require(id) {
      if (id === 'node:test') return { test() {} };
      if (id !== 'node:vm') return require(id);
      return {
        ...vm,
        runInContext(source, context, options) {
          const fetchFixture = context.fetch;
          context.fetch = async (url, init) => {
            if (String(url).includes('/sessions/') && bootPath === undefined) {
              bootPath = context.document.getElementById('wf-workspace-path')?.textContent;
            }
            const response = await fetchFixture(url, init);
            const payload = await response.json();
            const projects = [{ id: 'group-other', name: 'Different chat group' }];
            if (String(url).endsWith('/sessions')) {
              payload.workspace = model.workspace;
              payload.projects = projects;
            }
            if (String(url).endsWith('/projects')) payload.projects = projects;
            return { ...response, json: async () => payload };
          };
          context.setTimeout = (callback, delay) => {
            const id = ++nextTimer;
            timers.set(id, { callback, delay });
            return id;
          };
          context.clearTimeout = id => timers.delete(id);
          return vm.runInContext(source, context, options);
        }
      };
    }
  };
  vm.runInNewContext(fixtureSource + '\nmodule.exports = createHarness;', sandbox, { filename: fixtureFile });
  const ui = sandbox.module.exports();
  return Object.assign(ui, {
    bootPath: () => bootPath,
    async refresh(workspace) {
      model.workspace = workspace;
      const timer = [...timers.values()].find(item => item.delay === 10000);
      assert.ok(timer, 'session-list polling should be scheduled');
      timer.callback();
      await ui.settle();
    }
  });
}
const workspace = (kind, folder) => ({
  kind, path: folder, selection: 'launch', projectGroupsSelectWorkspace: false
});

test('workspace markup stays near the header, outside the scrolling transcript, without controls', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'bridge-ui', 'wayfarer.html'), 'utf8');
  const match = html.match(/<div class="wf-workspace"[\s\S]*?<\/div>/);
  assert.ok(match);
  assert.match(match[0], /\bhidden\b/);
  assert.match(match[0], />Working folder</);
  assert.match(match[0], /Chat groups do not change this folder\./);
  assert.doesNotMatch(match[0], /<(?:button|input|select|a)\b/);
  assert.ok(match.index > html.indexOf('class="wf-thread-head"'));
  assert.ok(match.index < html.indexOf('class="wf-thread"'));
});

for (const [kind, folder, name] of [
  ['backend', 'C:\\dev\\wayfarer', 'wayfarer'],
  ['project', '/projects/my music/', 'my music']
]) {
  test(kind + ' launch workspace renders at boot and survives chat-group selection', async () => {
    const ui = harness(workspace(kind, folder));
    await ui.ready();
    assert.equal(ui.bootPath(), folder);
    assert.equal(ui.el('wf-workspace').hidden, false);
    assert.equal(ui.el('wf-workspace-name').textContent, name);
    assert.equal(ui.el('wf-workspace-path').textContent, folder);
    const group = ui.el('wf-projects').children.find(item => item.textContent.includes('Different chat group'));
    assert.ok(group);
    group.click();
    assert.equal(ui.el('wf-workspace-path').textContent, folder);
    assert.equal(ui.el('wf-workspace').hidden, false);
    assert.ok(ui.requests.every(request => request.method === 'GET'));
  });
}

test('legacy and malformed workspace payloads stay hidden while chat boots normally', async () => {
  for (const value of [undefined, null, {}, { kind: 'project', path: 42 }, workspace('backend', '')]) {
    const ui = harness(value);
    await ui.ready();
    assert.equal(ui.el('wf-workspace').hidden, true);
    assert.equal(ui.el('wf-workspace-path').textContent, '');
    assert.equal(ui.el('wf-input').disabled, false);
    assert.ok(ui.requests.some(request => request.url.includes('/sessions/')));
  }
});

test('polls update the exact path as inert text and clear it when workspace is absent', async () => {
  const ui = harness(workspace('backend', 'C:\\dev\\wayfarer'));
  await ui.ready();
  const folder = '/projects/<img src=x onerror=alert(1)>&';
  await ui.refresh(workspace('project', folder));
  assert.equal(ui.el('wf-workspace').hidden, false);
  assert.equal(ui.el('wf-workspace-path').textContent, folder);
  assert.equal(ui.el('wf-workspace-name').textContent, '<img src=x onerror=alert(1)>&');
  assert.equal(ui.el('wf-workspace-path').children.length, 0);
  assert.equal(ui.el('wf-workspace-name').children.length, 0);
  await ui.refresh(undefined);
  assert.equal(ui.el('wf-workspace').hidden, true);
  assert.equal(ui.el('wf-workspace-path').textContent, '');
  assert.equal(ui.el('wf-workspace-name').textContent, '');
});
