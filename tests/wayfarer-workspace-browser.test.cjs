'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const assets = path.join(__dirname, '..', 'bridge-ui');
const html = fs.readFileSync(path.join(assets, 'wayfarer.html'), 'utf8').replaceAll('__NONCE__', 'a'.repeat(64));
const session = {
  id: '11111111-2222-4333-8444-555555555555', title: 'Fixture conversation', mode: 'plan',
  messages: Array.from({ length: 50 }, (_, index) => ({
    id: 'message-' + index, role: index % 2 ? 'assistant' : 'user',
    content: 'Fixture message ' + index + '\n\nEnough conversation history to scroll.',
    createdAt: 1700000000000 + index
  }))
};
const projects = [{ id: 'group-other', name: 'Different chat group' }];
const workspace = (kind, folder) => ({
  kind, path: folder, selection: 'launch', projectGroupsSelectWorkspace: false
});

test('workspace indicator in Chromium with every request mocked', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  async function fixture(descriptor, viewport, theme) {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    t.after(() => context.close());
    const model = { workspace: descriptor };
    const unexpected = [];
    const errors = [];
    // The reserved .test origin never reaches a server. No request continues
    // to the network; unknown routes and all writes are aborted and fail.
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== 'http://wayfarer.test' || request.method() !== 'GET') {
        unexpected.push(request.method() + ' ' + url.href);
        return route.abort();
      }
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      const asset = /^\/dashboard\/assets\/([\w.-]+\.(?:js|css|ttf))$/.exec(url.pathname);
      if (asset) {
        const types = { js: 'application/javascript', css: 'text/css', ttf: 'font/ttf' };
        return route.fulfill({
          contentType: types[asset[1].split('.').pop()],
          body: fs.readFileSync(path.join(assets, asset[1]))
        });
      }
      if (url.pathname === '/dashboard/api/chat/sessions') {
        return route.fulfill({ json: { sessions: [session], projects, capabilities: { codex: true }, ...model } });
      }
      if (url.pathname === '/dashboard/api/chat/projects') return route.fulfill({ json: { projects } });
      if (url.pathname === '/dashboard/api/chat/sessions/' + session.id + '/children') {
        return route.fulfill({ json: { children: [] } });
      }
      if (url.pathname === '/dashboard/api/chat/sessions/' + session.id) {
        return route.fulfill({ json: { session, pendingInteractions: [], interactions: [], partialText: '' } });
      }
      unexpected.push(url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(value => localStorage.setItem('wayfarer.theme.v1', value), theme);
    await page.clock.install();
    await page.goto('http://wayfarer.test/');
    await page.locator('#wf-thread .wf-msg').first().waitFor();
    return { page, model, unexpected, errors };
  }

  for (const [label, descriptor, viewport, theme] of [
    ['desktop backend', workspace('backend', 'C:\\dev\\wayfarer'), { width: 1440, height: 900 }, 'light'],
    ['mobile project', workspace('project', '/projects/my music/'), { width: 390, height: 844 }, 'dark']
  ]) {
    await t.test(label + ': visible, persistent, safe, and independent of chat groups', async () => {
      const { page, model, unexpected, errors } = await fixture(descriptor, viewport, theme);
      const indicator = page.getByRole('group', { name: 'Working folder', exact: true });
      await indicator.waitFor({ state: 'visible' });
      assert.match(await indicator.innerText(), /Chat groups do not change this folder\./);
      assert.equal(await page.locator('#wf-workspace-path').innerText(), descriptor.path);
      assert.equal(await page.locator('#wf-workspace-name').innerText(), descriptor.kind === 'backend' ? 'wayfarer' : 'my music');
      assert.equal(await indicator.locator('button,input,select,a').count(), 0);

      await page.locator('#wf-thread').evaluate(element => { element.scrollTop = 0; });
      const group = page.getByRole('button', { name: /Different chat group/ });
      const groupBounds = await group.boundingBox();
      if (!groupBounds || groupBounds.x < 0 || groupBounds.x + groupBounds.width > viewport.width) {
        await page.locator('#wf-side-toggle').click();
      }
      await group.click();
      assert.equal(await group.getAttribute('aria-pressed'), 'true');
      await page.locator('#wf-side-toggle').click();
      assert.equal(await page.locator('#wf-workspace-path').innerText(), descriptor.path);
      const bounds = await indicator.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0);
      assert.ok(bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

      // Drive the real list poll without waiting ten seconds or exposing UI
      // internals. Markup in a path must remain literal, including on mobile.
      const literalPath = '/projects/<img src=x onerror=alert(1)>&/' + 'long-folder-'.repeat(8);
      model.workspace = workspace('project', literalPath);
      await page.clock.fastForward(10100);
      await page.waitForFunction(value => document.getElementById('wf-workspace-path').textContent === value, literalPath);
      assert.equal(await indicator.locator('img,script').count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      delete model.workspace;
      await page.clock.fastForward(10100);
      await indicator.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#wf-workspace-path').textContent(), '');
      assert.deepEqual(unexpected, []);
      assert.deepEqual(errors, []);
    });
  }

  await t.test('legacy payload boots chat with no indicator', async () => {
    const { page, unexpected, errors } = await fixture(undefined, { width: 1440, height: 900 }, 'light');
    assert.equal(await page.locator('#wf-workspace').isVisible(), false);
    assert.equal(await page.locator('#wf-input').isEnabled(), true);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
  });
});
