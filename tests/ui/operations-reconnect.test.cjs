'use strict';

/* Browser-side regression for Operations per-process token recovery.
 *
 * The bridge rejects an expired admin token with the exact
 * 401 {error:{code:'dashboard_auth'}} contract before it reads or mutates the
 * action body. This suite boots operations.js in vm with a fake same-origin
 * fetch and proves the page refreshes that token once, retries the original
 * action once, and never retries network/lost/5xx responses.
 *
 * No Playwright, bridge, restart, deploy or provider call is used here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const JS = fs.readFileSync(path.join(__dirname, '..', '..', 'bridge-ui', 'operations.js'), 'utf8');
const TOKEN_OLD = 'a'.repeat(64);
const TOKEN_NEW = 'b'.repeat(64);

function element(id) {
  const listeners = new Map();
  const node = {
    id,
    textContent: '',
    value: '',
    disabled: false,
    hidden: false,
    className: '',
    firstChild: null,
    parentNode: null,
    attrs: {},
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; },
    },
    setAttribute(name, value) { node.attrs[String(name)] = String(value); },
    getAttribute(name) {
      const key = String(name);
      return Object.prototype.hasOwnProperty.call(node.attrs, key) ? node.attrs[key] : null;
    },
    removeAttribute(name) { delete node.attrs[String(name)]; },
    appendChild(child) {
      node.firstChild = child;
      child.parentNode = node;
      return child;
    },
    append() {},
    removeChild(child) {
      if (node.firstChild === child) node.firstChild = null;
      child.parentNode = null;
      return child;
    },
    addEventListener(type, listener) {
      const list = listeners.get(String(type)) || [];
      list.push(listener);
      listeners.set(String(type), list);
    },
    removeEventListener() {},
    click() {
      for (const listener of listeners.get('click') || []) listener({ type: 'click', target: node });
      if (typeof node.onclick === 'function') node.onclick({ type: 'click', target: node });
    },
  };
  return node;
}

function headerValue(init, name) {
  const headers = (init && init.headers) || {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return headers[key];
  }
  return null;
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function htmlResponse(html) {
  return { ok: true, status: 200, json: async () => ({}), text: async () => html };
}

class FakeDOMParser {
  parseFromString(html) {
    const match = /<meta\b[^>]*\bname=["']dashboard-token["'][^>]*\bcontent=["']([^"']*)["']/i.exec(html)
      || /<meta\b[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']dashboard-token["']/i.exec(html);
    return {
      querySelector(selector) {
        if (selector !== 'meta[name="dashboard-token"]') return null;
        return { getAttribute: (name) => (name === 'content' && match ? match[1] : null) };
      },
    };
  }
}

function makeHarness(options) {
  const settings = options || {};
  const doc = {
    hidden: false,
    readyState: 'complete',
    documentElement: element('html'),
    getElementById: (id) => settings.ids.get(String(id)) || null,
    querySelector(selector) {
      return selector === 'meta[name="dashboard-token"]' ? settings.tokenMeta : null;
    },
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag) => element(tag),
  };
  const state = {
    doc,
    ids: settings.ids,
    tokenMeta: settings.tokenMeta,
    requests: [],
    console: [],
    timers: [],
    confirmations: 0,
    sandbox: null,
  };
  const window_ = {
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame(run) { run(); return 1; },
    setTimeout: (run, ms) => { state.timers.push({ run, ms }); return state.timers.length; },
    clearTimeout() {},
    confirm() { state.confirmations += 1; return true; },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    window: window_,
    document: doc,
    console: {
      log(...args) { state.console.push(['log', args.join(' ')]); },
      warn(...args) { state.console.push(['warn', args.join(' ')]); },
      error(...args) { state.console.push(['error', args.join(' ')]); },
    },
    setTimeout: window_.setTimeout,
    clearTimeout: window_.clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    AbortSignal: { timeout: (ms) => ({ ms }) },
    AbortController,
    DOMParser: FakeDOMParser,
    navigator: {},
    fetch: async (input, init) => {
      const headers = Object.assign({}, (init && init.headers) || {});
      const record = {
        url: String(input),
        method: (init && init.method) || 'GET',
        init: Object.assign({}, init || {}, { headers }),
        body: init && init.body ? String(init.body) : null,
      };
      state.requests.push(record);
      return settings.handler(record, state);
    },
  };
  state.sandbox = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(JS, sandbox, { filename: 'bridge-ui/operations.js' });
  return state;
}

function makeDocumentState(token) {
  const ids = new Map();
  for (const id of [
    'ops-theme', 'ops-reload', 'ops-refresh', 'ops-restart', 'ops-status',
    'ops-status-text', 'ops-crumb', 'ops-notice', 'ops-action-note',
  ]) ids.set(id, element(id));
  const tokenMeta = element('meta');
  tokenMeta.setAttribute('name', 'dashboard-token');
  tokenMeta.setAttribute('content', token);
  return { ids, tokenMeta };
}

async function settle() {
  for (let turn = 0; turn < 30; turn += 1) await new Promise(setImmediate);
}

test('an expired nonce refreshes once, updates both token copies, and retries one action', async () => {
  const documentState = makeDocumentState(TOKEN_OLD);
  const state = { noticeDuringRefresh: null };
  const harness = makeHarness({
    ...documentState,
    handler: async (request) => {
      if (request.url === '/dashboard/api/snapshot') return jsonResponse(503, {});
      if (request.url === '/dashboard' && request.method === 'GET') {
        state.noticeDuringRefresh = harness.doc.getElementById('ops-notice').textContent;
        return htmlResponse(
          '<!doctype html><meta name="dashboard-token" content="' + TOKEN_NEW + '">'
          + '<script>globalThis.__nonceExecuted = true</script>'
        );
      }
      if (request.url === '/dashboard/api/refresh' && request.method === 'POST') {
        const token = headerValue(request.init, 'x-dashboard-token');
        if (token === TOKEN_OLD) {
          return jsonResponse(401, { error: { code: 'dashboard_auth', message: 'Dashboard action token and same origin required.' } });
        }
        assert.equal(token, TOKEN_NEW);
        return jsonResponse(200, { accepted: true });
      }
      throw new Error('unexpected request ' + request.url);
    },
  });

  harness.ids.get('ops-refresh').click();
  await settle();
  const refreshPosts = harness.requests.filter((request) => request.url === '/dashboard/api/refresh');
  assert.equal(refreshPosts.length, 2, 'one rejected action plus exactly one retry');
  assert.equal(headerValue(refreshPosts[0].init, 'x-dashboard-token'), TOKEN_OLD);
  assert.equal(headerValue(refreshPosts[1].init, 'x-dashboard-token'), TOKEN_NEW);
  assert.equal(harness.requests.filter((request) => request.url === '/dashboard').length, 1);
  assert.equal(headerValue(harness.requests.find((request) => request.url === '/dashboard').init, 'cache'), null,
    'the refresh uses the fetch cache option, never a cache header');
  assert.equal(harness.requests.find((request) => request.url === '/dashboard').init.credentials, 'same-origin');
  assert.equal(harness.requests.find((request) => request.url === '/dashboard').init.cache, 'no-store');
  assert.equal(harness.tokenMeta.getAttribute('content'), TOKEN_NEW);
  assert.equal(harness.sandbox.__nonceExecuted, undefined, 'DOMParser must not execute refreshed HTML');
  assert.ok(state.noticeDuringRefresh, 'the stale-token notice must be visible before refresh');
  assert.equal(harness.doc.getElementById('ops-notice').textContent, '', 'a successful refresh clears the stale notice');
  assert.match(harness.doc.getElementById('ops-action-note').textContent, /Local refresh requested/i);
});

test('parallel actions share one nonce refresh', async () => {
  const documentState = makeDocumentState(TOKEN_OLD);
  let refreshes = 0;
  const harness = makeHarness({
    ...documentState,
    handler: async (request) => {
      if (request.url === '/dashboard/api/snapshot') return jsonResponse(503, {});
      if (request.url === '/dashboard' && request.method === 'GET') {
        refreshes += 1;
        await new Promise(setImmediate);
        return htmlResponse('<meta name="dashboard-token" content="' + TOKEN_NEW + '">');
      }
      if (request.url.startsWith('/dashboard/api/') && request.method === 'POST') {
        const token = headerValue(request.init, 'x-dashboard-token');
        if (token === TOKEN_OLD) {
          return jsonResponse(401, { error: { code: 'dashboard_auth', message: 'Dashboard action token and same origin required.' } });
        }
        assert.equal(token, TOKEN_NEW);
        return jsonResponse(200, { accepted: true });
      }
      throw new Error('unexpected request ' + request.url);
    },
  });

  harness.ids.get('ops-refresh').click();
  harness.ids.get('ops-restart').click();
  await settle();
  assert.equal(refreshes, 1, 'concurrent actions must dedupe the dashboard refresh');
  assert.equal(harness.confirmations, 1, 'restart keeps its existing confirmation rule');
  const accepted = harness.requests.filter((request) =>
    request.url.startsWith('/dashboard/api/')
    && headerValue(request.init, 'x-dashboard-token') === TOKEN_NEW
  );
  assert.equal(accepted.length, 2, 'both original actions retry after the shared refresh');
});

test('network failures and ambiguous 5xx responses are never retried', async () => {
  const networkState = makeDocumentState(TOKEN_OLD);
  const network = makeHarness({
    ...networkState,
    handler: async (request) => {
      if (request.url === '/dashboard/api/snapshot') return jsonResponse(503, {});
      if (request.url === '/dashboard/api/refresh') throw new Error('network unavailable');
      throw new Error('unexpected request ' + request.url);
    },
  });
  network.ids.get('ops-refresh').click();
  await settle();
  assert.equal(network.requests.filter((request) => request.url === '/dashboard/api/refresh').length, 1);
  assert.equal(network.requests.filter((request) => request.url === '/dashboard').length, 0);
  assert.match(network.doc.getElementById('ops-action-note').textContent, /network unavailable/i);

  const serverState = makeDocumentState(TOKEN_OLD);
  const server = makeHarness({
    ...serverState,
    handler: async (request) => {
      if (request.url === '/dashboard/api/snapshot') return jsonResponse(503, {});
      if (request.url === '/dashboard/api/restart') return jsonResponse(503, { error: { code: 'bridge_busy', message: 'ambiguous' } });
      throw new Error('unexpected request ' + request.url);
    },
  });
  server.ids.get('ops-restart').click();
  await settle();
  assert.equal(server.requests.filter((request) => request.url === '/dashboard/api/restart').length, 1);
  assert.equal(server.requests.filter((request) => request.url === '/dashboard').length, 0);
});

test('missing or invalid refreshed nonces fail honestly without executing the action', async () => {
  for (const html of ['<html><head></head></html>', '<meta name="dashboard-token" content="">']) {
    const documentState = makeDocumentState(TOKEN_OLD);
    const harness = makeHarness({
      ...documentState,
      handler: async (request) => {
        if (request.url === '/dashboard/api/snapshot') return jsonResponse(503, {});
        if (request.url === '/dashboard') return htmlResponse(html);
        if (request.url === '/dashboard/api/refresh') {
          if (headerValue(request.init, 'x-dashboard-token') === TOKEN_OLD) {
            return jsonResponse(401, { error: { code: 'dashboard_auth', message: 'Dashboard action token and same origin required.' } });
          }
          throw new Error('the action must not be retried without a valid nonce');
        }
        throw new Error('unexpected request ' + request.url);
      },
    });
    harness.ids.get('ops-refresh').click();
    await settle();
    assert.equal(harness.requests.filter((request) => request.url === '/dashboard/api/refresh').length, 1);
    assert.equal(harness.requests.filter((request) => request.url === '/dashboard').length, 1);
    assert.equal(harness.tokenMeta.getAttribute('content'), TOKEN_OLD);
    assert.match(harness.doc.getElementById('ops-action-note').textContent, /token|dashboard token/i);
  }
});

test('only the exact dashboard_auth rejection refreshes the token', async () => {
  const documentState = makeDocumentState(TOKEN_OLD);
  const harness = makeHarness({
    ...documentState,
    handler: async (request) => {
      if (request.url === '/dashboard/api/snapshot') return jsonResponse(503, {});
      if (request.url === '/dashboard/api/refresh') {
        return jsonResponse(403, { error: { code: 'dashboard_origin', message: 'Same-origin dashboard requests required.' } });
      }
      throw new Error('unexpected request ' + request.url);
    },
  });
  harness.ids.get('ops-refresh').click();
  await settle();
  assert.equal(harness.requests.filter((request) => request.url === '/dashboard/api/refresh').length, 1);
  assert.equal(harness.requests.filter((request) => request.url === '/dashboard').length, 0);
  assert.match(harness.doc.getElementById('ops-action-note').textContent, /dashboard_origin/i);
});
