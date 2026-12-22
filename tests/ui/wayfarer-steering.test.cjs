'use strict';
/* wayfarer-steering.test.cjs — bounded headless regression for the compact
 * Wayfarer turn-steering UI in bridge-ui/wayfarer.js + bridge-ui/wayfarer.css.
 *
 * The real UI files are served from a throwaway loopback origin that carries the
 * bridge CSP, behind a minimal /dashboard/api/chat mock. No real model request,
 * no network, no bridge, no backend edit.
 *
 * What this suite owns:
 *   - a supported running turn (activeTurn.steering.available === true) keeps the
 *     composer typeable and turns the one send control into "Steer current turn";
 *   - a steer press POSTs /sessions/:id/steer with {text,id,expectedTurnId} and
 *     never creates a turn or cancels the running one;
 *   - an accepted/queued ack clears only the submitted draft and reports it;
 *   - a failed steer preserves the draft with a clear error;
 *   - a turn the bridge reports as not steerable keeps send disabled with the
 *     bridge's reason while the textarea stays usable;
 *   - an unknown network result keeps waiting, retries the same submission id for
 *     the same text and only a changed text gets a new id;
 *   - a session switch or a turn completing while a steer is in flight never
 *     touches the other conversation's draft and never starts a new turn.
 *
 * Run it alone with:  node --test tests/ui/wayfarer-steering.test.cjs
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
const NONCE = 'wf-steering-nonce-7c2a94e1b5d8036f';
const CSP = "default-src 'none'; script-src 'nonce-" + NONCE + "'; style-src 'nonce-" + NONCE + "'; connect-src 'self';"
  + " font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP };
const CAPABILITIES = { codex: true, claude: true, deepseek: true, agy: true, dsh: true };
const PROJECT = { id: '2f4a1c83-0b6d-4e21-8c55-9a7d3e6f0b12', name: 'Atlas', createdAt: 1757000000000, updatedAt: 1757000000000 };
const mock = {
  sessions: new Map(), order: [], calls: [],
  /* One steer responder per test: (body, req, res) => void | Promise<void>. */
  steer: null
};

function json(res, status, payload) {
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8' }, HEADERS));
  res.end(JSON.stringify(payload));
}
function seed(id, title, extra) {
  mock.sessions.set(id, Object.assign({ id, title, messages: [], activeTurn: null }, extra || {}));
  if (mock.order.indexOf(id) < 0) mock.order.unshift(id);
}
function detail(id) {
  const s = mock.sessions.get(id);
  if (!s) return null;
  const session = { id: s.id, title: s.title, messages: s.messages, activeTurn: s.activeTurn };
  if (Array.isArray(s.steeringReceipts)) session.steeringReceipts = s.steeringReceipts;
  return { session, interactions: [], pendingInteractions: [], partialText: null, storeError: null };
}
function runningTurn(extra) {
  return Object.assign({
    id: 'turn-steer-1', status: 'running', waitingForUser: false,
    provider: 'codex', model: 'gpt-6-astra',
    steering: { available: true, provider: 'codex' },
    trajectory: [{ id: 'att-1', model: 'gpt-6-astra', status: 'running', startedAt: Date.now() - 3000, durationMs: null, activity: [] }]
  }, extra || {});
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
  mock.sessions = new Map(); mock.order = []; mock.calls = []; mock.steer = null;
}
function callsTo(tail) { return mock.calls.filter(call => call.path.endsWith(tail)); }

