'use strict';
// Real UI/assets in Chromium. All requests are fulfilled here; no live bridge or model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright');
const UI = path.join(__dirname, '..', '..', 'bridge-ui');
let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { await browser?.close(); });
async function fixture(t, { width = 1280, height = 900, theme = 'light', touch = false, session, partial = null } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, reducedMotion: 'reduce' });
  page.setDefaultTimeout(7000);
  const mock = { session: session || { id: 'a', title: 'Chat layout review', mode: 'plan', nativeControl: 'dashboard',
    nativeSessions: { codex: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', policy: 'native-v7.native-agent.parent.top' } },
    messages: Array.from({ length: 8 }, (_, i) => ({ id: 'm' + i, role: i % 2 ? 'assistant' : 'user',
      provider: i % 2 ? 'codex' : undefined, model: i % 2 ? 'gpt-6-astra' : undefined,
      content: i % 2 ? 'A readable response keeps the important detail close to the conversation.\n\nEach paragraph has room to breathe without taking over the screen.\n\n### Next steps\n- Inspect the saved result.\n- Review the changes before continuing.' : 'Please inspect the current layout and preserve the existing controls.' })),
    activeTurn: null }, partial, writes: [], errors: [] };
  page.on('pageerror', e => mock.errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(mock.writes, [], 'no requests may mutate a chat'); assert.deepEqual(mock.errors, []); });
  await page.addInitScript(theme => {
    localStorage.setItem('wayfarer.session', 'a'); localStorage.setItem('wayfarer.theme.v1', theme);
    window.nativeOpened = []; window.open = (...args) => { window.nativeOpened.push(args); return null; };
  }, theme);
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== 'GET') { mock.writes.push(request.method() + ' ' + url.pathname); return route.abort(); }
    if (url.hostname !== 'wayfarer.test') { mock.errors.push('External request: ' + url.hostname); return route.abort(); }
    const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/dashboard') return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8').replaceAll('__NONCE__', 'layout-test-nonce-for-browser') });
    if (url.pathname.startsWith('/dashboard/assets/')) {
      const name = path.basename(url.pathname), file = path.join(UI, name);
      return fs.existsSync(file) ? route.fulfill({ contentType: name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'font/ttf', body: fs.readFileSync(file) }) : route.fulfill({ status: 404 });
    }
    const rest = url.pathname.replace('/dashboard/api/chat', '');
    if (rest === '/sessions') return json({ sessions: [mock.session], capabilities: { codex: true, claude: true, agy: true } });
    if (rest === '/projects') return json({ projects: [] });
    if (rest === '/native-sessions') return json({ sessions: [], available: true });
    if (rest.endsWith('/children')) return json({ children: [] });
    if (rest.endsWith('/inbox')) return json({ messages: [] });
    if (rest === '/sessions/a') return json({ session: mock.session, partialText: mock.partial, pendingInteractions: [], storeError: null });
    return json({});
  });
  await page.goto('https://wayfarer.test/dashboard');
  await page.waitForFunction(() => document.querySelector('#wf-crumb').textContent.includes('Chat layout review')).catch(async error => { error.message += '\n' + await page.locator('body').innerText(); throw error; });
  await page.evaluate(() => document.fonts.ready);
  return { page, mock };
}
function contrast(a, b) {
  const lum = s => s.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => v / 255).reduce((sum, v, i) => sum + (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][i], 0);
  const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
