'use strict';
// Real DOM and UI assets; every request and native action is intercepted. No bridge or model calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const UI = path.join(__dirname, '..', '..', 'bridge-ui');
const CHILD = '11111111-2222-4333-8444-555555555555';
const CODEX = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { if (browser) await browser.close(); });
const job = (state, recovery = null) => ({ id: 'job-record', kind: 'inspect', mode: 'plan', state,
  provider: 'agy', attempts: [{ provider: 'agy', status: 'timeout' }], recovery });

async function fixture(t, options = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);
  const sessions = {
    a: { id: 'a', title: 'Main investigation', mode: 'plan', messages: [], activeTurn: null,
      nativeControl: 'dashboard', nativeSessions: {}, ...options.parent },
    [CHILD]: { id: CHILD, title: 'Inspect module', mode: 'plan', relation: 'subagent', parentSessionId: 'a',
      contextMessageCount: 0, activeTurn: null, job: options.job,
      messages: [{ id: 'worker-message', role: 'assistant', content: 'Recorded worker output.', provider: 'agy',
        trajectory: [{ id: 'attempt-1', provider: 'agy', model: 'gemini-3.8-flash-medium', status: 'completed' }] }],
      ...options.child },
  };
  const start = options.start || 'a';
  const mock = { posts: [], errors: [], sessions, delay: null, detailReads: 0 };
  page.on('pageerror', error => mock.errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(mock.errors, []); });
  await page.addInitScript(startId => {
    localStorage.setItem('wayfarer.session', startId);
    window.nativeOpened = [];
    window.open = (...args) => { window.nativeOpened.push(args); return null; };
    document.addEventListener('click', event => {
      const link = event.target.closest('a[href^="codex:"]');
      if (!link) return;
      link.addEventListener('click', click => {
        if (!click.defaultPrevented) window.nativeOpened.push(link.getAttribute('href'));
        click.preventDefault();
      }, { once: true });
    }, true);
  }, start);
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.hostname !== 'wayfarer.test') { mock.errors.push('Unexpected external request'); return route.abort(); }
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/dashboard') return route.fulfill({ contentType: 'text/html',
      body: fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8').replaceAll('__NONCE__', 'worker-ui-test-nonce') });
    if (url.pathname.startsWith('/dashboard/assets/')) {
      const name = path.basename(url.pathname), file = path.join(UI, name);
      return fs.existsSync(file) ? route.fulfill({ contentType: name.endsWith('.js') ? 'application/javascript'
        : name.endsWith('.css') ? 'text/css' : 'font/ttf', body: fs.readFileSync(file) }) : route.fulfill({ status: 404 });
    }
    const rest = url.pathname.replace('/dashboard/api/chat', '');
    if (rest === '/sessions') return json({ sessions: Object.values(sessions), capabilities: { codex: true, claude: true, agy: true } });
    if (rest === '/projects') return json({ projects: [] });
    if (rest === '/native-sessions') return json({ sessions: [], available: true });
    const match = /^\/sessions\/([^/]+)(?:\/(.*))?$/.exec(rest);
    if (!match) return json({});
    const current = sessions[match[1]], action = match[2];
    if (req.method() === 'POST') {
      mock.posts.push({ id: match[1], action, body: req.postDataJSON() });
      if (mock.onPost) mock.onPost();
      if (mock.delay) await mock.delay;
      if (action === 'handoff') current.nativeControl = 'external';
      else if (action === 'reclaim') { current.nativeControl = 'dashboard'; current.nativeSessions = {}; }
      else throw Error('Unexpected write: ' + action);
    }
    if (action === 'children') return json({ children: Object.values(sessions).filter(s => s.parentSessionId === current.id) });
    if (action === 'inbox') return json({ messages: [] });
    mock.detailReads++;
    return json({ session: current, pendingInteractions: current.pendingInteractions || [], partialText: null, storeError: null });
  });
  await page.goto('https://wayfarer.test/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(title => document.getElementById('wf-crumb').textContent.includes(title), sessions[start].title);
  return { page, mock };
}
async function context(page) {
  if (await page.locator('#wf-context-toggle').getAttribute('aria-pressed') !== 'true') await page.locator('#wf-context-toggle').click();
  return page.locator('#wf-context');
}
async function menu(page) {
  await page.locator('#wf-menu-button').click();
  await page.locator('#wf-native-continuation').waitFor({ state: 'visible' });
  return page.locator('#wf-native-continuation');
}

