'use strict';
/* wayfarer-delivery.test.cjs — focused headless regression for the Wayfarer
 * SEND/STEER delivery surface in bridge-ui/wayfarer.js.
 *
 * The real console files are served from a throwaway loopback origin that
 * carries the bridge CSP, behind a minimal mock of the conversation API. The
 * mock implements the documented message contract: POST
 * {base}/sessions/:id/messages with a stable clientRequestId, and the detail
 * read echoes that id back on the stored user message and on activeTurn, so a
 * lost HTTP acknowledgement can be reconciled from the server's own history.
 * No real model request, bridge, backend edit or network is involved.
 *
 * What this suite owns:
 *   - the first send is visible in the transcript before the first await, and
 *     its state is honest: Sending → Accepted by provider → settled by history;
 *   - a double click and an Enter+click during flight submit exactly one write;
 *   - a lost response keeps the exact clientRequestId, is never auto-retried,
 *     shows Delivery unconfirmed, and is settled by server history or by a
 *     reader retry under the same id;
 *   - an expired token replays the same body — same id — exactly once;
 *   - a conversation switch, or a page reload while a send is pending, never
 *     moves the pending record to another conversation or a new id;
 *   - a steering submission whose outcome is unknown is never answered by
 *     starting a new turn, even after the running turn ends;
 *   - the permission card renders its bounded structured details in full, with
 *     the complete PR body and no "[object Object]".
 *
 * Run it alone with:  node --test tests/ui/wayfarer-delivery.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const UI = path.join(ROOT, 'bridge-ui');
const CHAT = '/dashboard/api/chat';
const NONCE = 'wf-delivery-nonce-5b1e7c93a40d826f';
const TOKEN_NEW = 'wf-delivery-nonce-9d4f0a2b6c8e1357';
/* The documented message route is advertised through the same templated meta
   the bridge already uses for its token and API base. */
const MESSAGE_META = '<meta name="wayfarer-message-route" content="messages">';
const CSP = "default-src 'none'; script-src 'nonce-" + NONCE + "'; style-src 'nonce-" + NONCE + "'; connect-src 'self';"
  + " font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP };
const CAPABILITIES = { codex: true, claude: true, deepseek: true, agy: true, dsh: true, dshWriteCapable: true };
const PROJECT = { id: '8d3a1f60-4c72-4b19-9e05-1a6f2c7d8e34', name: 'Atlas', createdAt: 1757000000000, updatedAt: 1757000000000 };

const mock = {
  sessions: new Map(), order: [], calls: [], badTokens: 0, token: NONCE,
  /* One responder per test: (body, req, res, id) => void | Promise<void>. */
  send: null, steer: null, created: 0,
  /* Held while a test inspects the window during session creation. */
  createHold: null,
  /* The first N list reads answer empty, so a test can reach the New composer
     while a later list read still fills the rail with conversations. */
  listEmptyRounds: 0,
  /* The token the templated /dashboard serves, when a test needs it to differ
     from the token the API accepts. */
  serveToken: null
};

function json(res, status, payload) {
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8' }, HEADERS));
  res.end(JSON.stringify(payload));
}
function seed(id, title, extra) {
  mock.sessions.set(id, Object.assign({ id, title, messages: [], interactions: [], activeTurn: null }, extra || {}));
  if (mock.order.indexOf(id) < 0) mock.order.unshift(id);
}
function detail(id) {
  const s = mock.sessions.get(id);
  if (!s) return null;
  const session = { id: s.id, title: s.title, messages: s.messages, activeTurn: s.activeTurn };
  if (Array.isArray(s.steeringReceipts)) session.steeringReceipts = s.steeringReceipts;
  return { session, interactions: s.interactions, pendingInteractions: (s.interactions || []).filter(entry => entry.status === 'pending'),
    partialText: null, storeError: null };
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (error) { reject(error); } });
    req.on('error', reject);
  });
}
function reset() {
  mock.sessions = new Map(); mock.order = []; mock.calls = []; mock.badTokens = 0;
  mock.token = NONCE; mock.send = null; mock.steer = null; mock.created = 0; mock.createHold = null;
  mock.listEmptyRounds = 0; mock.serveToken = null;
}
function runningTurn(extra) {
  return Object.assign({
    id: 'turn-run-1', status: 'running', waitingForUser: false, provider: 'codex', model: 'gpt-6-astra',
    steering: { available: true, provider: 'codex' }, trajectory: []
  }, extra || {});
}
/* The default write: store the user message with its clientRequestId, start a
   turn that carries the same id, and answer 202. A repeated clientRequestId is
   de-duplicated exactly as the documented bridge contract requires. */
function defaultSend(id, body, res) {
  const s = mock.sessions.get(id);
  if (!s) { json(res, 404, { error: { code: 'session_not_found', message: 'Unknown chat session.' } }); return; }
  const existing = (s.messages || []).find(message => message.role === 'user' && message.clientRequestId === body.clientRequestId);
  if (existing) {
    json(res, 202, { sessionId: id, turnId: (s.activeTurn && s.activeTurn.id) || 'turn-' + existing.id,
      message: { id: existing.id, clientRequestId: body.clientRequestId } });
    return;
  }
  const message = { id: randomUUID(), role: 'user', content: body.text, createdAt: Date.now(), clientRequestId: body.clientRequestId };
  s.messages.push(message);
  s.activeTurn = runningTurn({ id: 'turn-' + message.id, clientRequestId: body.clientRequestId });
  json(res, 202, { sessionId: id, turnId: s.activeTurn.id, message: { id: message.id, clientRequestId: body.clientRequestId } });
}