for (const theme of ['light', 'dark']) for (const [width, height] of [[390, 844], [768, 900], [1280, 600], [1920, 1080]]) {
  test(`${theme} ${width}x${height}: readable hierarchy, full-width history, anchored composer`, async t => {
    const { page } = await fixture(t, { theme, width, height, touch: width === 390 });
    const metrics = await page.evaluate(() => {
      const el = s => document.querySelector(s), css = s => getComputedStyle(el(s)), rect = s => el(s).getBoundingClientRect().toJSON();
      return { viewport: innerWidth, pageWidth: document.documentElement.scrollWidth,
        thread: rect('#wf-thread'), card: rect('.wf-composer-card'), composer: rect('#wf-composer'),
        msg: rect('#wf-thread .wf-msg:not(.wf-msg-user)'), input: rect('#wf-input'),
        history: { client: el('#wf-thread').clientHeight, scroll: el('#wf-thread').scrollHeight, width: el('#wf-thread').clientWidth, scrollWidth: el('#wf-thread').scrollWidth },
        body: { size: parseFloat(css('#wf-thread .wf-msg:not(.wf-msg-user) .wf-msg-body').fontSize), line: parseFloat(css('#wf-thread .wf-msg:not(.wf-msg-user) .wf-msg-body').lineHeight) },
        meta: { size: parseFloat(css('#wf-thread .wf-msg-head').fontSize), transform: css('#wf-thread .wf-msg-head').textTransform, color: css('#wf-thread .wf-msg-head').color },
        background: css('.wf-main').backgroundColor, gap: parseFloat(css('#wf-thread').rowGap), inputSize: parseFloat(css('#wf-input').fontSize) };
    });
    assert.ok(metrics.pageWidth <= width + 1, JSON.stringify(metrics));
    assert.ok(metrics.history.scrollWidth <= metrics.history.width + 1, 'history has no horizontal overflow');
    assert.ok(metrics.history.scroll > metrics.history.client, 'long history scrolls independently');
    assert.ok(metrics.history.client >= height * .35, 'composer preserves useful history height');
    assert.ok(metrics.composer.bottom <= height + 1 && metrics.composer.top >= metrics.thread.bottom - 1);
    assert.ok(metrics.msg.width >= metrics.thread.width - 90, 'no huge side gutters');
    assert.ok(Math.abs(metrics.card.x - metrics.msg.x) <= 18, 'composer and messages share the same inset');
    assert.equal(metrics.body.size, 16); assert.ok(metrics.body.line >= 26 && metrics.body.line <= 28);
    assert.ok(metrics.meta.size < metrics.body.size); assert.equal(metrics.meta.transform, 'none');
    assert.ok(contrast(metrics.meta.color, metrics.background) >= 4.5, 'metadata remains legible in each theme');
    assert.ok(metrics.gap >= 22 && metrics.gap <= 24); assert.equal(metrics.inputSize, 16);
    await page.locator('#wf-input').fill('A draft stays local.');
    const focused = await page.locator('.wf-composer-card').evaluate(el => getComputedStyle(el).boxShadow);
    assert.notEqual(focused, 'none', 'composer retains its focus treatment');
    if (width === 390) for (const selector of ['#wf-send', '#wf-controls-toggle', '#wf-mode-plan', '#wf-mode-build']) {
      const box = await page.locator(selector).boundingBox(); assert.ok(box.height >= 44, selector + ' retains touch height');
    }
    await page.locator('#wf-controls-toggle').click();
    assert.equal(await page.locator('#wf-provider').isVisible(), true, 'native select remains available');
    await page.locator('#wf-controls-toggle').click();
    await page.locator('#wf-menu-button').click();
    const open = page.locator('#wf-native-continuation').getByRole('menuitem', { name: 'Open in Codex…' });
    await open.waitFor({ state: 'visible' });
    assert.equal(await open.count(), 1); assert.deepEqual(await page.evaluate(() => window.nativeOpened), []);
    await page.locator('#wf-menu-button').click();
    if (width === 1920 || width === 390 && theme === 'light') {
      const screenshot = path.join(os.tmpdir(), `wayfarer-chat-polish-${theme}-${width}.png`);
      await page.screenshot({ path: screenshot }); t.diagnostic('Screenshot: ' + screenshot);
    }
  });
}
test('long reported activity wraps below prose without widening a phone layout', async t => {
  const { page, mock } = await fixture(t, { width: 390, height: 844 });
  mock.session.activeTurn = { id: 'turn-activity', status: 'running', startedAt: Date.now(), trajectory: [{ id: 'step', provider: 'codex', status: 'running', activity: [{ seq: 1, phase: 'tool', tool: 'inspect_' + 'longpath'.repeat(30), status: 'running', at: Date.now(), model: 'model-' + 'longname'.repeat(30) }] }] };
  await page.reload(); await page.locator('#wf-thread .wf-live-rows .wf-live-row').waitFor();
  const row = await page.locator('#wf-thread .wf-live-rows .wf-live-row').evaluate(el => ({ scroll: el.scrollWidth, width: el.clientWidth, wrap: getComputedStyle(el).flexWrap, size: parseFloat(getComputedStyle(el).fontSize) }));
  assert.equal(row.wrap, 'wrap'); assert.ok(row.scroll <= row.width + 1); assert.ok(row.size < 16);
});
test('steering chronology stays ABC, Change, DEF live, completed, and after reload', async t => {
  const { page, mock } = await fixture(t, { partial: 'ABCDEF', session: { id: 'a', title: 'Chat layout review', mode: 'plan', nativeSessions: {},
    messages: [{ id: 'steer', role: 'user', content: 'Change', steering: { turnId: 'turn-chronology', assistantOffset: 3 } }],
    activeTurn: { id: 'turn-chronology', status: 'running', trajectory: [], startedAt: Date.now() } } });
  const content = () => page.locator('#wf-thread .wf-msg-body').allTextContents();
  assert.deepEqual(await content(), ['ABC', 'Change', 'DEF']);
  mock.session.messages.push({ id: 'reply', role: 'assistant', content: 'ABCDEF', turnId: 'turn-chronology', provider: 'codex' });
  mock.session.activeTurn = null; mock.partial = null;
  await page.waitForFunction(() => !document.querySelector('#wf-thread .wf-live'), null, { timeout: 15000 });
  assert.deepEqual(await content(), ['ABC', 'Change', 'DEF']);
  await page.reload(); await page.locator('#wf-thread .wf-msg-body').first().waitFor();
  assert.deepEqual(await content(), ['ABC', 'Change', 'DEF']);
});
