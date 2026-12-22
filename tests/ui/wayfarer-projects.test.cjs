'use strict';
/* wayfarer-projects.test.cjs — bounded browser regression for moving an
 * EXISTING Wayfarer conversation between projects.
 *
 * The row's ellipsis menu and the current conversation's More menu both offer
 * one compact chooser: the bridge's own project registry plus an explicit
 * "No project". Choosing one PATCHes sessions/:id {projectId} — the same
 * updateSession path Pin/Rename/Archive already use — then refreshes the rail
 * counts and grouping. Moving does not switch the open conversation, its
 * provider, its native handle or the reader's draft, and it is off while that
 * conversation is running or waiting for an answer. The read-only native
 * history rows never grow this control.
 *
 * The real UI files are served from a throwaway loopback origin behind the
 * bridge CSP, with a minimal /dashboard/api/chat mock. No bridge, deploy or
 * provider call is made.
 *
 * Run it alone with:  node --test tests/ui/wayfarer-projects.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const UI = path.join(ROOT, 'bridge-ui');
const CHAT = '/dashboard/api/chat';
const NONCE = 'wf-projects-nonce-8c2f4a6b1d3e';
const TOKEN = 'wf-projects-token-' + 'd'.repeat(32);
const CSP = "default-src 'none'; script-src 'nonce-" + NONCE + "'; style-src 'nonce-" + NONCE + "'; connect-src 'self';"
  + " font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP };
const CAPABILITIES = { codex: true, claude: true, deepseek: true, agy: true, dsh: true };
const PROJECTS = [{ id: 'p-alpha', name: 'Alpha project' }, { id: 'p-beta', name: 'Beta project' }];

const mock = { sessions: new Map(), order: [], patches: [], native: [], busyPatches: new Set() };
function reset() {
  mock.sessions = new Map();
  mock.order = [];
  mock.patches = [];
  mock.native = [];
  mock.busyPatches = new Set();
}
function seed(id, title, projectId, extra) {
  mock.sessions.set(id, Object.assign({
    id, title, projectId: projectId || null, messages: [], activeTurn: null, pending: 0
  }, extra || {}));
  if (mock.order.indexOf(id) < 0) mock.order.unshift(id);
}
function json(res, status, payload) {
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8' }, HEADERS));
  res.end(JSON.stringify(payload));
}
function readJson(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); } });
  });
}
function dashboardHtml() {
  return fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8')
    .replace('name="dashboard-token" content="__NONCE__"', 'name="dashboard-token" content="' + TOKEN + '"')
    .replaceAll('__NONCE__', NONCE);
}
function listRow(session) {
  return {
    id: session.id, title: session.title, updatedAt: Date.now(),
    projectId: session.projectId, pending: session.pending
  };
}
function detail(id) {
  const s = mock.sessions.get(id);
  if (!s) return null;
  return {
    session: { id: s.id, title: s.title, projectId: s.projectId, messages: s.messages, activeTurn: s.activeTurn },
    pendingInteractions: [], partialText: null, storeError: null
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const route = url.pathname;
  if (route === '/' || route === '/dashboard') {
    res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, HEADERS));
    res.end(dashboardHtml());
    return;
  }
  if (route.startsWith('/dashboard/assets/')) {
    const name = path.basename(route);
    const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'font/ttf';
    try { res.writeHead(200, Object.assign({ 'content-type': type }, HEADERS)); res.end(fs.readFileSync(path.join(UI, name))); }
    catch { res.writeHead(404, HEADERS); res.end('missing asset'); }
    return;
  }
  if (!route.startsWith(CHAT)) { res.writeHead(404, HEADERS); res.end('not found'); return; }
  if (req.headers['x-dashboard-token'] !== TOKEN) { json(res, 403, { error: { code: 'chat_forbidden', message: 'token' } }); return; }
  const rest = route.slice(CHAT.length);
  if (rest === '/sessions' && req.method === 'GET') {
    json(res, 200, {
      sessions: mock.order.map(key => listRow(mock.sessions.get(key))),
      capabilities: CAPABILITIES,
      projects: PROJECTS
    });
    return;
  }
  if (rest === '/projects' && req.method === 'GET') { json(res, 200, { projects: PROJECTS }); return; }
  if (rest.indexOf('/memory') === 0) {
    if (req.method === 'GET') json(res, 200, { routes: [], records: [], proposals: [], forgotten: [], sent: [] });
    else json(res, 200, { ok: true });
    return;
  }
  if (/^\/sessions\/[^/]+\/children$/.test(rest) && req.method === 'GET') { json(res, 200, { children: [] }); return; }
  if (rest === '/native-sessions' && req.method === 'GET') {
    json(res, 200, { sessions: mock.native, nextCursor: null, source: 'fixture', available: true });
    return;
  }
  const parts = /^\/sessions\/([^/]+)$/.exec(rest);
  if (parts && req.method === 'GET') {
    const out = detail(decodeURIComponent(parts[1]));
    if (!out) { json(res, 404, { error: { code: 'session_not_found', message: 'Unknown chat session.' } }); return; }
    json(res, 200, out);
    return;
  }
  if (parts && (req.method === 'PATCH' || req.method === 'POST')) {
    const id = decodeURIComponent(parts[1]);
    const session = mock.sessions.get(id);
    if (!session) { json(res, 404, { error: { code: 'chat_not_found', message: 'Unknown chat session.' } }); return; }
    const body = await readJson(req);
    /* The bridge refuses an actual move while its turn is still running; the
       sessions list never reports that, so the UI cannot know in advance. */
    if (mock.busyPatches.has(id) && Object.prototype.hasOwnProperty.call(body, 'projectId')
      && (body.projectId ? String(body.projectId) : null) !== (session.projectId || null)) {
      mock.patches.push({ method: req.method, id, body, refused: true });
      json(res, 409, { error: { code: 'chat_busy', message: 'Finish the active turn before moving the chat to another project.' } });
      return;
    }
    mock.patches.push({ method: req.method, id, body });
    if (Object.prototype.hasOwnProperty.call(body, 'projectId')) session.projectId = body.projectId ? String(body.projectId) : null;
    if (typeof body.title === 'string') session.title = body.title;
    json(res, 200, { session: { id: session.id, title: session.title, projectId: session.projectId, messages: session.messages, activeTurn: session.activeTurn } });
    return;
  }
  json(res, 404, { error: { code: 'unknown_action', message: 'Unknown cockpit chat action.' } });
});