/* --------------------------------------------------------------- the server */
const server = http.createServer(async (req, res) => {
  const route = new URL(req.url, 'http://127.0.0.1').pathname;
  if (route === '/' || route === '/dashboard' || route === '/dashboard-legacy') {
    let html = fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8')
      .replaceAll('__NONCE__', mock.serveToken || mock.token);
    /* The default-route fixture serves the same document without the message
       route advertisement, so the console must fall back to /turns. */
    if (route !== '/dashboard-legacy') html = html.replace('</head>', MESSAGE_META + '</head>');
    res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, HEADERS));
    res.end(html);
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
  const rest = route.slice(CHAT.length);
  const write = /^\/sessions\/([^/]+)\/(messages|turns|steer)$/.exec(rest);
  let body = {};
  if (write && req.method === 'POST') { try { body = await readJson(req); } catch (error) { body = {}; } }
  if (write && req.method === 'POST') mock.calls.push({ method: req.method, path: rest, tail: write[2], body, token: req.headers['x-dashboard-token'] });
  if (req.headers['x-dashboard-token'] !== mock.token) { mock.badTokens += 1; json(res, 403, { error: { code: 'chat_forbidden', message: 'token' } }); return; }
  if (rest === '/sessions' && req.method === 'GET') {
    if (mock.listEmptyRounds > 0) {
      mock.listEmptyRounds -= 1;
      json(res, 200, { sessions: [], capabilities: CAPABILITIES });
      return;
    }
    json(res, 200, { sessions: mock.order.map(key => { const s = mock.sessions.get(key); return { id: s.id, title: s.title, updatedAt: Date.now() }; }), capabilities: CAPABILITIES });
    return;
  }
  if (rest === '/sessions' && req.method === 'POST') {
    const create = await readJson(req);
    mock.calls.push({ method: req.method, path: rest, body: create });
    if (mock.createHold) await mock.createHold.promise;
    mock.created += 1;
    const id = 's-created-' + mock.created;
    const title = create.title || 'New chat';
    seed(id, title, { messages: [], activeTurn: null });
    json(res, 200, { session: { id, title, messages: [], activeTurn: null } });
    return;
  }
  if (rest.startsWith('/native-sessions') && req.method === 'GET') { json(res, 200, { sessions: [], nextCursor: null }); return; }
  if (rest === '/projects' && req.method === 'GET') { json(res, 200, { projects: [PROJECT] }); return; }
  if (write && req.method === 'POST') {
    const id = decodeURIComponent(write[1]);
    if (write[2] === 'steer') {
      if (mock.steer) { await mock.steer(body, req, res, id); return; }
      const receipt = { id: body.id, turnId: body.expectedTurnId, status: 'accepted', provider: 'codex', text: body.text, createdAt: Date.now() };
      const s = mock.sessions.get(id);
      if (s) s.steeringReceipts = [receipt];
      json(res, 200, { sessionId: id, turnId: body.expectedTurnId, steering: { id: body.id, status: 'accepted' } });
      return;
    }
    if (mock.send) { await mock.send(body, req, res, id, write[2]); return; }
    defaultSend(id, body, res);
    return;
  }
  const match = /^\/sessions\/([^/]+)(\/children)?$/.exec(rest);
  if (match && req.method === 'GET') {
    if (match[2]) { json(res, 200, { children: [] }); return; }
    const out = detail(decodeURIComponent(match[1]));
    if (!out) { json(res, 404, { error: { code: 'session_not_found', message: 'Unknown chat session.' } }); return; }
    json(res, 200, out);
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
test.after(async () => { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); });

async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) return false; await new Promise(resolve => setTimeout(resolve, 40)); }
  return true;
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function open(options) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (options && typeof options.init === 'function') await context.addInitScript(options.init);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  /* Client-side write attempts: an aborted request never reaches the mock, so
     the attempt count has to be observed in the browser, not on the server. */
  const writes = [];
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    const target = new URL(request.url()).pathname;
    if (!/\/(messages|turns|steer)$/.test(target)) return;
    let body = {};
    try { body = request.postDataJSON(); } catch (error) { body = {}; }
    writes.push({ path: target, body, token: request.headers()['x-dashboard-token'] });
  });
  await page.goto(origin + ((options && options.path) || '/dashboard'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#wf-status');
  /* A fixture with no conversations is still a valid, usable composer. */
  await page.waitForSelector('.wf-item', { timeout: 1500 }).catch(() => {});
  return { context, page, errors, writes };
}
function writesTo(writes, tail) { return writes.filter(entry => entry.path.endsWith(tail)); }
async function openSession(page, title) {
  await page.click('.wf-item:has-text("' + title + '")');
  assert.ok(await until(async () => (await page.locator('#wf-crumb').innerText()).includes(title)),
    'the conversation "' + title + '" should open, crumb was: ' + await page.locator('#wf-crumb').innerText());
  return page;
}
async function sendText(page, text) {
  await page.fill('#wf-input', text);
  assert.equal(await page.locator('#wf-send').isEnabled(), true, 'the send control must be usable for typed text');
  await page.click('#wf-send');
}
/* The provider/model/effort fields ship collapsed behind the route pill. */
async function revealRouteControls(page) {
  const toggle = page.locator('#wf-controls-toggle');
  if (await toggle.count() === 0) return;
  const hidden = await page.evaluate(() => {
    const panel = document.getElementById('wf-controls-fields');
    return !panel || panel.hidden;
  });
  if (hidden) await toggle.click();
  await page.waitForFunction(() => {
    const panel = document.getElementById('wf-controls-fields');
    return !panel || (!panel.hidden && panel.getBoundingClientRect().height > 8);
  });
}
const READY = { messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }], activeTurn: null };

/* --------------------------------------------------------------- tests */

test('the first send is visible immediately, says Sending, and settles by server history', async () => {
  reset();
  seed('s-first', 'First send', READY);
  const held = deferred();
  let released = false;
  mock.send = async (body, req, res, id) => {
    await held.promise;
    released = true;
    defaultSend(id, body, res);
  };
  const { context, page, errors, writes } = await open();
  await openSession(page, 'First send');
  await sendText(page, 'Make the loop tighter.');

  /* Before the bridge answers: the reader sees their own text and its honest
     state, and the draft stays in the box. */
  assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:sending"]').count() === 1),
    'the pending send must be visible before the first await resolves');
  assert.equal(await page.locator('[data-pending-delivery="send:sending"]').innerText().then(t => /Sending/.test(t)), true,
    'the pending row must read Sending');
  assert.equal(await page.locator('#wf-input').inputValue(), 'Make the loop tighter.',
    'the draft must not be cleared before the bridge acknowledges the send');
  assert.ok(/Sending/.test(await page.locator('#wf-status').innerText()), 'the status line must say the send is in flight');

  const attempts = writesTo(writes, '/messages');
  assert.equal(attempts.length, 1, 'exactly one message write may be in flight');
  assert.equal(attempts[0].body.text, 'Make the loop tighter.');
  assert.ok(/^[0-9a-f-]{36}$/i.test(attempts[0].body.clientRequestId),
    'the send must carry a stable clientRequestId, got ' + attempts[0].body.clientRequestId);

  held.resolve();
  assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
    'the pending row must clear once the server history carries the message');
  assert.equal(await page.locator('#wf-input').inputValue(), '', 'the acknowledged send clears the submitted text');
  assert.equal(await page.locator('#wf-thread').innerText().then(t => t.includes('Make the loop tighter.')), true,
    'the settled history must render the message');
  assert.ok(released, 'the fixture must have answered the write');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a double click and an Enter press during flight submit exactly one write', async () => {
  reset();
  seed('s-double', 'Double send', READY);
  const held = deferred();
  mock.send = async (body, req, res, id) => { await held.promise; defaultSend(id, body, res); };
  const { context, page, errors, writes } = await open();
  await openSession(page, 'Double send');
  await page.fill('#wf-input', 'Submit me once.');
  /* Two presses of the one send control plus Enter, all in the same task: the
     synchronous in-flight guard has to absorb the second and third submit. */
  await page.evaluate(() => {
    const send = document.getElementById('wf-send');
    send.click(); send.click();
    document.getElementById('wf-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(200);
  assert.equal(writesTo(writes, '/messages').length, 1, 'the same task must submit exactly one write');
  held.resolve();
  await page.waitForTimeout(200);
  assert.equal(writesTo(writes, '/messages').length, 1, 'a double click and an Enter press must not duplicate the write');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a lost acknowledgement keeps the same clientRequestId and is never auto-retried', async () => {
  reset();
  seed('s-lost', 'Lost ack', READY);
  const abortNext = { on: true };
  await (async () => {
    const { context, page, errors, writes } = await open();
    await page.route(/\/messages$/, route => {
      if (abortNext.on) { abortNext.on = false; return route.abort('connectionfailed'); }
      return route.continue();
    });
    await openSession(page, 'Lost ack');
    await sendText(page, 'One unconfirmed write.');

    assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
      'a lost response must read Delivery unconfirmed');
    assert.equal(await page.locator('[data-pending-delivery="send:unknown"]').innerText().then(t => /Delivery unconfirmed/.test(t)), true,
      'the unconfirmed row must name the state honestly');
    assert.ok(/Delivery unconfirmed/.test(await page.locator('#wf-hint').innerText()),
      'the hint must say the delivery is unconfirmed and not retried automatically');
    assert.equal(await page.locator('#wf-input').inputValue(), 'One unconfirmed write.', 'the draft must survive the unknown result');
    await page.waitForTimeout(400);
    assert.equal(writesTo(writes, '/messages').length, 1, 'an uncertain write must never be replayed on its own');

    const first = writesTo(writes, '/messages')[0].body;
    /* The reader retries the identical text: the same id is reused, so the
       bridge de-duplicates instead of creating a second turn. */
    await sendText(page, 'One unconfirmed write.');
    assert.ok(await until(() => writesTo(writes, '/messages').length === 2), 'the reader retry must reach the fixture');
    const second = writesTo(writes, '/messages')[1].body;
    assert.equal(second.clientRequestId, first.clientRequestId, 'a retry of the same text must reuse the same clientRequestId');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
      'the acknowledged retry must settle once history carries it');
    assert.ok(await until(() => writesTo(writes, '/messages').length === 2), 'the retry must never be auto-repeated');
    const own = errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e));
    assert.deepEqual(own, [], 'the page must raise no uncaught error for the lost response');
    await context.close();
  })();
});