/* --------------------------------------------------------------- the server */
const server = http.createServer(async (req, res) => {
  const route = new URL(req.url, 'http://127.0.0.1').pathname;
  if (route === '/' || route === '/dashboard') {
    res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, HEADERS));
    res.end(fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8').replaceAll('__NONCE__', NONCE));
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
  if (req.headers['x-dashboard-token'] !== NONCE) { json(res, 403, { error: { code: 'chat_forbidden', message: 'token' } }); return; }
  const rest = route.slice(CHAT.length);
  if (rest === '/sessions' && req.method === 'GET') {
    json(res, 200, { sessions: mock.order.map(key => { const s = mock.sessions.get(key); return { id: s.id, title: s.title, updatedAt: Date.now() }; }), capabilities: CAPABILITIES });
    return;
  }
  if (rest === '/projects' && req.method === 'GET') { json(res, 200, { projects: [PROJECT] }); return; }
  const steerMatch = /^\/sessions\/([^/]+)\/steer$/.exec(rest);
  if (steerMatch && req.method === 'POST') {
    const id = decodeURIComponent(steerMatch[1]);
    let body = {};
    try { body = await readJson(req); } catch (error) { body = {}; }
    mock.calls.push({ method: req.method, path: rest, body });
    if (mock.steer) { await mock.steer(body, req, res, id); return; }
    json(res, 200, { sessionId: id, turnId: body.expectedTurnId || 'turn-steer-1', steering: { id: body.id, status: 'accepted' } });
    return;
  }
  const turnMatch = /^\/sessions\/([^/]+)\/turns$/.exec(rest);
  if (turnMatch && req.method === 'POST') {
    let body = {};
    try { body = await readJson(req); } catch (error) { body = {}; }
    mock.calls.push({ method: req.method, path: rest, body });
    json(res, 202, { sessionId: decodeURIComponent(turnMatch[1]), turnId: 'turn-new-1' });
    return;
  }
  const cancelMatch = /^\/sessions\/([^/]+)\/cancel$/.exec(rest);
  if (cancelMatch && req.method === 'POST') {
    let body = {};
    try { body = await readJson(req); } catch (error) { body = {}; }
    mock.calls.push({ method: req.method, path: rest, body });
    json(res, 200, { session: detail(decodeURIComponent(cancelMatch[1])).session });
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

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) return false; await new Promise(resolve => setTimeout(resolve, 40)); }
  return true;
}
async function open() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  await page.goto(origin + '/dashboard', { waitUntil: 'domcontentloaded' });
  return { context, page, errors };
}
async function openSession(page, title) {
  await page.click('.wf-item:has-text("' + title + '")');
  await page.waitForSelector('#wf-status');
  const settled = await until(async () => (await page.locator('#wf-crumb').innerText()).includes(title));
  assert.ok(settled, 'the conversation "' + title + '" should open, crumb was: ' + await page.locator('#wf-crumb').innerText());
  return page;
}
async function typeAndSteer(page, text) {
  await page.fill('#wf-input', text);
  assert.equal(await page.locator('#wf-send').isEnabled(), true, 'a supported running turn leaves the send control enabled for text');
  const posted = page.waitForRequest(r => r.method() === 'POST' && /\/steer$/.test(new URL(r.url()).pathname));
  await page.click('#wf-send');
  return (await posted).postDataJSON();
}

