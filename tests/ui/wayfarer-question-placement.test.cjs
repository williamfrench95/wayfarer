'use strict';
/* wayfarer-question-placement.test.cjs — bounded browser regression for the
 * Wayfarer pending-question dock.
 *
 * A backend question must not sit at the top of the chat where it is off screen:
 * it renders immediately above the composer, the heading announces it once, the
 * body scrolls inside its own bounded region, and a poll must not steal focus,
 * drop a part-typed answer or answer for the reader. A second pending question
 * stays in the same bounded dock with a counted heading.
 *
 * The real UI files are served from a throwaway loopback origin behind the
 * bridge CSP, with a minimal /dashboard/api/chat mock. No bridge, deploy or
 * provider call is made.
 *
 * Run it alone with:  node --test tests/ui/wayfarer-question-placement.test.cjs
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
const NONCE = 'wf-question-nonce-3f8b2d6a1c9e';
const TOKEN = 'wf-question-token-' + 'c'.repeat(32);
const CSP = "default-src 'none'; script-src 'nonce-" + NONCE + "'; style-src 'nonce-" + NONCE + "'; connect-src 'self';"
  + " font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': CSP };
const CAPABILITIES = { codex: true, claude: true, deepseek: true, agy: true, dsh: true };
const LONG_BODY = Array.from({ length: 40 }, (_, index) => 'Detail line ' + (index + 1) + ' for the pending question.').join('\n');

function question(id, text) {
  return {
    id: id + '-q',
    sessionId: 's-placement',
    turnId: 't-1',
    provider: 'codex',
    kind: 'question',
    nativeId: null,
    status: 'pending',
    action: null,
    body: LONG_BODY,
    details: null,
    answer: null,
    createdAt: Date.now(),
    resolvedAt: null,
    questions: [{
      id: id + '-q1',
      header: 'Layout',
      question: text,
      multiSelect: false,
      freeText: true,
      required: true,
      options: [{ label: 'Above composer', description: '' }, { label: 'Top of chat', description: '' }]
    }]
  };
}

const mock = { answers: [], calls: [], detailHits: 0, pending: [] };
function reset(pending) { mock.answers = []; mock.calls = []; mock.detailHits = 0; mock.pending = pending.slice(); }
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

const server = http.createServer(async (req, res) => {
  const route = new URL(req.url, 'http://127.0.0.1').pathname;
  if (process.env.WF_DEBUG) console.log('REQ ' + req.method + ' ' + route);
  if (route === '/' || route === '/dashboard') {
    res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, HEADERS));
    res.end(dashboardHtml());
    return;
  }
  if (route.startsWith('/dashboard/assets/')) {
    const name = path.basename(route);
    const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'font/ttf';
    try { res.writeHead(200, Object.assign({ 'content-type': type }, HEADERS)); res.end(fs.readFileSync(path.join(UI, name))); }
    catch { if (process.env.WF_DEBUG) console.log('ASSET-404 ' + route); res.writeHead(404, HEADERS); res.end('missing asset'); }
    return;
  }
  if (!route.startsWith(CHAT)) { res.writeHead(404, HEADERS); res.end('not found'); return; }
  if (req.headers['x-dashboard-token'] !== TOKEN) { json(res, 403, { error: { code: 'chat_forbidden', message: 'token' } }); return; }
  mock.calls.push(`${req.method} ${route}`);
  const rest = route.slice(CHAT.length);
  /* The Context drawer asks for the recorded subagent chats; an honest empty
     envelope keeps the page from logging a 404 on every open. */
  if (/^\/sessions\/[^/]+\/children$/.test(rest) && req.method === 'GET') { json(res, 200, { children: [] }); return; }
  const parts = /^\/sessions\/([^/]+)(\/interactions)?(\/[^/]+)?$/.exec(rest);
  if (rest === '/sessions' && req.method === 'GET') {
    json(res, 200, { sessions: [{ id: 's-placement', title: 'Question fixture', updatedAt: Date.now(), pending: mock.pending.length }], capabilities: CAPABILITIES, projects: [] });
    return;
  }
  if (rest === '/projects' && req.method === 'GET') { json(res, 200, { projects: [] }); return; }
  if (parts && parts[2] === undefined && req.method === 'GET') {
    mock.detailHits += 1;
    json(res, 200, {
      session: {
        id: 's-placement', title: 'Question fixture', activeTurn: null,
        messages: [{ id: 'm1', role: 'assistant', content: 'Ready when you are.' }]
      },
      pendingInteractions: mock.pending,
      partialText: null, storeError: null
    });
    return;
  }
  if (parts && parts[2] === '/interactions' && req.method === 'POST') {
    mock.answers.push({ id: decodeURIComponent(parts[3].slice(1)), body: await readJson(req) });
    const resolved = decodeURIComponent(parts[3].slice(1));
    mock.pending = mock.pending.filter(entry => entry.id !== resolved);
    json(res, 200, { interaction: Object.assign({}, question('i-placement', 'Place the new control'), { status: 'resolved' }), storeError: null });
    return;
  }
  if (process.env.WF_DEBUG) console.log('API-404 ' + req.method + ' ' + route);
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
async function openFixture(pending, viewport) {
  reset(pending);
  const context = await browser.newContext({ viewport: viewport || { width: 1100, height: 560 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  await page.goto(origin + '/dashboard', { waitUntil: 'domcontentloaded' });
  /* A viewport under the rail breakpoint keeps the rail closed; open it so the
     fixture row can be pressed the same way a reader would. */
  await page.evaluate(() => {
    const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width:900px)').matches;
    const toggle = document.getElementById('wf-side-toggle');
    if (narrow && toggle && !toggle.hidden) toggle.click();
  });
  await page.waitForFunction(() => {
    const item = document.querySelector('.wf-item');
    return !!item && item.getBoundingClientRect().width > 0;
  });
  await page.click('.wf-item:has-text("Question fixture")');
  await page.waitForSelector('.wf-question-dock .wf-card');
  return { context, page, errors };
}

test('a pending backend question renders above the composer and never steals focus or auto-answers', async () => {
  const { context, page, errors } = await openFixture([question('i-placement', 'Place the new control')]);

  /* Placement: the dock is a sibling between the transcript and the composer,
     and the question is not in the transcript. */
  const placement = await page.evaluate(() => {
    const thread = document.getElementById('wf-thread');
    const dock = document.querySelector('.wf-question-dock');
    const composer = document.getElementById('wf-composer');
    return {
      attached: !dock.hidden && !!dock.querySelector('.wf-card'),
      afterThread: (thread.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      beforeComposer: (composer.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_PRECEDING) !== 0,
      cardsInThread: thread.querySelectorAll('.wf-card').length,
      cardsInDock: dock.querySelectorAll('.wf-card').length,
      heading: dock.querySelector('.wf-question-dock-head').textContent
    };
  });
  assert.ok(placement.attached, 'the pending question must render in the dock');
  assert.ok(placement.afterThread, 'the dock must follow the transcript');
  assert.ok(placement.beforeComposer, 'the dock must sit directly above the composer');
  assert.equal(placement.cardsInThread, 0, 'the question must not be hidden at the top of the chat');
  assert.equal(placement.cardsInDock, 1, 'exactly the pending question renders in the dock');
  assert.equal(placement.heading.split('New question').length - 1, 1, 'a new question announces itself once');

  const scroll = await page.evaluate(() => {
    const region = document.querySelector('.wf-question-dock-scroll');
    region.scrollTop = region.scrollHeight;
    return {
      overflow: getComputedStyle(region).overflowY,
      acceptsInternalScroll: region.scrollHeight > region.clientHeight,
      scrolled: region.scrollTop > 0,
      bodyOwnsScroll: document.scrollingElement.scrollHeight <= document.scrollingElement.clientHeight
    };
  });
  assert.equal(scroll.overflow, 'auto', 'the dock must scroll internally');
  assert.ok(scroll.acceptsInternalScroll && scroll.scrolled, 'a long question must scroll inside the bounded dock');
  assert.ok(scroll.bodyOwnsScroll, 'the document itself must not grow a page scrollbar');

  /* Hold an answer: one choice and a part-typed free-text answer. Focus the
     textarea with the caret in the middle of what is typed, then wait for a
     poll to rebuild the dock. */
  await page.check('.wf-question-dock .wf-option input[value="Above composer"]');
  await page.fill('.wf-question-dock textarea', 'Hold this');
  await page.focus('.wf-question-dock textarea');
  const caretBefore = await page.evaluate(() => {
    const area = document.querySelector('.wf-question-dock textarea');
    area.setSelectionRange(4, 4);
    return { value: area.value, start: area.selectionStart, end: area.selectionEnd };
  });
  assert.equal(caretBefore.value, 'Hold this', 'the fixture must hold the exact part-typed answer');
  assert.equal(caretBefore.start, 4, 'the fixture must put the caret mid-string before the poll');
  const before = mock.detailHits;
  assert.ok(await until(() => mock.detailHits > before), 'the page must poll the session while a question is pending');
  // The server receiving a poll does not mean its response has reached the DOM.
  // Wait for the rendered update before checking preserved input and focus.
  await page.waitForFunction(() => !document.querySelector('.wf-question-dock-head')
    .textContent.includes('New question'), null, { timeout: 5000 });
  const after = await page.evaluate(() => ({
    text: document.querySelector('.wf-question-dock textarea').value,
    caretStart: document.querySelector('.wf-question-dock textarea').selectionStart,
    caretEnd: document.querySelector('.wf-question-dock textarea').selectionEnd,
    picked: document.querySelector('.wf-question-dock .wf-option input[value="Above composer"]').checked,
    focused: document.activeElement === document.querySelector('.wf-question-dock textarea'),
    heading: document.querySelector('.wf-question-dock-head').textContent,
    cards: document.querySelectorAll('.wf-question-dock .wf-card').length
  }));
  assert.equal(after.text, 'Hold this', 'a poll must not drop a part-typed answer');
  assert.equal(after.caretStart, 4, 'a poll must keep the caret where the reader left it, not at the end');
  assert.equal(after.caretEnd, 4, 'a poll must keep the whole mid-string selection');
  assert.ok(after.picked, 'a poll must not drop the chosen option');
  assert.ok(after.focused, 'a poll must not steal focus out of the dock');
  assert.equal(after.heading.split('New question').length - 1, 0, 'the new-question cue must not repeat on a poll');
  assert.equal(after.cards, 1, 'the dock must still hold exactly one question');

  /* The reader who typed nothing has sent nothing: no answer POST, no auto
     submit, and the composer send is not offered as a second path. */
  assert.equal(mock.answers.length, 0, 'nothing may be answered without an explicit press');
  assert.equal(await page.locator('#wf-send').isDisabled(), true, 'the composer send must stay blocked while a question is pending');
  assert.deepEqual(errors, []);
  await context.close();
});

test('two pending questions stay in the one bounded dock with a counted heading', async () => {
  const { context, page, errors } = await openFixture(
    [question('i-placement', 'Place the new control'), question('i-placement-2', 'Second decision')],
    { width: 1100, height: 800 });
  assert.equal(await page.locator('.wf-question-dock .wf-card').count(), 2, 'both pending questions stay in the dock');
  const heading = await page.locator('.wf-question-dock-head').innerText();
  assert.ok(heading.includes('2'), 'the heading must name the pending-question count, got ' + heading);
  assert.ok(/waiting for your answers/i.test(heading), 'the plural heading must read naturally, got ' + heading);
  assert.equal(await page.locator('#wf-thread .wf-card').count(), 0, 'no pending question may remain in the transcript');
  assert.deepEqual(errors, []);
  await context.close();
});