test('server history that already carries the id settles a lost acknowledgement without a resend', async () => {
  reset();
  seed('s-history', 'History settles', READY);
  await (async () => {
    const { context, page, errors } = await open();
    let attempts = 0;
    await page.route(/\/messages$/, route => {
      attempts += 1;
      const body = route.request().postDataJSON();
      const s = mock.sessions.get('s-history');
      /* The bridge applied the write; only the answer was lost. */
      s.messages.push({ id: randomUUID(), role: 'user', content: body.text, createdAt: Date.now(), clientRequestId: body.clientRequestId });
      s.activeTurn = runningTurn({ id: 'turn-history', clientRequestId: body.clientRequestId });
      return route.abort('connectionfailed');
    });
    await openSession(page, 'History settles');
    await sendText(page, 'Applied but unanswered.');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
      'the lost answer must show as unconfirmed first');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
      'the server history that carries the id must settle the row');
    assert.equal(attempts, 1, 'settling from history must never resend the write');
    assert.equal(await page.locator('#wf-input').inputValue(), '', 'the settled message clears the submitted text');
    const own = errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e));
    assert.deepEqual(own, []);
    await context.close();
  })();
});

test('an expired token replays the same body and id exactly once', async () => {
  reset();
  seed('s-auth', 'Token replay', READY);
  const { context, page, errors, writes } = await open();
  await openSession(page, 'Token replay');
  writes.length = 0;
  mock.token = TOKEN_NEW;
  await sendText(page, 'Carry on.');
  assert.ok(await until(() => writesTo(writes, '/messages').some(call => call.token === TOKEN_NEW)), 'the retry must carry the refreshed token');
  const attempted = writesTo(writes, '/messages');
  assert.equal(attempted.length, 2, 'one refusal and exactly one replay may be attempted, saw ' + attempted.length);
  assert.equal(attempted[0].body.clientRequestId, attempted[1].body.clientRequestId, 'the auth replay must reuse the same clientRequestId');
  assert.equal(mock.sessions.get('s-auth').messages.filter(m => m.content === 'Carry on.').length, 1,
    'the write must be applied exactly once');
  assert.ok(await until(async () => await page.locator('#wf-input').inputValue() === ''), 'the confirmed send clears the composer');
  /* The 403 refusal and the inline-style report the fresh-document parse of
     the token refresh provokes under this fixture's strict CSP are expected;
     no script error is. */
  assert.deepEqual(errors.filter(e => !/401|403|Failed to load resource|style-src/.test(e)), []);
  await context.close();
});

test('a conversation switch while a send is in flight leaves the other conversation untouched', async () => {
  reset();
  seed('s-alpha', 'Alpha send', READY);
  seed('s-beta', 'Beta idle', { messages: [{ id: 'mb', role: 'assistant', content: 'Hi.' }], activeTurn: null });
  const held = deferred();
  mock.send = async (body, req, res, id) => { await held.promise; defaultSend(id, body, res); };
  const { context, page, errors, writes } = await open();
  await openSession(page, 'Alpha send');
  await sendText(page, 'Alpha only.');
  assert.ok(await until(() => writesTo(writes, '/messages').length === 1), 'the alpha write must be in flight');

  await openSession(page, 'Beta idle');
  assert.equal(await page.locator('[data-pending-delivery]').count(), 0, "alpha's pending row must not render under beta");
  await page.fill('#wf-input', 'Beta typing must survive.');
  held.resolve();
  assert.ok(await until(async () => !/Loading/.test(await page.locator('#wf-status').innerText())), 'the switch settles');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#wf-input').inputValue(), 'Beta typing must survive.', "alpha's acknowledgement must not clear the beta draft");
  assert.equal(writesTo(writes, '/messages').length, 1, 'the cross-session acknowledgement must not write again');
  /* Back in alpha: its own write is settled there, and beta's draft stayed in beta. */
  await openSession(page, 'Alpha send');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
    "alpha's own row must settle in alpha");
  await openSession(page, 'Beta idle');
  assert.equal(await page.locator('#wf-input').inputValue(), 'Beta typing must survive.', "beta's draft must still be beta's alone");
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a reload while a send is pending restores the row and reuses the same id', async () => {
  reset();
  seed('s-reload', 'Reload pending', READY);
  await (async () => {
    const { context, page, errors, writes } = await open();
    await page.route(/\/messages$/, route => route.abort('connectionfailed'));
    await openSession(page, 'Reload pending');
    await sendText(page, 'Survive the reload.');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
      'the lost write must be unconfirmed before the reload');
    const stored = JSON.parse(await page.evaluate(() => window.localStorage.getItem('wayfarer.pending')) || 'null');
    assert.ok(stored && stored.sends && stored.sends['s-reload'], 'the pending record must be journaled in this browser');
    const id = stored.sends['s-reload'].id;
    assert.ok(id && !/token|nonce|secret/i.test(JSON.stringify(stored)), 'the journal must hold no token');

    await page.unroute(/\/messages$/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    writes.length = 0;
    await page.waitForSelector('#wf-status');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
      'the pending row must be restored after the reload');
    assert.ok(/Delivery unconfirmed/.test(await page.locator('#wf-hint').innerText()),
      'the restored hint must still name the unconfirmed delivery');
    assert.equal(await page.locator('#wf-input').inputValue(), 'Survive the reload.', 'the draft must be restored with the pending record');

    await sendText(page, 'Survive the reload.');
    assert.ok(await until(() => writesTo(writes, '/messages').length === 1), 'the restored retry must reach the fixture');
    assert.equal(writesTo(writes, '/messages')[0].body.clientRequestId, id, 'the restored retry must reuse the journaled id');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
      'the acknowledged retry must settle');
    assert.deepEqual(errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e)), []);
    await context.close();
  })();
});

