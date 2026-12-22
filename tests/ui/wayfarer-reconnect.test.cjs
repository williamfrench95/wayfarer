'use strict';
/* wayfarer-reconnect.test.cjs — bounded browser regression for Wayfarer's
 * per-process dashboard-nonce recovery.
 *
 * A restarted bridge templates a fresh <meta name="dashboard-token"> and
 * refuses an old nonce with 401/403 before it reads or mutates the action body.
 * This suite proves the real bridge-ui/wayfarer.js:
 *   - refreshes the token with one same-origin GET /dashboard, parses the meta
 *     value, updates the in-memory token, and retries the refused action once;
 *   - shares that refresh across requests refused at the same instant (one GET,
 *     not one per caller);
 *   - updates the templated meta token, so no reload is needed;
 *   - never retries an uncertain network/lost response, and keeps the draft.
 *
 * The real UI files are served from a throwaway loopback origin behind the
 * bridge CSP, with a minimal /dashboard/api/chat mock. No bridge, deploy or
 * provider call is made.
 *
 * Run it alone with:  node --test tests/ui/wayfarer-reconnect.test.cjs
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
const TOKEN_OLD = 'wf-reconnect-old-' + 'a'.repeat(32);
const TOKEN_NEW = 'wf-reconnect-new-' + 'b'.repeat(32);
const NONCE = 'wf-reconnect-nonce-7c1d9a4e5b2f';
const CSP = "default-src 'none'; script-src 'nonce-" + NONCE + "'; style-src 'nonce-" + NONCE + "'; connect-src 'self';"
  + " font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP };
const CAPABILITIES = { codex: true, claude: true, deepseek: true, agy: true, dsh: true };

const mock = {
  token: TOKEN_OLD,
  badTokens: 0,
  turns: [],
  calls: [],
  dashboardAt: [],
  dashboardDelayMs: 0,
  /* A refused call only answers after this long, so a poll refusal overlaps the
     window in which the turn's own refresh is still in flight. */
  refuseDelayMs: 0,
  dashboardInFlight: 0,
  dashboardMaxParallel: 0,
  sessions: new Map(),
  order: [],
  /* An empty set means the uncertain failure never happened; every POST /turns
     in the set is received (and recorded) but answers 500, the shape of a
     bridge that took the request and lost the result. */
  networkDropOnce: new Set()
};

function reset() {
  mock.token = TOKEN_OLD;
  mock.badTokens = 0;
  mock.turns = [];
  mock.calls = [];
  mock.dashboardAt = [];
  mock.dashboardDelayMs = 0;
  mock.refuseDelayMs = 0;
  mock.dashboardInFlight = 0;
  mock.dashboardMaxParallel = 0;
  mock.sessions = new Map();
  mock.order = [];
  mock.networkDropOnce = new Set();
}
function seed(id, title, extra) {
  mock.sessions.set(id, Object.assign({ id, title, messages: [], activeTurn: null }, extra || {}));
  if (mock.order.indexOf(id) < 0) mock.order.unshift(id);
}
function detail(id) {
  const s = mock.sessions.get(id);
  if (!s) return null;
  return {
    session: { id: s.id, title: s.title, messages: s.messages, activeTurn: s.activeTurn },
    pendingInteractions: [], partialText: null, storeError: null
  };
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
  /* The meta token is templated first, then every remaining nonce placeholder
     (script, style and link attributes) gets the script nonce. */
  return fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8')
    .replace('name="dashboard-token" content="__NONCE__"', 'name="dashboard-token" content="' + mock.token + '"')
    .replaceAll('__NONCE__', NONCE);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const route = url.pathname;
  if (route === '/' || route === '/dashboard') {
    mock.dashboardInFlight += 1;
    mock.dashboardMaxParallel = Math.max(mock.dashboardMaxParallel, mock.dashboardInFlight);
    if (mock.dashboardDelayMs > 0) await new Promise(resolve => setTimeout(resolve, mock.dashboardDelayMs));
    mock.dashboardAt.push(Date.now());
    res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, HEADERS));
    /* The templated page carries the meta nonce the window is switched to. */
    res.end(dashboardHtml());
    mock.dashboardInFlight -= 1;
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
  if (req.headers['x-dashboard-token'] !== mock.token) {
    mock.badTokens += 1;
    if (mock.refuseDelayMs > 0) await new Promise(resolve => setTimeout(resolve, mock.refuseDelayMs));
    json(res, 403, { error: { code: 'chat_forbidden', message: 'token' } });
    return;
  }
  mock.calls.push(`${req.method} ${route}`);
  const rest = route.slice(CHAT.length);
  const parts = /^\/sessions\/([^/]+)(\/[a-z]+)?$/.exec(rest);
  const id = parts ? decodeURIComponent(parts[1]) : '';
  const tail = parts ? (parts[2] || '') : '';
  if (rest === '/sessions' && req.method === 'GET') {
    json(res, 200, { sessions: mock.order.map(key => { const s = mock.sessions.get(key); return { id: s.id, title: s.title, updatedAt: Date.now() }; }), capabilities: CAPABILITIES, projects: [] });
    return;
  }
  if (parts && tail === '' && req.method === 'GET') {
    const out = detail(id);
    if (!out) { json(res, 404, { error: { code: 'session_not_found', message: 'Unknown chat session.' } }); return; }
    json(res, 200, out);
    return;
  }
  if (parts && tail === '/turns' && req.method === 'POST') {
    const body = await readJson(req);
    mock.turns.push({ sessionId: id, body });
    if (mock.networkDropOnce.has(id)) {
      mock.networkDropOnce.delete(id);
      json(res, 500, { error: { code: 'internal_error', message: 'the turn result was lost' } });
      return;
    }
    json(res, 202, { turnId: 'turn-' + mock.turns.length, sessionId: id });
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
function dashboardsSince(at) {
  return mock.dashboardAt.filter(value => value >= at).length;
}
async function open() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  await page.goto(origin + '/dashboard', { waitUntil: 'domcontentloaded' });
  assert.ok(await until(() => mock.calls.includes('GET ' + CHAT + '/sessions')), 'the page never requested the conversation list');
  return { context, page, errors };
}
async function openCanary() {
  reset();
  seed('s-nonce', 'Nonce canary', { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }] });
  const session = await open();
  const { page } = session;
  await page.click('.wf-item:has-text("Nonce canary")');
  assert.ok(await until(() => mock.calls.includes('GET ' + CHAT + '/sessions/s-nonce')), 'opening the row must fetch the session');
  await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Nonce canary'));
  return session;
}