let browser = null;
let origin = '';
test.before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch();
});
test.after(async () => {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
});

async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  return true;
}
async function untilAsync(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}
async function countOf(page, selector) {
  return Number((await page.locator(selector).innerText()).trim());
}
async function open() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  await page.goto(origin + '/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('.wf-item-row .wf-item').length > 0);
  await page.waitForFunction(() => document.querySelectorAll('#wf-projects .wf-project').length > 1);
  return { context, page, errors };
}
function rowMenu(page, title) {
  return page.locator('.wf-item-row', { has: page.locator('.wf-item', { hasText: title }) }).locator('.wf-row-more');
}
async function openRowMove(page, title) {
  await rowMenu(page, title).click();
  await page.locator('.wf-row-menu [data-wf-action="move"]').click();
  await page.waitForSelector('.wf-row-menu .wf-project-picker .wf-move-option');
}

test('the row menu moves an existing chat into and out of a project, PATCHing that id', async () => {
  reset();
  seed('s-alpha', 'Alpha chat', 'p-alpha', { messages: [{ id: 'm1', role: 'assistant', content: 'Alpha.' }] });
  seed('s-beta', 'Beta chat', null, { messages: [{ id: 'm2', role: 'assistant', content: 'Beta.' }] });
  const { context, page, errors } = await open();

  await openRowMove(page, 'Beta chat');
  const options = await page.locator('.wf-row-menu .wf-project-picker .wf-move-option').allInnerTexts();
  assert.deepEqual(options.map(text => text.trim()), ['Alpha project', 'Beta project', 'No project'],
    'the chooser lists the bridge registry plus an explicit way out');
  const beforeMove = await page.locator('.wf-project-picker .wf-move-option:has-text("No project")').getAttribute('aria-pressed');
  assert.equal(beforeMove, 'true', 'a chat without a project marks No project as the current choice');

  await page.locator('.wf-project-picker .wf-move-option:has-text("Alpha project")').click();
  assert.ok(await until(() => mock.patches.length === 1), 'choosing a project must PATCH the conversation');
  assert.equal(mock.patches[0].id, 's-beta', 'the PATCH must name the row the menu belonged to');
  assert.deepEqual(mock.patches[0].body, { projectId: 'p-alpha' }, 'the PATCH must carry only the new projectId');
  assert.ok(await untilAsync(() => countOf(page, '#wf-projects .wf-project:has-text("Alpha project") .wf-count')
    .then(count => count === 2).catch(() => false)), 'the project count must refresh from the moved session');

  await openRowMove(page, 'Beta chat');
  const pressed = await page.locator('.wf-project-picker .wf-move-option:has-text("Alpha project")').getAttribute('aria-pressed');
  assert.equal(pressed, 'true', 'the chooser must show the project the session currently belongs to');
  await page.locator('.wf-project-picker .wf-move-option:has-text("No project")').click();
  assert.ok(await until(() => mock.patches.length === 2), 'moving back out must PATCH again');
  assert.equal(mock.patches[1].id, 's-beta');
  assert.deepEqual(mock.patches[1].body, { projectId: null }, 'No project must send an explicit null, not a missing field');
  assert.ok(await untilAsync(() => countOf(page, '#wf-projects .wf-project:has-text("Alpha project") .wf-count')
    .then(count => count === 1).catch(() => false)), 'the count must fall back when the chat leaves the project');

  assert.deepEqual(errors, []);
  await context.close();
});