test('typing that changed during flight is never erased by the acknowledgement', async () => {
  reset();
  seed('s-typing', 'Typing race', READY);
  const held = deferred();
  mock.send = async (body, req, res, id) => { await held.promise; defaultSend(id, body, res); };
  const { context, page, errors, writes } = await open();
  await openSession(page, 'Typing race');
  await sendText(page, 'First message.');
  await until(() => writesTo(writes, '/messages').length === 1);
  await page.fill('#wf-input', 'A newer draft must survive.');
  held.resolve();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#wf-input').inputValue(), 'A newer draft must survive.',
    'the acknowledgement must only clear the exact text it submitted');
  const stored = JSON.parse(await page.evaluate(() => window.localStorage.getItem('wayfarer.drafts')) || 'null');
  assert.equal(stored['s-typing'] && stored['s-typing'].text, 'A newer draft must survive.', 'the newer draft must stay in the draft store');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('an unconfirmed steer is never answered by starting a new turn, even after the turn ends', async () => {
  reset();
  seed('s-steer-gone', 'Steer race', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  await (async () => {
    const { context, page, errors, writes } = await open();
    await page.route(/\/steer$/, route => route.abort('connectionfailed'));
    await openSession(page, 'Steer race');
    await sendText(page, 'Steer into the running turn.');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery="steer:waiting"]').count() === 1),
      'the lost steer must show as unconfirmed');

    /* The running turn ends while the client still has no outcome. */
    mock.sessions.get('s-steer-gone').activeTurn = null;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(300);

    await sendText(page, 'Steer into the running turn.');
    /* The same-text press retried the exact steer (a second /steer write); wait
       for that retry to settle before the next press, so the composer's own
       in-flight suppression is not what the next assertion sees. */
    assert.ok(await until(async () => await page.locator('[data-pending-delivery="steer:waiting"]').count() === 1),
      'the retried steer must settle back into the unconfirmed state');
    await sendText(page, 'A brand new message that must not be sent.');
    await page.waitForTimeout(300);
    assert.equal(writesTo(writes, '/turns').length, 0, 'a pending steer must never be answered by starting a new turn');
    assert.equal(writesTo(writes, '/messages').length, 0, 'a pending steer must never become a normal message write');
    assert.ok(/unconfirmed|not confirmed/.test(await page.locator('#wf-hint').innerText()),
      'the hint must keep naming the unconfirmed steer, saw: ' + await page.locator('#wf-hint').innerText());
    const own = errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e));
    assert.deepEqual(own, []);
    await context.close();
  })();
});