test('an expired nonce refreshes same-origin, updates the meta token, and retries the turn once', async () => {
  const { context, page, errors } = await openCanary();
  const at = Date.now();
  mock.token = TOKEN_NEW;
  await page.fill('#wf-input', 'carry on');
  const accepted = page.waitForResponse(r => r.url().endsWith(CHAT + '/sessions/s-nonce/turns') && r.status() === 202);
  await page.click('#wf-send');
  assert.equal((await accepted).status(), 202, 'the refused turn must be retried and accepted');
  assert.equal(mock.turns.length, 1, 'exactly one turn may be applied');
  assert.equal(mock.turns[0].body.text, 'carry on');
  assert.equal(dashboardsSince(at), 1, 'the nonce must be refreshed with exactly one same-origin GET /dashboard');
  assert.equal(await page.evaluate(() => document.querySelector('meta[name="dashboard-token"]').getAttribute('content')), TOKEN_NEW,
    'the templated meta token must be updated in place, without a reload');
  assert.equal(await page.locator('#wf-input').inputValue(), '', 'the confirmed send clears the composer');
  assert.ok(!(await page.locator('#wf-banner').isVisible()), 'a successful retry must leave no reload banner');
  const pageErrors = errors.filter(entry => entry.startsWith('pageerror'));
  assert.deepEqual(pageErrors, [], 'the page must raise no script error');
  assert.ok(!errors.some(entry => entry.includes('500')), 'the retry must not surface an unexpected server error');
  await context.close();
});

test('refused callers share one refresh GET, not one per caller', async () => {
  const { context, page, errors } = await openCanary();
  mock.dashboardDelayMs = 60;
  mock.refuseDelayMs = 2100;
  /* Both the turn and a poll are refused while that refusal is held open, so
     the poll joins the turn's pending refresh instead of issuing its own. */
  mock.dashboardMaxParallel = 0;
  mock.token = TOKEN_NEW;
  await page.fill('#wf-input', 'race');
  await page.click('#wf-send');
  assert.ok(await until(() => mock.turns.length === 1 && mock.turns[0].body.text === 'race'), 'the refused turn must still be applied once');
  await page.waitForTimeout(2600);
  assert.equal(mock.dashboardMaxParallel, 1, 'no two /dashboard refreshes may ever run at the same time');
  assert.ok(mock.dashboardAt.length >= 1, 'the nonce must have been refreshed at all');
  assert.ok(mock.badTokens >= 1, 'the fixture must actually have refused a stale request to prove the retry');
  const pageErrors = errors.filter(entry => entry.startsWith('pageerror'));
  assert.deepEqual(pageErrors, [], 'the page must raise no script error');
  await context.close();
});

test('an uncertain network failure is never retried and the draft is kept', async () => {
  reset();
  seed('s-lost', 'Lost response', { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }] });
  mock.networkDropOnce.add('s-lost');
  const { context, page, errors } = await open();
  await page.click('.wf-item:has-text("Lost response")');
  assert.ok(await until(() => mock.calls.includes('GET ' + CHAT + '/sessions/s-lost')), 'opening the row must fetch the session');
  await page.waitForFunction(() => document.querySelectorAll('#wf-thread .wf-msg').length >= 1);
  mock.calls = [];
  const at = Date.now();
  await page.fill('#wf-input', 'do not replay');
  await page.locator('#wf-input').press('Enter');
  assert.ok(await until(() => mock.calls.filter(entry => entry === 'POST ' + CHAT + '/sessions/s-lost/turns').length === 1), 'the lost POST must reach the fixture');
  await page.waitForTimeout(800);
  assert.equal(mock.calls.filter(entry => entry === 'POST ' + CHAT + '/sessions/s-lost/turns').length, 1, 'the uncertain mutation must not be replayed');
  assert.equal(dashboardsSince(at), 0, 'a network failure must never trigger a token refresh');
  assert.equal(await page.locator('#wf-input').inputValue(), 'do not replay', 'the draft must survive an unconfirmed send');
  assert.ok((await page.locator('#wf-status').innerText()).length > 0, 'the surface must report the unconfirmed send');
  const pageErrors = errors.filter(entry => entry.startsWith('pageerror'));
  assert.deepEqual(pageErrors, [], 'the page must raise no script error');
  await context.close();
});