for (const state of ['queued', 'running', 'finished', 'blocked', 'budget-paused', 'interrupted']) {
  test(`child detail and trajectory display the reported ${state} job without implying goal success`, async t => {
    const recovery = ['blocked', 'budget-paused', 'interrupted'].includes(state) ? 'Inspect saved files before continuing; no replay.' : null;
    const { page, mock } = await fixture(t, { job: job(state, recovery) });
    const pane = await context(page);
    await pane.getByRole('button', { name: /Inspect module/ }).click();
    const inline = pane.locator('[data-worker-job="job-record"]');
    await inline.waitFor({ state: 'visible' });
    assert.equal(await inline.getAttribute('data-worker-state'), state);
    assert.match(await inline.innerText(), /inspect.*plan.*AGY.*1 attempt/i);
    if (recovery) assert.equal(await inline.locator('[data-worker-recovery]').innerText(), 'Recovery: ' + recovery);
    else assert.equal(await inline.locator('[data-worker-recovery]').count(), 0);
    if (state === 'finished') assert.match(await inline.innerText(), /whether the task goal was achieved still needs review/);
    else assert.doesNotMatch(await inline.innerText(), /goal.*achieved|success|finished/i);
    await pane.getByRole('button', { name: 'Open full conversation' }).click();
    await page.locator('#wf-parent-back').waitFor({ state: 'visible' });
    assert.match(await page.locator('#wf-crumb').innerText(), /Inspect module/);
    await page.locator('#wf-thread [data-worker-job]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#wf-thread [data-worker-job]').count(), 1);
    await page.locator('#wf-thread').getByRole('button', { name: /Trajectory/ }).click();
    await pane.locator('[data-worker-job="job-record"]').waitFor({ state: 'visible' });
    assert.equal(await pane.locator('[data-worker-job="job-record"]').getAttribute('data-worker-state'), state);
    assert.equal(await pane.locator('[data-worker-job="job-record"]').count(), 1);
    await page.locator('#wf-parent-back').click();
    await page.waitForFunction(() => document.getElementById('wf-crumb').textContent.includes('Main investigation'));
    assert.equal(await page.locator('#wf-thread [data-worker-job]').count(), 0, 'child job never labels the parent');
    assert.deepEqual(mock.posts, []);
    assert.deepEqual(await page.evaluate(() => window.nativeOpened), []);
  });
}

test('a blocked job preserves pending questions and renders recovery text as inert text', async t => {
  const pending = { id: 'question-1', sessionId: CHILD, turnId: 'turn-1', provider: 'codex', status: 'pending', kind: 'question',
    questions: [{ id: 'choice-1', header: 'Target', question: 'Which file should the worker inspect?', required: true,
      options: [{ label: 'Router' }, { label: 'Tests' }] }] };
  const { page, mock } = await fixture(t, { start: CHILD, job: job('blocked', '<img src=x onerror=alert(1)> Preserve files.'),
    child: { pendingInteractions: [pending] } });
  await page.getByText('Which file should the worker inspect?', { exact: true }).waitFor({ state: 'visible' });
  assert.match(await page.locator('#wf-status').innerText(), /Waiting for your answer/);
  const block = page.locator('#wf-thread [data-worker-job]');
  assert.match(await block.innerText(), /<img src=x onerror=alert\(1\)> Preserve files/);
  assert.equal(await block.locator('img,script,a,button').count(), 0);
  assert.deepEqual(mock.posts, []);
});