test('accepted and queued are named as the provider acknowledgement, not as completion', async () => {
  reset();
  seed('s-steer-ack', 'Steer ack', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  const { context, page, errors } = await open();
  await openSession(page, 'Steer ack');
  await sendText(page, 'Tighten it.');
  assert.ok(await until(async () => /Steering accepted by the provider/.test(await page.locator('#wf-hint').innerText())),
    'an accepted steer must be reported as the provider acknowledgement, saw: ' + await page.locator('#wf-hint').innerText());
  assert.ok(!/processed|completed|finished/i.test(await page.locator('#wf-hint').innerText()),
    'an acknowledgement must never claim the provider finished acting on it');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a permission card renders its full structured details with no object Object', async () => {
  reset();
  const prBody = '## Summary\n' + 'Detailed change description. '.repeat(300); // ~8 KB
  seed('s-perm', 'Approval card', {
    messages: [{ id: 'm1', role: 'assistant', content: 'Ready.' }],
    interactions: [{
      id: 'i-perm', sessionId: 's-perm', turnId: 't-perm', provider: 'codex', kind: 'approval', nativeId: null,
      status: 'pending', action: 'Create pull request', message: 'Open a pull request on the repository.',
      answer: null, createdAt: Date.now(), resolvedAt: null, questions: [],
      details: {
        service: 'github', operation: 'pull_request_create', operationId: randomUUID(), target: 'acme/widgets',
        head: 'feat/dashboard', base: 'main', title: 'Wayfarer delivery hardening', expectedSha: 'a'.repeat(40),
        mergeMethod: null, commitTitle: null, commitMessage: null, draft: false, clearCache: null,
        body: prBody, buildContext: 'production', branch: 'feat/dashboard', nested: { files: ['a.js', 'b.js'], ok: true }
      }
    }]
  });
  const { context, page, errors } = await open();
  await openSession(page, 'Approval card');
  await page.waitForSelector('.wf-card[data-kind="permission"]');
  /* textContent, not innerText: the rendered detail must be compared exactly,
     including the leading and trailing whitespace of the raw PR body. */
  const card = await page.locator('.wf-card[data-kind="permission"]').textContent();
  assert.ok(card.includes('Create pull request'), 'the concrete operation must name the card');
  assert.ok(card.includes('pull_request_create'), 'the operation detail must render');
  assert.ok(card.includes('a'.repeat(40)), 'the expected head SHA must render in full');
  assert.ok(card.includes(prBody), 'the complete PR body must render without truncation');
  assert.ok(card.includes('"files"'), 'a nested object must render as JSON');
  assert.ok(!card.includes('[object Object]'), 'no detail may render as [object Object]');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('the mode hint distinguishes Build DSH implementation from Plan read-only', async () => {
  reset();
  seed('s-mode', 'Mode hint', READY);
  const { context, page, errors } = await open();
  await openSession(page, 'Mode hint');
  assert.equal(await page.locator('#wf-hint').innerText(),
    'Plan · read-only · choose Build to implement in this worktree',
    'Plan must read as read-only and point at Build for implementation');
  await page.click('#wf-mode-build');
  assert.equal(await page.locator('#wf-hint').innerText(),
    'Build · implementation available · DSH implements on request',
    'Build must state implementation availability and that DSH implements on request');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

/* ---- frozen request, target ownership, ordering and journal durability ---- */

test('a retried send reuses its frozen request and id across a reload and changed controls', async () => {
  reset();
  seed('s-freeze', 'Frozen request', READY);
  const { context, page, errors, writes } = await open();
  let aborted = false;
  await page.route(/\/messages$/, route => {
    if (aborted) return route.continue();
    aborted = true;
    return route.abort('connectionfailed');
  });
  await openSession(page, 'Frozen request');
  await revealRouteControls(page);
  await page.selectOption('#wf-provider', 'codex');
  await page.fill('#wf-model', 'gpt-6-astra');
  await page.selectOption('#wf-effort', 'high');
  await sendText(page, 'Freeze this request.');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
    'the lost write must be unconfirmed before the retry');
  const first = writesTo(writes, '/messages')[0].body;
  assert.equal(first.provider, 'codex');
  assert.equal(first.model, 'gpt-6-astra');
  assert.equal(first.effort, 'high');
  assert.equal(first.mode, 'plan');

  /* The controls move on while the write is unconfirmed, and the page reloads. */
  await page.selectOption('#wf-provider', 'claude');
  await page.fill('#wf-model', 'claude-opus-5');
  await page.selectOption('#wf-effort', 'low');
  writes.length = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#wf-status');

  await sendText(page, 'Freeze this request.');
  assert.ok(await until(() => writesTo(writes, '/messages').length === 1), 'the retry must reach the fixture');
  const retry = writesTo(writes, '/messages')[0].body;
  assert.equal(retry.clientRequestId, first.clientRequestId, 'the retry must reuse the frozen id');
  assert.equal(retry.provider, 'codex', 'the retry must keep the frozen provider, not the changed control');
  assert.equal(retry.model, 'gpt-6-astra', 'the retry must keep the frozen model, not the changed control');
  assert.equal(retry.effort, 'high', 'the retry must keep the frozen effort, not the changed control');
  assert.equal(retry.mode, 'plan', 'the retry must keep the frozen mode');
  assert.equal('allowEdits' in retry, false, 'the retry must not escalate into an edit turn');
  assert.deepEqual(errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e)), []);
  await context.close();
});

test('a retried send never escalates into an edit turn when the Build opt-in is set later', async () => {
  reset();
  seed('s-escalate', 'No escalation', READY);
  const { context, page, errors, writes } = await open();
  let aborted = false;
  await page.route(/\/messages$/, route => {
    if (aborted) return route.continue();
    aborted = true;
    return route.abort('connectionfailed');
  });
  await openSession(page, 'No escalation');
  await sendText(page, 'Plain plan message.');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
    'the lost write must be unconfirmed');
  const first = writesTo(writes, '/messages')[0].body;
  assert.equal(first.mode, 'plan');
  assert.equal('allowEdits' in first, false);

  /* The reader now opts into a direct DSH Build edit turn; the frozen plan retry must
     ignore it. The 1.8.10 opt-in only appears for a direct DSH pin, so select it first. */
  await page.click('#wf-mode-build');
  await revealRouteControls(page);
  await page.selectOption('#wf-provider', 'dsh');
  await page.check('#wf-allow-edits');
  await sendText(page, 'Plain plan message.');
  assert.ok(await until(() => writesTo(writes, '/messages').length === 2), 'the retry must reach the fixture');
  const retry = writesTo(writes, '/messages')[1].body;
  assert.equal(retry.clientRequestId, first.clientRequestId, 'the retry must reuse the frozen id');
  assert.equal(retry.mode, 'plan', 'the retry must keep the frozen mode, not the current Build mode');
  assert.equal('allowEdits' in retry, false, 'the retry must never escalate to an edit turn');
  assert.deepEqual(errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e)), []);
  await context.close();
});

test('an unknown normal send retries its own route and never becomes a steer when a poll finds a turn', async () => {
  reset();
  seed('s-order', 'Order guard', READY);
  const { context, page, errors, writes } = await open();
  let aborted = false;
  await page.route(/\/messages$/, route => {
    if (aborted) return route.continue();
    aborted = true;
    return route.abort('connectionfailed');
  });
  await openSession(page, 'Order guard');
  await sendText(page, 'Order guard message.');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
    'the lost write must be unconfirmed');
  const first = writesTo(writes, '/messages')[0].body;

  /* A poll discovers a running turn that this send did not start. */
  mock.sessions.get('s-order').activeTurn = runningTurn({ id: 'turn-other', clientRequestId: 'someone-else' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(400);
  assert.ok(await until(async () => /running/i.test(await page.locator('#wf-status').innerText())),
    'the poll must have surfaced the running turn, status was: ' + await page.locator('#wf-status').innerText());

  await sendText(page, 'Order guard message.');
  assert.ok(await until(() => writesTo(writes, '/messages').length === 2), 'the retry must reach the fixture');
  const second = writesTo(writes, '/messages')[1].body;
  assert.equal(second.clientRequestId, first.clientRequestId, 'the normal retry must reuse the frozen id');
  assert.equal(writesTo(writes, '/steer').length, 0, 'an unknown normal send must never be answered by steering');
  assert.equal(writesTo(writes, '/turns').length, 0, 'the retry must use the same message route');
  const own = errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e));
  assert.deepEqual(own, []);
  await context.close();
});

test('a lost acknowledgement whose write landed is de-duplicated by the same clientRequestId', async () => {
  reset();
  seed('s-dedupe', 'Dedupe write', READY);
  await (async () => {
    const { context, page, errors, writes } = await open();
    let applied = false;
    await page.route(/\/messages$/, route => {
      if (applied) return route.continue();
      applied = true;
      const body = route.request().postDataJSON();
      const session = mock.sessions.get('s-dedupe');
      session.messages.push({ id: randomUUID(), role: 'user', content: body.text, createdAt: Date.now(), clientRequestId: body.clientRequestId });
      session.activeTurn = runningTurn({ id: 'turn-dedupe', clientRequestId: body.clientRequestId });
      return route.abort('connectionfailed');
    });
    await openSession(page, 'Dedupe write');
    await sendText(page, 'Applied once.');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
      'the lost answer must read Delivery unconfirmed');
    await sendText(page, 'Applied once.');
    assert.ok(await until(() => writesTo(writes, '/messages').length === 2), 'the retry must reach the fixture');
    const [first, second] = writesTo(writes, '/messages').map(entry => entry.body);
    assert.equal(second.clientRequestId, first.clientRequestId, 'the retry must reuse the id');
    const landed = mock.sessions.get('s-dedupe').messages.filter(message => message.clientRequestId === first.clientRequestId);
    assert.equal(landed.length, 1, 'the bridge must de-duplicate the repeated clientRequestId');
    assert.equal(writesTo(writes, '/steer').length, 0, 'the retry must never steer');
    assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
      'the server history that carries the id must settle the row');
    const own = errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e));
    assert.deepEqual(own, []);
    await context.close();
  })();
});

