// HTTP access to the bridge, and the single token refresh and replay after a 401 or 403.

import { cleanPath, cleanToken, config, meta } from './config.js';
import { REQUEST_TIMEOUT_MS } from './constants.js';
import { ApiError, isAuthError } from './errors.js';
import { isObject, text } from './format.js';
import { renderComposer } from './repaint.js';
import { state } from './state.js';
import { banner, renderStatus } from './status.js';

/* The per-process dashboard nonce rides one <meta> element. These three
   helpers let a refused request pick up the token a restarted bridge just
   templated, without a reload and without ever writing the token to storage,
   a log line or an error message. */
const TOKEN_META = 'dashboard-token';
let tokenRefresh = null;

function adoptToken(value) {
  const token = cleanToken(value);
  if (!token) return '';
  config.token = token;
  if (!config.base) config.base = cleanPath(meta('wayfarer-base')) || '/dashboard/api/chat';
  try {
    const node = document.querySelector('meta[name="' + TOKEN_META + '"]');
    if (node && typeof node.setAttribute === 'function') node.setAttribute('content', token);
  } catch (error) { /* a document without the meta still uses the in-memory token */ }
  return token;
}

/* One same-origin GET of the dashboard serves every request that was refused
   at the same instant: while a refresh is in flight, callers share it and no
   second GET is issued. A failed refresh resolves null and the caller keeps
   its original refusal, so a transient network problem is never retried. */
function refreshToken() {
  if (tokenRefresh) return tokenRefresh;
  tokenRefresh = (async function () {
    let response;
    try {
      response = await fetch('/dashboard', {
        method: 'GET', headers: { accept: 'text/html' },
        cache: 'no-store', credentials: 'same-origin', redirect: 'error'
      });
    } catch (error) { return ''; }
    if (!response || !response.ok) return '';
    let html = '';
    try { html = await response.text(); } catch (error) { return ''; }
    let found = '';
    try {
      const parsed = new DOMParser().parseFromString(String(html || ''), 'text/html');
      const node = parsed && typeof parsed.querySelector === 'function'
        ? parsed.querySelector('meta[name="' + TOKEN_META + '"]') : null;
      found = node ? node.getAttribute('content') : '';
    } catch (error) { return ''; }
    return adoptToken(found);
  })();
  const pending = tokenRefresh;
  const release = function () { if (tokenRefresh === pending) tokenRefresh = null; };
  pending.then(release, release);
  return pending;
}

function markAuthFresh() {
  if (!state.authStale) return;
  state.authStale = false;
  if (!state.unavailable && !state.lastError) banner('');
  renderStatus();
  renderComposer();
}

function timeoutSignal(outer) {
  const controller = new AbortController();
  function abort() { controller.abort(); }
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS);
  return {
    signal: controller.signal,
    done: function () {
      clearTimeout(timer);
      if (outer) outer.removeEventListener('abort', abort);
    }
  };
}

/* One transport for every surface of this page. `url` is the whole target:
   the conversation API passes its base-relative path through api() below, and
   the memory inspector, which lives under a different cockpit prefix, passes
   its own absolute path. Token header, timeout, no-store, omitted credentials
   and the refusal to follow a redirect are identical for both. */
export async function transport(url, options) {
  const settings = options || {};
  if (!config.token) throw ApiError('This page has no dashboard token. Reload it from the bridge.', 0, 'token_missing');
  let refreshed = false;
  for (;;) {
    const headers = { 'x-dashboard-token': config.token, accept: 'application/json' };
    let body;
    if (settings.body !== undefined && settings.body !== null) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(settings.body);
    }
    const guard = timeoutSignal(settings.signal);
    let response;
    try {
      response = await fetch(url, {
        method: settings.method || 'GET', headers: headers, body: body,
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: guard.signal
      });
    } catch (error) {
      guard.done();
      if (error && error.name === 'AbortError') {
        const reason = settings.signal && settings.signal.aborted ? 'aborted' : 'timeout';
        throw ApiError(reason === 'timeout' ? 'The bridge did not answer in time.' : 'Request cancelled.', 0, reason);
      }
      throw ApiError('The bridge is not reachable from this page.', 0, 'network');
    }
    guard.done();
    let payload = {};
    try { payload = await response.json(); } catch (error) { payload = {}; }
    /* Any accepted request proves the token this page carries is the one the
       bridge accepts, so a stale mark is cleared here too: a send that
       reconnects on its own never leaves the page demanding a reload. */
    if (response.ok) { markAuthFresh(); return payload; }
    const detail = isObject(payload) && isObject(payload.error) ? payload.error : {};
    const failure = ApiError(text(detail.message) || ('Request failed with HTTP ' + response.status + '.'), response.status, text(detail.code));
    /* A fresh nonce is only ever retried in place for the explicit auth
       refusal (401/403) that the bridge answers before it reads or changes
       the action body: the original request was refused, not applied, so the
       retry carries exactly one mutation. A network failure, a lost answer or
       any 5xx is uncertain and is never retried, and an outer abort stops the
       retry because the reader moved on. */
    if (refreshed || !isAuthError(failure) || (settings.signal && settings.signal.aborted)) throw failure;
    refreshed = true;
    const next = await refreshToken();
    if (!next) throw failure;
  }
}

export function api(path, options) {
  return transport(config.base + path, options);
}
