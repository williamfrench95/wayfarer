// The read-only library of native sessions.

import { api } from '../core/api.js';
import { KEY_NATIVE_PROVIDER, NATIVE_LIMIT } from '../core/constants.js';
import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { isAuthError } from '../core/errors.js';
import { age, isNumber, isObject, shortId, text } from '../core/format.js';
import { state } from '../core/state.js';
import { markAuthStale } from '../core/status.js';
import { store } from '../core/storage.js';
import {
  mergeNativeSessions, nativeGroupNote, nativeGroups, nativeListErrorText, nativeNormaliseSession,
  nativeProviderTitle, nativeProviderValue, nativeSelectedRef, nativeSessionKey
} from './library-model.js';
import { openNativeSession } from './reader.js';

function nativeRow(entry) {
  const row = node('button', 'wf-item wf-native-row');
  row.type = 'button';
  row.setAttribute('aria-current', nativeSessionKey(entry) === nativeSelectedRef() ? 'true' : 'false');
  /* The backend title is the real native name. A session the bridge left
     untitled shows its short id, never a summary this page invented. */
  const name = entry.title || ('Session ' + shortId(entry.id));
  row.setAttribute('aria-label', name);
  row.title = name;
  /* The title element owns the full backend name as its tooltip and its
     accessible name, so a clipped long title stays readable without turning
     the row's pressable name into anything but the real title. */
  const title = node('span', 'wf-native-row-title', name);
  title.title = name;
  title.setAttribute('aria-label', name);
  row.appendChild(title);
  /* The provider is already carried by the selected tab, so the row shows a
     state dot instead of repeating "CODEX NOT-LOADED" in visible text. The
     dot keeps the provider and status as its tooltip and its accessible name,
     and the row's own aria-label keeps the pressable name at the real title. */
  const status = node('span', 'wf-native-row-status');
  const statusText = nativeProviderTitle(entry.provider) + (entry.status ? ' · ' + entry.status : '');
  status.title = statusText;
  status.setAttribute('aria-label', statusText);
  row.appendChild(status);
  row.appendChild(node('span', 'wf-item-when', isNumber(entry.updatedAt) ? age(entry.updatedAt) : ''));
  row.onclick = (function (provider, id) {
    return function () { openNativeSession(provider, id); };
  })(entry.provider, entry.id);
  return row;
}

function nativeGroupNode(group) {
  const box = node('div', 'wf-group wf-native-group');
  const head = node('div', 'wf-native-group-head');
  const project = group.project || {};
  /* The heading names what the bridge actually reported: its project name,
     else the working directory, else the reported source, and only then an
     honest "not reported". No group is ever given an invented project name. */
  const name = project.name || project.path
    || (project.source ? 'Reported source: ' + project.source : '')
    || 'Project not reported by the bridge';
  head.appendChild(node('span', 'wf-label', text(name)));
  if (project.path && project.path !== name) {
    head.appendChild(node('span', 'wf-native-path', text(project.path)));
  }
  box.appendChild(head);
  for (const entry of group.sessions) box.appendChild(nativeRow(entry));
  return box;
}

function renderNativeMore() {
  if (!el.nativeMore) return;
  el.nativeMore.hidden = !state.nativeNextCursor || state.nativeBusy;
  el.nativeMore.disabled = state.nativeBusy;
}

function renderNativeStatus(kind, message, retry) {
  if (!el.nativeStatus) return;
  clear(el.nativeStatus);
  el.nativeStatus.hidden = !message && !retry;
  el.nativeStatus.className = 'wf-empty' + (kind === 'error' ? ' wf-native-error' : '');
  if (message) el.nativeStatus.appendChild(node('span', null, message));
  if (retry) {
    const again = button('wf-link', 'Try again');
    again.onclick = retry;
    el.nativeStatus.appendChild(again);
  }
}