test('a queued steering receipt is named Queued and never Accepted by provider', async () => {
  reset();
  seed('s-queued-name', 'Queued steer', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  mock.steer = (body, req, res, id) => json(res, 200, { sessionId: id, turnId: body.expectedTurnId, steering: { id: body.id, status: 'queued' } });
  const { context, page, errors } = await open();
  await openSession(page, 'Queued steer');
  await sendText(page, 'Queue this.');
  assert.ok(await until(async () => /Steering queued by the provider/.test(await page.locator('#wf-hint').innerText())),
    'a queued receipt must say queued, saw: ' + await page.locator('#wf-hint').innerText());
  const hint = await page.locator('#wf-hint').innerText();
  assert.ok(!/Accepted by provider/.test(hint), 'a queued receipt must not be labelled accepted, saw: ' + hint);
  assert.ok(!/processed|completed|finished|acted/i.test(hint), 'queued must not claim the provider acted or did not act, saw: ' + hint);
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a full pending-delivery journal refuses a new send and keeps every old id', async () => {
  reset();
  seed('s-jam', 'Full journal', READY);
  const init = () => {
    const sends = {};
    for (let index = 0; index < 24; index += 1) {
      sends['s-held-' + index] = { id: 'held-id-' + index, text: 'held ' + index, status: 'waiting', at: 1000 + index,
        request: { provider: 'auto', model: null, mode: 'plan', effort: null, allowEdits: false } };
    }
    window.localStorage.setItem('wayfarer.pending', JSON.stringify({ steering: {}, sends }));
  };
  const { context, page, errors, writes } = await open({ init });
  await openSession(page, 'Full journal');
  await sendText(page, 'This must not be sent.');
  await page.waitForTimeout(300);
  assert.equal(writesTo(writes, '/messages').length, 0, 'a full journal must not start a write');
  assert.ok(/unconfirmed deliveries \(limit 24\)/.test(await page.locator('#wf-status').innerText()),
    'the refusal must name the full journal, status was: ' + await page.locator('#wf-status').innerText());
  assert.equal(await page.locator('#wf-input').inputValue(), 'This must not be sent.', 'the draft must be kept');
  assert.equal(await page.locator('[data-pending-delivery]').count(), 0, 'no phantom pending row may be left');
  const stored = JSON.parse(await page.evaluate(() => window.localStorage.getItem('wayfarer.pending')));
  assert.equal(Object.keys(stored.sends).length, 24, 'no old id may be silently evicted');
  assert.ok(stored.sends['s-held-0'] && stored.sends['s-held-23'], 'every old record must be retained');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a browser that cannot persist the record refuses the send and keeps the draft', async () => {
  reset();
  seed('s-nostore', 'No store', READY);
  const init = () => {
    const proto = window.Storage && window.Storage.prototype;
    if (proto) proto.setItem = function () { throw new Error('quota'); };
  };
  const { context, page, errors, writes } = await open({ init });
  await openSession(page, 'No store');
  await sendText(page, 'Not durable.');
  await page.waitForTimeout(300);
  assert.equal(writesTo(writes, '/messages').length, 0, 'a write whose id cannot be remembered must not start');
  assert.ok(/nothing was sent/.test(await page.locator('#wf-status').innerText()),
    'the refusal must be explicit, status was: ' + await page.locator('#wf-status').innerText());
  assert.equal(await page.locator('#wf-input').inputValue(), 'Not durable.', 'the draft must be kept');
  assert.equal(await page.locator('[data-pending-delivery]').count(), 0, 'no phantom pending row may be left');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('the default message route is used when the bridge advertises no override', async () => {
  reset();
  seed('s-legacy', 'Legacy route', READY);
  const { context, page, errors, writes } = await open({ path: '/dashboard-legacy' });
  await openSession(page, 'Legacy route');
  await sendText(page, 'Default route.');
  assert.ok(await until(() => writesTo(writes, '/turns').length === 1), 'the default route must be /turns, saw ' + JSON.stringify(writes.map(w => w.path)));
  assert.equal(writesTo(writes, '/messages').length, 0, 'no unadvertised route may be used');
  const body = writesTo(writes, '/turns')[0].body;
  assert.ok(/^[0-9a-f-]{36}$/i.test(body.clientRequestId), 'the default route must still carry a clientRequestId');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery^="send:"]').count() === 0),
    'the default route must settle its pending row from history');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a conversation created for a first send is not adopted into a view the reader left', async () => {
  reset();
  mock.createHold = deferred();
  const { context, page, errors, writes } = await open();
  await page.fill('#wf-input', 'Fresh first send.');
  await page.click('#wf-send');
  assert.ok(await until(() => mock.calls.some(call => call.method === 'POST' && call.path === '/sessions')),
    'the first send must create the conversation');
  /* The reader leaves the conversation view before the creation response lands. */
  await page.click('#wf-view-native');
  mock.createHold.resolve();
  assert.ok(await until(() => writesTo(writes, '/messages').length === 1), 'the write must still be posted');
  const posted = writesTo(writes, '/messages')[0].path;
  assert.ok(/\/sessions\/s-created-1\/messages$/.test(posted), 'the write must go to the created conversation, saw ' + posted);
  assert.ok((await page.locator('#wf-crumb').innerText()).includes('No conversation selected'),
    'the reader own view must not be stolen, crumb was: ' + await page.locator('#wf-crumb').innerText());
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a send while the page token is stale reconnects and completes without a reload', async () => {
  reset();
  seed('s-reauth', 'Reauth send', READY);
  const { context, page, errors, writes } = await open();
  await openSession(page, 'Reauth send');
  /* The bridge rotates its token, but the refresh still templates the old one,
     so the refusal persists and the page is marked stale. */
  mock.serveToken = NONCE;
  mock.token = TOKEN_NEW;
  await sendText(page, 'Reconnect and send.');
  assert.ok(await until(() => writesTo(writes, '/messages').length >= 1), 'the send must reach the bridge');
  assert.ok(await until(async () => /Reload to reconnect/.test(await page.locator('#wf-status').innerText())),
    'the page must be marked stale, status was: ' + await page.locator('#wf-status').innerText());
  assert.equal(await page.locator('#wf-input').inputValue(), 'Reconnect and send.', 'the draft must survive the stale refusal');

  /* The bridge accepts this page token again: a send reconnects in place. */
  mock.token = NONCE;
  await sendText(page, 'Reconnect and send.');
  assert.ok(await until(() => writesTo(writes, '/messages').length >= 2), 'the retry must reach the bridge');
  assert.ok(await until(async () => !/Reload to reconnect/.test(await page.locator('#wf-status').innerText())),
    'the reconnect must clear the stale status, status was: ' + await page.locator('#wf-status').innerText());
  assert.ok(await until(async () => await page.locator('#wf-input').inputValue() === ''),
    'the confirmed send must clear the composer');
  const own = errors.filter(e => !/403|Failed to load resource|net::/.test(e));
  assert.deepEqual(own, []);
  await context.close();
});

/* ---- steering and receipt retry under an already-stale or retired control ---- */

test('a page already marked stale still steers the running turn and reconnects on send', async () => {
  reset();
  seed('s-steer-auth', 'Steer reconnect', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  const { context, page, errors, writes } = await open();
  await openSession(page, 'Steer reconnect');
  assert.ok(await until(async () => /Sends to the running provider/.test(await page.locator('#wf-hint').innerText())),
    'the running turn must be reported as steerable first, hint was: ' + await page.locator('#wf-hint').innerText());

  /* The page is ALREADY stale: the bridge rotated its token but keeps serving the
     old one from /dashboard, so the background poll's one refresh cannot recover
     and marks the page stale while the turn keeps running. */
  mock.token = TOKEN_NEW;
  mock.serveToken = NONCE;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.ok(await until(async () => /Reload to reconnect/.test(await page.locator('#wf-status').innerText())),
    'the poll refusal must mark the page stale, status was: ' + await page.locator('#wf-status').innerText());

  /* The regression: a stale token must not disable the one send control while an
     otherwise-steerable turn is running. The transport owns the reconnect. */
  await page.fill('#wf-input', 'Steer after reconnect.');
  assert.equal(await page.locator('#wf-send').isEnabled(), true,
    'a stale page token must not disable steering into the running turn');

  /* The bridge accepts this page token again: pressing send renews and steers. */
  mock.token = NONCE;
  mock.serveToken = null;
  await page.click('#wf-send');
  assert.ok(await until(() => writesTo(writes, '/steer').length >= 1),
    'the steer must reach the bridge, saw ' + JSON.stringify(writes.map(w => w.path)));
  assert.equal(writesTo(writes, '/turns').length, 0, 'a running turn must never be replaced by a new turn');
  assert.equal(writesTo(writes, '/messages').length, 0, 'a running turn must never be answered by a normal message write');
  assert.ok(await until(async () => !/Reload to reconnect/.test(await page.locator('#wf-status').innerText())),
    'the accepted steer must clear the stale mark, status was: ' + await page.locator('#wf-status').innerText());
  assert.ok(await until(async () => /Steering accepted by the provider/.test(await page.locator('#wf-hint').innerText())),
    'the steer must be acknowledged, hint was: ' + await page.locator('#wf-hint').innerText());
  const own = errors.filter(e => !/403|Failed to load resource|net::|style-src/.test(e));
  assert.deepEqual(own, []);
  await context.close();
});

test('an unresolved normal send stays retryable under a running turn the bridge will not steer', async () => {
  reset();
  seed('s-nonsteer', 'Retired control', READY);
  const { context, page, errors, writes } = await open();
  let aborted = false;
  await page.route(/\/messages$/, route => {
    if (aborted) return route.continue();
    aborted = true;
    return route.abort('connectionfailed');
  });
  await openSession(page, 'Retired control');
  await sendText(page, 'Retry under a stopped control.');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery="send:unknown"]').count() === 1),
    'the lost write must be unconfirmed');
  const first = writesTo(writes, '/messages')[0].body;

  /* A poll discovers a running turn the bridge reports as NOT steerable: the one
     send control is retired, but the exact frozen receipt still retries. */
  mock.sessions.get('s-nonsteer').activeTurn = runningTurn({ id: 'turn-nonsteer',
    steering: { available: false, provider: 'agy', reason: 'AGY does not accept steering' } });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.ok(await until(async () => /Delivery unconfirmed/.test(await page.locator('#wf-hint').innerText())),
    'the pending normal send must still own the hint, hint was: ' + await page.locator('#wf-hint').innerText());

  /* sendText asserts the send control is enabled: the receipt, not the retired
     steering control, is what keeps it usable. */
  await sendText(page, 'Retry under a stopped control.');
  assert.ok(await until(() => writesTo(writes, '/messages').length === 2), 'the frozen retry must reach the fixture');
  const second = writesTo(writes, '/messages')[1].body;
  assert.equal(second.clientRequestId, first.clientRequestId, 'the retry must reuse the frozen clientRequestId');
  assert.equal(writesTo(writes, '/steer').length, 0, 'a retired steering control must not convert the frozen receipt into a steer');
  assert.equal(writesTo(writes, '/turns').length, 0, 'the retry must keep its own message route');
  assert.deepEqual(errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e)), []);
  await context.close();
});