test('the current-chat More menu moves it without switching selection, draft or provider', async () => {
  reset();
  seed('s-draft', 'Draft chat', null, { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }] });
  const { context, page, errors } = await open();
  await page.click('.wf-item:has-text("Draft chat")');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Draft chat'));
  /* The provider field lives behind the composer's Route disclosure; open it
     the way a reader would before touching the provider. */
  await page.evaluate(() => {
    const root = document.getElementById('wf-controls');
    if (root && root.getAttribute('data-wf-controls') === 'collapsed') {
      const toggle = document.getElementById('wf-controls-toggle');
      if (toggle) toggle.click();
    }
  });
  await page.selectOption('#wf-provider', 'claude');
  await page.fill('#wf-input', 'a half-typed answer');

  await page.click('#wf-menu-button');
  await page.click('#wf-move');
  await page.waitForSelector('#wf-action-host .wf-project-picker .wf-move-option');
  await page.locator('#wf-action-host .wf-move-option:has-text("Beta project")').click();
  assert.ok(await until(() => mock.patches.length === 1), 'the header chooser must PATCH the open conversation');
  assert.equal(mock.patches[0].id, 's-draft');
  assert.deepEqual(mock.patches[0].body, { projectId: 'p-beta' });

  assert.equal(await page.locator('#wf-input').inputValue(), 'a half-typed answer', 'the draft must survive the move');
  assert.equal(await page.locator('#wf-provider').inputValue(), 'claude', 'the provider selection must not move with the project');
  assert.ok((await page.locator('#wf-crumb').innerText()).includes('Draft chat'), 'the same conversation must stay selected');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Beta project'));
  assert.equal(await page.locator('#wf-thread .wf-msg').count(), 1, 'the transcript must stay on screen');

  assert.deepEqual(errors, []);
  await context.close();
});