export function renderNativeLibrary() {
  if (el.viewWayfarer) el.viewWayfarer.setAttribute('aria-pressed', state.view === 'wayfarer' ? 'true' : 'false');
  if (el.viewNative) el.viewNative.setAttribute('aria-pressed', state.view === 'native' ? 'true' : 'false');
  if (el.viewWayfarerPane) el.viewWayfarerPane.hidden = state.view !== 'wayfarer';
  if (el.viewNativePane) el.viewNativePane.hidden = state.view !== 'native';
  if (el.nativeCodex) el.nativeCodex.setAttribute('aria-pressed', state.nativeProvider === 'codex' ? 'true' : 'false');
  if (el.nativeClaude) el.nativeClaude.setAttribute('aria-pressed', state.nativeProvider === 'claude' ? 'true' : 'false');
  /* The internal-session request is a Codex-only control because only the
     Codex catalog classifies internal sessions; Claude never sees it. */
  if (el.nativeInternalRow) el.nativeInternalRow.hidden = state.nativeProvider !== 'codex';
  if (el.nativeInternal) {
    el.nativeInternal.checked = state.nativeIncludeInternal === true;
    el.nativeInternal.disabled = state.nativeBusy;
  }
  if (!el.nativeSessions) return;
  clear(el.nativeSessions);
  if (el.nativeNote) el.nativeNote.textContent = nativeGroupNote();
  const groups = nativeGroups();
  for (const group of groups) el.nativeSessions.appendChild(nativeGroupNode(group));
  const retry = function () { loadNativeSessions({ reset: true }); };
  if (state.nativeBusy && !state.nativeLoaded) renderNativeStatus('busy', 'Loading native sessions…', null);
  else if (state.nativeAvailable === false) renderNativeStatus('empty', state.nativeError || 'This bridge does not expose a native session library yet.', null);
  else if (state.nativeError) renderNativeStatus('error', state.nativeError, retry);
  else if (state.nativeLoaded && !groups.length) renderNativeStatus('empty', 'No native ' + nativeProviderTitle(state.nativeProvider) + ' sessions were found on this computer.', null);
  else renderNativeStatus('', '', null);
  renderNativeMore();
}

export async function loadNativeSessions(options) {
  const settings = isObject(options) ? options : {};
  const reset = settings.reset === true;
  if (state.nativeBusy || state.authStale || state.unavailable) return;
  if (reset) {
    state.nativeSessions = [];
    state.nativeNextCursor = null;
    state.nativeError = '';
    state.nativeLoaded = false;
  }
  state.nativeBusy = true;
  state.nativeSeq += 1;
  const seq = state.nativeSeq;
  if (state.nativeAbort) state.nativeAbort.abort();
  const controller = new AbortController();
  state.nativeAbort = controller;
  renderNativeLibrary();
  try {
    let query = 'provider=' + encodeURIComponent(state.nativeProvider) + '&limit=' + NATIVE_LIMIT;
    /* Internal sessions are a Codex-only catalog class the reader asks for
       explicitly; Claude never carries the flag and nothing is inferred
       from a title. */
    if (state.nativeIncludeInternal && state.nativeProvider === 'codex') query += '&includeInternal=true';
    if (!reset && state.nativeNextCursor) query += '&cursor=' + encodeURIComponent(state.nativeNextCursor);
    const out = await api('/native-sessions?' + query, { signal: controller.signal });
    if (seq !== state.nativeSeq) return; /* A newer request owns this rail. */
    const payload = isObject(out) ? out : {};
    const raw = Array.isArray(payload.sessions) ? payload.sessions : Array.isArray(payload.items) ? payload.items : [];
    mergeNativeSessions(raw.map(nativeNormaliseSession).filter(Boolean));
    state.nativeNextCursor = text(payload.nextCursor).trim() || null;
    state.nativeSource = text(payload.source);
    state.nativeAvailable = payload.available === false ? false : true;
    /* The bridge reports an unavailable catalog as a message object, so read
       its message rather than stringifying the whole envelope into the rail. */
    state.nativeError = state.nativeAvailable === false
      ? (text(payload.error && payload.error.message) || text(payload.error)) : '';
    state.nativeLoaded = true;
  } catch (error) {
    if (seq !== state.nativeSeq) return;
    if (error.code === 'aborted') return;
    if (isAuthError(error)) { markAuthStale(); return; }
    state.nativeError = nativeListErrorText(error);
    state.nativeLoaded = true;
  } finally {
    if (seq === state.nativeSeq) {
      state.nativeBusy = false;
      state.nativeAbort = null;
      renderNativeLibrary();
    }
  }
}

export function setNativeProvider(provider) {
  const next = nativeProviderValue(provider);
  if (next === state.nativeProvider) { renderNativeLibrary(); return; }
  state.nativeProvider = next;
  store(KEY_NATIVE_PROVIDER, next);
  state.nativeSessions = [];
  state.nativeNextCursor = null;
  state.nativeLoaded = false;
  state.nativeError = '';
  state.nativeAvailable = true;
  if (state.nativeAbort) state.nativeAbort.abort();
  state.nativeAbort = null;
  state.nativeBusy = false;
  state.nativeSeq += 1;
  renderNativeLibrary();
  loadNativeSessions({ reset: true });
}