test('an unresolved old steer keeps retrying under a running turn the bridge will not steer', async () => {
  reset();
  seed('s-oldsteer', 'Old steer', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }],
    activeTurn: runningTurn({ id: 'turn-original' }) });
  const { context, page, errors, writes } = await open();
  await page.route(/\/steer$/, route => route.abort('connectionfailed'));
  await openSession(page, 'Old steer');
  await sendText(page, 'Hold that thought.');
  assert.ok(await until(async () => await page.locator('[data-pending-delivery="steer:waiting"]').count() === 1),
    'the lost steer must show as unconfirmed');
  const first = writesTo(writes, '/steer')[0].body;

  /* The bridge now reports a running turn that will not accept steering. */
  mock.sessions.get('s-oldsteer').activeTurn = runningTurn({ id: 'turn-replaced',
    steering: { available: false, provider: 'agy', reason: 'AGY does not accept steering' } });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.ok(await until(async () => /waiting for the bridge/.test(await page.locator('#wf-hint').innerText())),
    'the unresolved steer must keep owning the hint, hint was: ' + await page.locator('#wf-hint').innerText());

  await sendText(page, 'Hold that thought.');
  assert.ok(await until(() => writesTo(writes, '/steer').length === 2), 'the steer retry must reach the fixture');
  const second = writesTo(writes, '/steer')[1].body;
  assert.equal(second.id, first.id, 'the retry must reuse the steering idempotency id');
  assert.equal(second.expectedTurnId, first.expectedTurnId, 'the retry must keep the original expected turn, never a new one');
  assert.equal(writesTo(writes, '/turns').length, 0, 'an unresolved steer must never become a new turn');
  assert.equal(writesTo(writes, '/messages').length, 0, 'an unresolved steer must never become a normal message');
  assert.deepEqual(errors.filter(e => !/ERR_CONNECTION_FAILED|Failed to load resource|net::/.test(e)), []);
  await context.close();
});

/* ---- the created session's journal and the New draft it owns ---- */