test('move is disabled while a conversation is running or waiting for an answer', async () => {
  reset();
  seed('s-run', 'Running chat', null, {
    messages: [{ id: 'm1', role: 'assistant', content: 'Working.' }],
    activeTurn: { id: 't-run', status: 'running' }
  });
  seed('s-wait', 'Waiting chat', null, { messages: [{ id: 'm2', role: 'assistant', content: 'Waiting.' }], pending: 1 });
  const { context, page, errors } = await open();

  await page.click('.wf-item:has-text("Running chat")');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Running chat'));
  await page.click('#wf-menu-button');
  assert.equal(await page.locator('#wf-move').isDisabled(), true, 'a running turn must close the move option');
  await page.keyboard.press('Escape');

  await rowMenu(page, 'Waiting chat').click();
  const rowMove = page.locator('.wf-row-menu [data-wf-action="move"]');
  assert.equal(await rowMove.isDisabled(), true, 'a conversation waiting for an answer must close the move option');
  assert.equal(await page.locator('.wf-row-menu .wf-project-picker').count(), 0, 'a disabled move never opens a chooser');

  assert.equal(mock.patches.length, 0, 'a disabled move must write nothing');
  assert.deepEqual(errors, []);
  await context.close();
});

test('the read-only native history rows never carry a move control', async () => {
  reset();
  seed('s-alpha', 'Alpha chat', 'p-alpha', { messages: [{ id: 'm1', role: 'assistant', content: 'Alpha.' }] });
  mock.native = [{
    id: 'n-1', title: 'Native one', provider: 'codex', updatedAt: Date.now(),
    project: { id: 'wd-1', name: '/work/one', path: '/work/one', source: 'working-directory' }
  }];
  const { context, page, errors } = await open();

  await page.click('#wf-view-native');
  await page.waitForSelector('#wf-native-sessions .wf-native-row');
  assert.equal(await page.locator('#wf-native-sessions .wf-row-more').count(), 0, 'a native row has no ellipsis menu');
  assert.equal(await page.locator('#wf-native-sessions .wf-project-picker').count(), 0, 'a native row has no project chooser');
  assert.equal(await page.locator('#wf-native-sessions .wf-move-option').count(), 0, 'a native row has no move option');
  assert.equal(mock.patches.length, 0, 'opening the native rail must never write a project move');

  assert.deepEqual(errors, []);
  await context.close();
});

test('an open Memory drawer follows the moved conversation to its new project', async () => {
  reset();
  seed('s-mem', 'Memory chat', 'p-alpha', { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }] });
  const { context, page, errors } = await open();
  await page.click('.wf-item:has-text("Memory chat")');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Memory chat'));
  await page.click('#wf-memory-toggle');
  await page.waitForSelector('#wf-memory:not([hidden])');
  await page.evaluate(() => {
    const scope = document.getElementById('wf-memory-scope');
    scope.value = 'project_fact';
    scope.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => document.getElementById('wf-memory-target').textContent.includes('p-alpha'));

  await page.click('#wf-menu-button');
  await page.click('#wf-move');
  await page.locator('#wf-action-host .wf-move-option:has-text("Beta project")').click();
  assert.ok(await until(() => mock.patches.length === 1), 'the move must still PATCH while the drawer is open');
  assert.equal(mock.patches[0].id, 's-mem');
  await page.waitForFunction(() => document.getElementById('wf-memory-target').textContent.includes('p-beta'));
  const target = await page.locator('#wf-memory-target').textContent();
  assert.ok(target.includes('Beta project'), 'the project-fact target must name the new project, got ' + target);

  assert.deepEqual(errors, []);
  await context.close();
});

