'use strict';
/* The Memory drawer acts on the record whose button was pressed. The real UI
 * files are fulfilled inside the browser with a minimal API; nothing listens on
 * a port and no bridge or provider is involved. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const UI = path.resolve(__dirname, '..', '..', 'bridge-ui');
const ORIGIN = 'http://wayfarer.test';
const TYPES = { '.css': 'text/css', '.js': 'text/javascript', '.ttf': 'font/ttf' };
const row = id => ({ id, memoryId: id, scope: 'user', source: 'operator', content: 'content of ' + id, status: 'active' });
const LEDGER = {
  records: [row('mem-first'), row('mem-second'), row('mem-third')],
  proposals: [row('prop-first'), row('prop-second'), row('prop-third')],
  forgotten: [], sent: null
};

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function openMemory(t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const writes = [];
  await page.route('**/*', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/dashboard') {
      const html = fs.readFileSync(path.join(UI, 'wayfarer.html'), 'utf8').replaceAll('__NONCE__', 'x'.repeat(40));
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    if (pathname.startsWith('/dashboard/assets/')) {
      const name = path.basename(pathname);
      return route.fulfill({ contentType: TYPES[path.extname(name)], body: fs.readFileSync(path.join(UI, name)) });
    }
    if (request.method() === 'POST' && pathname.includes('/memory/')) {
      writes.push({ route: pathname.split('/').pop(), id: request.postDataJSON().memoryId });
      return route.fulfill({ json: { ok: true } });
    }
    if (pathname.includes('/memory')) return route.fulfill({ json: LEDGER });
    return route.fulfill({ json: { sessions: [], projects: [], capabilities: {} } });
  });
  page.on('dialog', dialog => dialog.accept());
  await page.goto(ORIGIN + '/dashboard');
  await page.locator('#wf-memory-toggle').click();
  return { page, writes };
}

async function press(page, writes, host, label, index) {
  const before = writes.length;
  const control = page.locator(host).getByRole('button', { name: label, exact: true }).nth(index);
  await control.click();
  while (writes.length === before) await page.waitForTimeout(20);
  return writes.at(-1);
}

test('Forget removes the record it is printed beside, not the last one listed', async t => {
  const { page, writes } = await openMemory(t);
  assert.equal((await press(page, writes, '#wf-memory-records', 'Forget', 0)).id, 'mem-first');
  assert.equal((await press(page, writes, '#wf-memory-records', 'Forget', 1)).id, 'mem-second');
});

test('Accept and Reject review the proposal they are printed beside', async t => {
  const { page, writes } = await openMemory(t);
  assert.equal((await press(page, writes, '#wf-memory-proposals', 'Accept', 0)).id, 'prop-first');
  assert.equal((await press(page, writes, '#wf-memory-proposals', 'Reject', 1)).id, 'prop-second');
});