test('a first send refuses the turn when the created conversation cannot be journaled', async () => {
  reset();
  mock.createHold = deferred();
  const init = () => {
    const proto = window.Storage && window.Storage.prototype;
    if (!proto) return;
    const real = proto.setItem;
    window.__failPendingWrite = false;
    proto.setItem = function (key, value) {
      if (window.__failPendingWrite && key === 'wayfarer.pending') throw new Error('quota');
      return real.call(this, key, value);
    };
  };
  const { context, page, errors, writes } = await open({ init });
  await page.fill('#wf-input', 'First from New.');
  await page.click('#wf-send');
  assert.ok(await until(() => mock.calls.some(call => call.method === 'POST' && call.path === '/sessions')),
    'the first send must create the conversation');
  /* The real session id cannot be persisted: the turn must never be posted. */
  await page.evaluate(() => { window.__failPendingWrite = true; });
  mock.createHold.resolve();
  await page.waitForTimeout(400);
  assert.equal(writesTo(writes, '/messages').length, 0, 'the turn must not be posted when the created target cannot be journaled');
  assert.equal(writesTo(writes, '/turns').length, 0, 'no route may carry the unjournaled turn');
  assert.ok(/was not sent|kept in the box/.test(await page.locator('#wf-status').innerText()),
    'the refusal must be explicit, status was: ' + await page.locator('#wf-status').innerText());
  assert.equal(await page.locator('#wf-input').inputValue(), 'First from New.', 'the draft must be kept');
  assert.equal(await page.locator('[data-pending-delivery]').count(), 0, 'no phantom pending row may be left');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a conversation created for a first send never steals a newer New draft', async () => {
  reset();
  mock.createHold = deferred();
  const { context, page, errors, writes } = await open();
  assert.ok((await page.locator('#wf-crumb').innerText()).includes('No conversation selected'), 'the page must start on New');
  await page.fill('#wf-input', 'First from New.');
  await page.click('#wf-send');
  assert.ok(await until(() => mock.calls.some(call => call.method === 'POST' && call.path === '/sessions')),
    'the first send must create the conversation');

  /* The reader leaves the New composer view while the create is in flight, then
     comes back and types a NEWER draft before the create lands. The view change
     bumps the generation the in-flight create captured. */
  await page.click('#wf-view-native');
  await page.click('#wf-view-wayfarer');
  assert.ok((await page.locator('#wf-crumb').innerText()).includes('No conversation selected'),
    'the reader must be back on the New composer');
  await page.fill('#wf-input', 'Newer draft typed after leaving.');
  await page.waitForTimeout(250);

  mock.createHold.resolve();
  assert.ok(await until(() => writesTo(writes, '/messages').length === 1), 'the created conversation must still receive the write');
  const posted = writesTo(writes, '/messages')[0].path;
  assert.ok(/\/sessions\/s-created-1\/messages$/.test(posted), 'the write must go to the created conversation, saw ' + posted);
  const storedDrafts = JSON.parse(await page.evaluate(() => window.localStorage.getItem('wayfarer.drafts')) || '{}');
  assert.equal(storedDrafts.new && storedDrafts.new.text, 'Newer draft typed after leaving.',
    'the newer New draft must not be cleared by the resolving create');
  assert.ok(!(storedDrafts['s-created-1'] && storedDrafts['s-created-1'].text === 'Newer draft typed after leaving.'),
    'the newer New draft must not be moved into the created conversation');
  assert.equal(await page.locator('#wf-input').inputValue(), 'Newer draft typed after leaving.',
    'the reader must still see their newer draft');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

/* ---- draft association is synchronous; only storage is debounced ---- */

test('a switch in the same task as typing keeps Beta text in Beta and never leaks it', async () => {
  reset();
  seed('s-alpha', 'Alpha fast', READY);
  seed('s-beta', 'Beta fast', READY);
  const { context, page, errors } = await open();
  await openSession(page, 'Beta fast');

  /* Type in Beta and switch away in the SAME browser task, well before the 180ms
     draft debounce fires. The text is already associated with Beta by then. */
  await page.evaluate(() => {
    const input = document.getElementById('wf-input');
    input.value = 'Beta typing must survive.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const row = Array.from(document.querySelectorAll('.wf-item')).find(el => el.textContent.includes('Alpha fast'));
    row.click();
  });
  assert.ok(await until(async () => (await page.locator('#wf-crumb').innerText()).includes('Alpha fast')),
    'the switch must land on Alpha, crumb was: ' + await page.locator('#wf-crumb').innerText());

  /* The debounced storage write lands under Alpha; the association must not. */
  await page.waitForFunction(() => {
    const stored = JSON.parse(window.localStorage.getItem('wayfarer.drafts') || '{}');
    return stored['s-beta'] && stored['s-beta'].text === 'Beta typing must survive.';
  });
  const stored = JSON.parse(await page.evaluate(() => window.localStorage.getItem('wayfarer.drafts')) || '{}');
  assert.equal(stored['s-beta'].text, 'Beta typing must survive.', 'Beta must keep its own draft');
  assert.ok(!(stored['s-alpha'] && stored['s-alpha'].text === 'Beta typing must survive.'),
    'Alpha must never receive Beta text');
  assert.ok(!(stored.new && stored.new.text === 'Beta typing must survive.'),
    'the New draft must never receive Beta text');

  /* Returning to Beta restores exactly the Beta text; Alpha never shows it. */
  await openSession(page, 'Beta fast');
  assert.equal(await page.locator('#wf-input').inputValue(), 'Beta typing must survive.');
  await openSession(page, 'Alpha fast');
  assert.ok(!(await page.locator('#wf-input').inputValue()).includes('Beta typing must survive.'),
    'Alpha must not show Beta text');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});

test('a switch in the same task as typing on New keeps the text under New and never leaks it', async () => {
  reset();
  seed('s-alpha', 'Alpha fast', READY);
  /* The boot list read answers empty, so the reader is on the New composer while
     the next list read still fills the rail. */
  mock.listEmptyRounds = 1;
  const { context, page, errors } = await open();
  assert.ok(await until(async () => await page.locator('.wf-item:has-text("Alpha fast")').count() === 1),
    'the rail must list the conversation');
  assert.ok((await page.locator('#wf-crumb').innerText()).includes('No conversation selected'),
    'the page must start on New');

  await page.evaluate(() => {
    const input = document.getElementById('wf-input');
    input.value = 'New view draft.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const row = Array.from(document.querySelectorAll('.wf-item')).find(el => el.textContent.includes('Alpha fast'));
    row.click();
  });
  assert.ok(await until(async () => (await page.locator('#wf-crumb').innerText()).includes('Alpha fast')),
    'the switch must land on Alpha, crumb was: ' + await page.locator('#wf-crumb').innerText());
  await page.waitForFunction(() => {
    const stored = JSON.parse(window.localStorage.getItem('wayfarer.drafts') || '{}');
    return stored.new && stored.new.text === 'New view draft.';
  });
  const stored = JSON.parse(await page.evaluate(() => window.localStorage.getItem('wayfarer.drafts')) || '{}');
  assert.equal(stored.new.text, 'New view draft.', 'the New draft must keep its own text');
  assert.ok(!(stored['s-alpha'] && stored['s-alpha'].text === 'New view draft.'),
    'Alpha must never receive the New draft text');
  assert.deepEqual(errors.filter(e => !/ERR_/.test(e)), []);
  await context.close();
});