test('a supported running turn steers in place and never creates or cancels a turn', async () => {
  reset();
  seed('s-steer', 'Steerable run', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  const { context, page, errors } = await open();
  await openSession(page, 'Steerable run');

  assert.equal(await page.locator('#wf-send').getAttribute('title'), 'Steer current turn', 'the send control names the steer action');
  assert.equal(await page.locator('#wf-send').getAttribute('aria-label'), 'Steer current turn', 'the aria label names the steer action');
  await page.fill('#wf-input', 'Tighten the loop instead.');
  assert.ok(/Sends to the running provider/.test(await page.locator('#wf-hint').innerText()), 'the hint says it goes to the running provider');
  assert.equal(await page.locator('#wf-send').isDisabled(), false, 'the send control is usable for the supported active turn');

  const body = await typeAndSteer(page, 'Tighten the loop instead.');
  mock.calls.length = 0;
  assert.equal(body.text, 'Tighten the loop instead.', 'the steer carries the typed text');
  assert.equal(body.expectedTurnId, 'turn-steer-1', 'the steer names the running turn it targets');
  assert.ok(/^[0-9a-f-]{36}$/i.test(body.id), 'the steer carries a UUID idempotency id, got ' + body.id);

  assert.ok(await until(async () => !(await page.locator('#wf-input').inputValue())), 'the accepted steer clears the submitted draft');
  assert.equal(callsTo('/turns').length, 0, 'steering must not create a new turn');
  assert.equal(callsTo('/cancel').length, 0, 'steering must not cancel the running turn');
  const hint = await page.locator('#wf-hint').innerText();
  assert.ok(/Steering accepted/.test(hint), 'the ack is reported, got: ' + hint);
  assert.deepEqual(errors, [], 'steering must raise no console or page error');
  await context.close();
});

test('a queued ack clears the submitted draft and reports queued', async () => {
  reset();
  seed('s-queued', 'Queued run', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  mock.steer = (body, req, res, id) => json(res, 200, { sessionId: id, turnId: body.expectedTurnId, steering: { id: body.id, status: 'queued' } });
  const { context, page, errors } = await open();
  await openSession(page, 'Queued run');

  await typeAndSteer(page, 'Queue this while the turn runs.');
  assert.ok(await until(async () => !(await page.locator('#wf-input').inputValue())), 'the queued steer clears the submitted draft');
  assert.ok(/Steering queued/.test(await page.locator('#wf-hint').innerText()), 'a queued ack is reported truthfully, got: ' + await page.locator('#wf-hint').innerText());
  assert.equal(callsTo('/turns').length, 0, 'a queued steer never creates a new turn');
  assert.equal(callsTo('/cancel').length, 0, 'a queued steer never cancels the running turn');
  assert.deepEqual(errors, []);
  await context.close();
});

test('a failed steer preserves the draft with a clear error', async () => {
  reset();
  seed('s-fail', 'Refusing run', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  mock.steer = (body, req, res, id) => json(res, 200, {
    sessionId: id, turnId: body.expectedTurnId,
    steering: { id: body.id, status: 'failed', reason: 'provider closed the steering window' }
  });
  const { context, page, errors } = await open();
  await openSession(page, 'Refusing run');

  await typeAndSteer(page, 'Do not lose this text.');
  assert.ok(await until(async () => /Steering failed/.test(await page.locator('#wf-hint').innerText())), 'the failure is reported beside the composer');
  assert.equal(await page.locator('#wf-input').inputValue(), 'Do not lose this text.', 'a failed steer preserves the draft');
  const failureHint = await page.locator('#wf-hint').innerText();
  assert.ok(/provider closed the steering window/.test(failureHint), 'the bridge reason is shown, got: ' + failureHint);
  assert.ok(/your message is kept/.test(failureHint), 'the hint tells the reader the text is kept');
  assert.equal(callsTo('/turns').length, 0, 'a failed steer never falls back to a new turn');
  assert.equal(callsTo('/cancel').length, 0, 'a failed steer never silently cancels');
  assert.deepEqual(errors, []);
  await context.close();
});

test('a turn the bridge reports as not steerable keeps send disabled with its reason', async () => {
  reset();
  seed('s-unsupported', 'AGY run', {
    messages: [{ id: 'm1', role: 'user', content: 'Go.' }],
    activeTurn: runningTurn({ provider: 'agy', model: 'gemini-3.8-flash', steering: { available: false, provider: 'agy', reason: 'AGY does not accept steering' } })
  });
  const { context, page, errors } = await open();
  await openSession(page, 'AGY run');
  await page.fill('#wf-input', 'I can still type this.');

  assert.equal(await page.locator('#wf-input').isDisabled(), false, 'the textarea stays usable while the run continues');
  assert.equal(await page.locator('#wf-send').isDisabled(), true, 'an unsupported running turn keeps send disabled');
  assert.equal(await page.locator('#wf-send').getAttribute('title'), 'Send message', 'an unsupported turn does not pretend to steer');
  assert.ok(/AGY does not accept steering/.test(await page.locator('#wf-hint').innerText()), 'the bridge reason is shown, got: ' + await page.locator('#wf-hint').innerText());
  assert.equal(callsTo('/steer').length, 0, 'a disabled send control submits nothing');
  assert.deepEqual(errors, []);
  await context.close();
});

test('an unknown network result keeps waiting and reuses the id for the same text, a new one after an edit', async () => {
  reset();
  seed('s-retry', 'Retry run', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  const { context, page, errors } = await open();
  await openSession(page, 'Retry run');
  /* The first steer is aborted at the network layer, before any reply: the page
     must keep waiting and must not resend with a fresh id on its own. */
  let attempts = 0;
  await page.route(/\/steer$/, route => {
    attempts += 1;
    if (attempts === 1) return route.abort('connectionfailed');
    return route.continue();
  });

  const first = await typeAndSteer(page, 'Same text, same id.');
  assert.ok(await until(async () => /waiting for the bridge/.test(await page.locator('#wf-hint').innerText())),
    'an unknown result keeps waiting, hint was: ' + await page.locator('#wf-hint').innerText());
  assert.equal(attempts, 1, 'an unknown network result is never auto-retried');
  assert.equal(await page.locator('#wf-input').inputValue(), 'Same text, same id.', 'an unknown result preserves the draft');

  const second = await typeAndSteer(page, 'Same text, same id.');
  assert.equal(second.id, first.id, 'a retry of the same text reuses the idempotency id');
  assert.equal(attempts, 2, 'the retry is the reader press, not an automatic resend');
  assert.ok(await until(async () => /Steering accepted/.test(await page.locator('#wf-hint').innerText())), 'the retry is acknowledged before the next edit');

  const third = await typeAndSteer(page, 'Edited text, new id.');
  assert.notEqual(third.id, second.id, 'changed text gets a new idempotency id');
  assert.ok(await until(async () => (await page.locator('#wf-input').inputValue()) === ''), 'the accepted steer clears the matching draft');
  assert.equal(callsTo('/turns').length, 0, 'retries never start a turn');
  /* The one deliberate network abort is the only browser-level error allowed;
     the page must still raise no page error of its own. */
  const ownErrors = errors.filter(message => !/ERR_CONNECTION_FAILED|Failed to load resource/.test(message));
  assert.deepEqual(ownErrors, [], 'the page must handle the failed steer without an uncaught error');
  await context.close();
});

test('a session switch while a steer is in flight leaves the newer conversation untouched', async () => {
  reset();
  seed('s-alpha', 'Alpha run', { messages: [{ id: 'ma', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  seed('s-beta', 'Beta idle', { messages: [{ id: 'mb', role: 'user', content: 'Hi.' }], activeTurn: null });
  let release = null;
  const held = new Promise(resolve => { release = resolve; });
  mock.steer = async (body, req, res, id) => {
    await held;
    json(res, 200, { sessionId: id, turnId: body.expectedTurnId, steering: { id: body.id, status: 'accepted' } });
  };
  const { context, page, errors } = await open();
  await openSession(page, 'Alpha run');
  await page.fill('#wf-input', 'Steer Alpha only.');
  await page.click('#wf-send');
  await until(async () => callsTo('/steer').length === 1);

  await openSession(page, 'Beta idle');
  await page.fill('#wf-input', 'Beta typing must survive.');
  release();
  assert.ok(await until(async () => !/Loading/.test(await page.locator('#wf-status').innerText())), 'the switch settles');
  await page.waitForTimeout(120);
  assert.equal(await page.locator('#wf-input').inputValue(), 'Beta typing must survive.', "the alpha ack must not clear the beta draft");
  assert.equal(callsTo('/turns').length, 0, 'a cross-session steer never starts a turn');
  assert.equal(callsTo('/cancel').length, 0, 'a cross-session steer never cancels');
  assert.deepEqual(errors, []);
  await context.close();
});

test('a turn completing while its steer is in flight never starts a new turn', async () => {
  reset();
  seed('s-race', 'Completing run', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  let release = null;
  const held = new Promise(resolve => { release = resolve; });
  mock.steer = async (body, req, res, id) => {
    await held;
    /* The turn finishes server-side before the steer ack lands. */
    const session = mock.sessions.get(id);
    if (session) session.activeTurn = null;
    json(res, 200, { sessionId: id, turnId: body.expectedTurnId, steering: { id: body.id, status: 'accepted' } });
  };
  const { context, page, errors } = await open();
  await openSession(page, 'Completing run');
  await page.fill('#wf-input', 'Steer just before the finish.');
  await page.click('#wf-send');
  await until(async () => callsTo('/steer').length === 1);
  release();

  /* Give the ack and its follow-up poll time to land. */
  await page.waitForTimeout(400);
  assert.equal(callsTo('/turns').length, 0, 'a completed turn must not silently start a new one');
  assert.equal(callsTo('/cancel').length, 0, 'a completed turn is not cancelled in response to a steer');
  assert.equal(await page.locator('#wf-input').isDisabled(), false, 'the composer stays usable when the turn is gone');
  assert.deepEqual(errors, []);
  await context.close();
});

test('steering message delivery labels survive reload without implying provider processing', async () => {
  reset();
  const createdAt = Date.now() - 10000;
  seed('s-labels', 'Steering labels', {
    messages: [
      { id: 'mf', role: 'user', content: 'This failed.', createdAt,
        steering: { id: 'steer-failed', turnId: 'turn-old', status: 'failed', reason: 'provider closed the steering window' } },
      { id: 'mu', role: 'user', content: 'This is unknown.', createdAt: createdAt + 1,
        steering: { id: 'steer-unknown', turnId: 'turn-old', status: 'unknown', reason: 'turn ended' } },
      { id: 'mp', role: 'user', content: 'This is pending.', createdAt: createdAt + 2,
        steering: { id: 'steer-pending', turnId: 'turn-old', status: 'pending' } },
      { id: 'mq', role: 'user', content: 'This is queued.', createdAt: createdAt + 3,
        steering: { id: 'steer-queued', turnId: 'turn-old', status: 'queued' } },
      { id: 'ma', role: 'user', content: 'This reached the running turn.', createdAt: createdAt + 4,
        steering: { id: 'steer-accepted', turnId: 'turn-old', status: 'accepted' } }
    ],
    activeTurn: null
  });
  const { context, page, errors } = await open();
  await openSession(page, 'Steering labels');

  assert.equal(await page.locator('article[data-steering-status="failed"] [data-steering-delivery]').innerText(), 'not sent');
  assert.equal(await page.locator('article[data-steering-status="unknown"] [data-steering-delivery]').innerText(), 'delivery unconfirmed');
  assert.equal(await page.locator('article[data-steering-status="pending"] [data-steering-delivery]').innerText(), 'delivery unconfirmed');
  assert.equal(await page.locator('article[data-steering-status="queued"] [data-steering-delivery]').innerText(), 'queued');
  assert.equal(await page.locator('article[data-steering-status="accepted"] [data-steering-delivery]').innerText(), 'sent to running turn');
  assert.match(await page.locator('article[data-steering-status="failed"] [data-steering-delivery]').getAttribute('title'),
    /provider closed the steering window/);
  assert.match(await page.locator('article[data-steering-status="unknown"] [data-steering-delivery]').getAttribute('title'),
    /turn ended/);
  assert.equal(await page.locator('article[data-steering-status="queued"] [data-steering-delivery]').getAttribute('title'), null,
    'a bare queued receipt does not invent provider processing');
  assert.deepEqual(errors, []);
  await context.close();
});

test('an accepted receipt reconciles a lost steer response without clearing a newer draft', async () => {
  reset();
  seed('s-reconcile', 'Reconcile run', { messages: [{ id: 'm1', role: 'user', content: 'Go.' }], activeTurn: runningTurn() });
  let attempts = 0;
  let steerBody = null;
  await (async () => {
    const { context, page, errors } = await open();
    await openSession(page, 'Reconcile run');
    await page.route(/\/steer$/, route => {
      attempts += 1;
      steerBody = route.request().postDataJSON();
      const session = mock.sessions.get('s-reconcile');
      const receipt = {
        id: steerBody.id, turnId: steerBody.expectedTurnId, status: 'accepted', provider: 'codex',
        text: steerBody.text, createdAt: Date.now(), deliveredAt: Date.now()
      };
      session.steeringReceipts = [receipt];
      session.messages.push({
        id: 'm-steered', role: 'user', content: steerBody.text, createdAt: Date.now(),
        provider: null, model: null, trajectory: [], steering: { id: receipt.id, turnId: receipt.turnId, status: 'accepted' }
      });
      return route.abort('connectionfailed');
    });

    await typeAndSteer(page, 'Reconcile this.');
    assert.ok(await until(async () => /waiting for the bridge/.test(await page.locator('#wf-hint').innerText())),
      'the lost response waits honestly, hint was: ' + await page.locator('#wf-hint').innerText());
    await page.fill('#wf-input', 'A newer draft must survive.');

    assert.ok(await until(async () => !/waiting for the bridge/.test(await page.locator('#wf-hint').innerText())),
      'the durable receipt clears the waiting note, hint was: ' + await page.locator('#wf-hint').innerText());
    assert.ok(/Steering accepted/.test(await page.locator('#wf-hint').innerText()),
      'the reconciled receipt is reported as accepted, got: ' + await page.locator('#wf-hint').innerText());
    assert.equal(await page.locator('#wf-input').inputValue(), 'A newer draft must survive.',
      'a receipt must never clear a draft typed after the submission');
    assert.equal(await page.locator('article[data-steering-status="accepted"] [data-steering-delivery]').innerText(),
      'sent to running turn');
    assert.equal(attempts, 1, 'reconciliation never resends the steering request');
    const ownErrors = errors.filter(message => !/ERR_CONNECTION_FAILED|Failed to load resource/.test(message));
    assert.deepEqual(ownErrors, []);
    await context.close();
  })();
});