test('the Move item is a real menuitem: arrows, Home, End, Enter and Escape all work', async () => {
  reset();
  seed('s-kbd', 'Keyboard chat', null, { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }] });
  const { context, page, errors } = await open();
  const focused = () => page.evaluate(() => (document.activeElement && document.activeElement.textContent || '').trim());

  /* Enter on the row's own trigger opens the menu and lands on the first item. */
  await rowMenu(page, 'Keyboard chat').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wf-row-menu .wf-menu-item');
  assert.equal(await focused(), 'Pin', 'opening by keyboard must focus the first menu item');

  await page.keyboard.press('End');
  assert.equal(await focused(), 'Move to project', 'End must reach the last item, the Move item');
  await page.keyboard.press('Home');
  assert.equal(await focused(), 'Pin', 'Home must return to the first item');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), 'Move to project', 'ArrowUp from the first item must wrap to the last');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), 'Pin', 'ArrowDown from the last item must wrap to the first');
  for (const step of ['Rename', 'Archive', 'Move to project']) {
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(), step, 'ArrowDown must walk the menu in order');
  }

  /* Enter opens the chooser and hands focus to its first option. */
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wf-row-menu .wf-project-picker .wf-move-option');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-wf-project')), 'p-alpha',
    'opening the chooser must focus its first option');

  /* Escape folds only the chooser, keeps the row menu open and returns focus to the Move item. */
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.wf-row-menu .wf-project-picker'));
  assert.equal(await page.locator('.wf-row-menu').count(), 1, 'Escape in the chooser must not close the row menu');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-wf-action')), 'move',
    'Escape in the chooser must hand focus back to the Move item');

  /* Reopen by keyboard and pick a project with the arrow keys. */
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wf-row-menu .wf-project-picker .wf-move-option');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-wf-project')), 'p-beta',
    'ArrowDown must move inside the chooser');
  await page.keyboard.press('Enter');
  assert.ok(await until(() => mock.patches.length === 1), 'Enter on an option must run the move');
  assert.equal(mock.patches[0].id, 's-kbd');
  assert.deepEqual(mock.patches[0].body, { projectId: 'p-beta' });

  /* The header popup navigates by the same keys: End reaches the later relay
     action, ArrowUp reaches #wf-move, and Enter opens the
     chooser, and Escape folds only the chooser and returns focus to the Move item. */
  await page.click('.wf-item:has-text("Keyboard chat")');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Keyboard chat'));
  assert.equal(await page.locator('#wf-menu-button').isDisabled(), false, 'the header More button must be enabled');
  await page.locator('#wf-menu-button').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('wf-action-host').hidden === false);
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'wf-relay',
    'End must reach the last menu item, including the existing relay action');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'wf-move',
    'ArrowUp from the final relay item must reach Move');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#wf-action-host .wf-project-picker .wf-move-option');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#wf-action-host .wf-header-move-picker').hidden === true);
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'wf-move',
    'Escape in the header chooser must hand focus back to the Move item');
  assert.equal(await page.locator('#wf-action-host').isVisible(), true,
    'Escape in the header chooser must not close the header popup');

  assert.deepEqual(errors, []);
  await context.close();
});

test('a backend chat_busy refusal keeps the draft and selection and says why', async () => {
  reset();
  seed('s-locked', 'Locked chat', 'p-alpha', { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }] });
  mock.busyPatches.add('s-locked');
  const { context, page, errors } = await open();
  await page.click('.wf-item:has-text("Locked chat")');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Locked chat'));
  await page.fill('#wf-input', 'draft I keep');

  await page.click('#wf-menu-button');
  await page.click('#wf-move');
  await page.locator('#wf-action-host .wf-move-option:has-text("Beta project")').click();
  assert.ok(await until(() => mock.patches.length === 1), 'the refused move must still reach the bridge');
  assert.deepEqual(mock.patches[0].body, { projectId: 'p-beta' });
  assert.equal(mock.patches[0].refused, true, 'the fixture must have refused the move');
  await page.waitForFunction(() => document.getElementById('wf-status').textContent.includes('chat_busy'));

  assert.equal(await page.locator('#wf-input').inputValue(), 'draft I keep', 'a refused move must keep the draft');
  assert.ok((await page.locator('#wf-crumb').innerText()).includes('Locked chat'), 'the same conversation stays selected');
  assert.equal(await page.locator('#wf-projects .wf-project:has-text("Alpha project") .wf-count').innerText(), '1',
    'a refused move must not change the counts');
  assert.equal(mock.sessions.get('s-locked').projectId, 'p-alpha', 'the bridge kept the chat in its project');

  /* The deliberate 409 is the only entry the browser may log; the refusal is
     reported in the UI, not as a script error. */
  assert.deepEqual(errors.filter(entry => !/409 \(Conflict\)/.test(entry)), []);
  await context.close();
});