test('legacy Codex v1-v6 warning precedes Open in both handoff rows; rendering never launches', async t => {
  for (const version of [1, 5, 6]) {
    const { page, mock } = await fixture(t, { parent: { nativeSessions: {
      codex: { id: CODEX, policy: `native-v${version}.plan-orchestrator.parent.top` } } } });
    const box = await menu(page);
    const warning = box.locator('[data-native-legacy-warning]');
    await warning.waitFor({ state: 'visible' });
    assert.match(await warning.innerText(), /blanket developer restriction persists.*history was imported as one prompt/);
    assert.match(await warning.innerText(), /Opening Codex does not clear.*clean Codex task with a handoff summary/);
    assert.equal(await box.getByRole('menuitem', { name: 'Open in Codex…' }).count(), 1);
    assert.equal(await warning.evaluate(el => !!el.nextElementSibling && el.nextElementSibling.textContent === 'Open in Codex…'), true);
    await page.locator('#wf-menu-button').click();
    const pane = await context(page);
    await pane.locator('[data-native-legacy-warning]').waitFor({ state: 'visible' });
    assert.equal(await pane.locator('[data-native-legacy-warning]').count(), 1);
    assert.equal(await pane.getByRole('button', { name: 'Open in Codex…' }).count(), 1);
    assert.deepEqual(mock.posts, []); assert.deepEqual(await page.evaluate(() => window.nativeOpened), []);
  }
});

test('legacy handoff remains explicit, saves once on duplicate clicks, retains warning and permits reclaim', async t => {
  const { page, mock } = await fixture(t, { parent: { nativeSessions: {
    codex: { id: CODEX, policy: 'native-v6.build-orchestrator.parent.top' } } } });
  let release;
  mock.delay = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const box = await menu(page);
  let timer;
  const posted = new Promise((resolve, reject) => {
    mock.onPost = resolve; timer = setTimeout(() => reject(Error('Handoff was not posted')), 5000);
  });
  await box.getByRole('menuitem', { name: 'Open in Codex…' }).evaluate(el => { el.click(); el.click(); });
  try { await posted; } finally { clearTimeout(timer); }
  assert.equal(mock.posts.length, 1); assert.equal(mock.posts[0].action, 'handoff');
  release(); mock.delay = null;
  const link = box.getByRole('menuitem', { name: 'Open in Codex', exact: true });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), 'codex://threads/' + CODEX);
  assert.equal(await box.locator('[data-native-legacy-warning]').count(), 1);
  assert.deepEqual(await page.evaluate(() => window.nativeOpened), []);
  await link.click();
  assert.deepEqual(await page.evaluate(() => window.nativeOpened), ['codex://threads/' + CODEX]);
  assert.equal(mock.posts.length, 1);
  await box.getByRole('menuitem', { name: 'Start new dashboard checkpoint' }).click();
  await box.getByText(/Unavailable: no verified/).waitFor();
  assert.deepEqual(mock.posts.map(row => row.action), ['handoff', 'reclaim']);
  assert.equal(await box.locator('a[href]').count(), 0);
});

test('v7 native-agent handle retains the normal pointer and no-sync caveat without a legacy warning', async t => {
  const { page, mock } = await fixture(t, { parent: { nativeControl: 'external', nativeSessions: {
    codex: { id: CODEX, policy: 'native-v7.native-agent.parent.top' } } } });
  const box = await menu(page);
  assert.equal(await box.locator('[data-native-legacy-warning]').count(), 0);
  assert.equal(await box.getByRole('menuitem', { name: 'Open in Codex', exact: true }).getAttribute('href'), 'codex://threads/' + CODEX);
  assert.match(await box.innerText(), /external messages are not synced back/i);
  assert.deepEqual(mock.posts, []); assert.deepEqual(await page.evaluate(() => window.nativeOpened), []);
});

test('missing job or unrecognized state never fabricates a finished worker or renames the conversation', async t => {
  for (const supplied of [undefined, job('success')]) {
    const { page } = await fixture(t, { start: CHILD, job: supplied });
    assert.match(await page.locator('#wf-crumb').innerText(), /Inspect module/);
    const block = page.locator('#wf-thread [data-worker-job]');
    if (supplied) { assert.equal(await block.getAttribute('data-worker-state'), 'state not reported'); assert.doesNotMatch(await block.innerText(), /finished|goal achieved/); }
    else assert.equal(await block.count(), 0);
  }
});
