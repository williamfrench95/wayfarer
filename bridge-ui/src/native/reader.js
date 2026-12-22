// The read-only native transcript reader.

import { api } from '../core/api.js';
import { KEY_NATIVE_PROVIDER, KEY_NATIVE_REF } from '../core/constants.js';
import { button, clear, node, textNode } from '../core/dom.js';
import { el } from '../core/elements.js';
import { isAuthError } from '../core/errors.js';
import { isObject, shortId, text } from '../core/format.js';
import { renderNativeLibrary } from '../core/repaint.js';
import { state } from '../core/state.js';
import { markAuthStale } from '../core/status.js';
import { store } from '../core/storage.js';
import { setContext, setSidebar } from '../layout/drawers.js';
import { copyAction, renderRich } from '../markdown/blocks.js';
import { nearBottom, updateJumpButton } from '../thread/position.js';
import { deepLink, resumeCommand, safeNativeId } from './handles.js';
import {
  nativeDetailErrorText, nativeNormaliseProject, nativeProviderTitle, nativeProviderValue
} from './library-model.js';

function nativeMessageNode(message) {
  const role = text(message.role || message.author || 'message');
  const kind = role === 'user' ? 'user' : '';
  const wrapper = node('article', 'wf-msg' + (kind ? ' wf-msg-' + kind : ''));
  wrapper.appendChild(node('div', 'wf-msg-head', role === 'user' ? 'You' : role === 'assistant' ? 'Assistant' : role));
  /* The same DOM-only renderer the conversation thread uses, so a native
     transcript can never be trusted as HTML and never needs a second path. */
  renderRich(wrapper, message.content);
  return wrapper;
}

/* The Codex thread link is the one verified native deep link; Claude has only
   its CLI resume line, so this offers a copy and never a desktop URL guess. */
function nativeProvenance(detail, provider) {
  const box = node('div', 'wf-msg-tools');
  const id = safeNativeId(detail.id || state.nativeDetailId);
  if (!id) return box;
  if (provider === 'codex') {
    const link = deepLink('codex', id);
    if (link) {
      const anchor = node('a', 'wf-btn ghost', 'Open in Codex');
      anchor.setAttribute('href', link);
      anchor.setAttribute('rel', 'noopener');
      box.appendChild(anchor);
      box.appendChild(node('span', 'wf-card-note', 'Opens the Codex app for this thread. This page never follows the link by itself.'));
    }
    return box;
  }
  const command = resumeCommand('claude', id);
  if (command) {
    box.appendChild(node('code', null, command));
    box.appendChild(textNode(' '));
    box.appendChild(copyAction(button('wf-link', 'Copy resume command'), command, 'Copy resume command', 'Copy blocked — select the command'));
    box.appendChild(node('span', 'wf-card-note', 'Copy-only: the Claude desktop import is unverified, so no link is offered.'));
  }
  return box;
}

/* The reader body is rebuilt only when the selection or its payload changes,
   so a Wayfarer poll that lands while a transcript is open cannot repaint it. */
let readerStamp = '';
let readerSessionKey = '';

export function renderNativeReader() {
  const reading = state.view === 'native' && !!state.nativeDetailId;
  if (el.main) el.main.hidden = reading;
  if (el.nativeReader) el.nativeReader.hidden = !reading;
  if (el.nativeTruncated) el.nativeTruncated.hidden = true;
  if (!reading || !el.nativeReader) { readerStamp = ''; readerSessionKey = ''; return; }
  const stamp = text(state.nativeDetailProvider) + ':' + text(state.nativeDetailId) + ':'
    + (state.nativeDetailBusy ? '1' : '0') + ':' + (state.nativeDetail ? '1' : '0') + ':'
    + (state.nativeDetailTruncated ? '1' : '0') + ':' + text(state.nativeDetailError);
  if (stamp === readerStamp) return;
  readerStamp = stamp;
  const detail = isObject(state.nativeDetail) ? state.nativeDetail : null;
  const provider = nativeProviderValue(state.nativeDetailProvider);
  const project = nativeNormaliseProject(detail ? detail.project : null);
  if (el.nativeBadge) el.nativeBadge.textContent = 'Read-only preview';
  if (el.nativeTitle) el.nativeTitle.textContent = nativeReaderTitle(provider, detail);
  if (el.nativeSub) {
    const source = text(state.nativeDetailSource) || (detail ? text(detail.source) : '');
    const parts = [nativeProviderTitle(provider)];
    parts.push(source ? 'source ' + source : 'source not reported');
    if (project.name || project.path) parts.push('project ' + (project.name || project.path));
    if (project.name && project.path) parts.push(project.path);
    el.nativeSub.textContent = parts.join(' · ');
  }
  /* The bridge reads a bounded window of the provider's transcript. When it
     says so, the reader states the cap; it never implies the whole native
     history was imported, and it never offers to page it here. */
  if (el.nativeTruncated) {
    el.nativeTruncated.hidden = !state.nativeDetailTruncated;
    el.nativeTruncated.textContent = state.nativeDetailTruncated
      ? 'Preview only · the bridge capped this read, so older messages or longer text are not shown here. Nothing was imported or changed.' : '';
  }
  if (!el.nativeThread) return;
  /* A re-read of the same session (a selection change or a manual refresh)
     keeps the reader's place instead of yanking the transcript to the top,
     and the jump control follows the same anchored reading position. */
  const thisSession = text(state.nativeDetailProvider) + ':' + text(state.nativeDetailId);
  const sameSession = thisSession === readerSessionKey;
  readerSessionKey = thisSession;
  const fromBottom = sameSession ? nearBottom(el.nativeThread) : true;
  const keepTop = el.nativeThread.scrollTop;
  clear(el.nativeThread);
  el.nativeThread.appendChild(node('p', 'wf-card-note',
    'Read-only preview. Open in the app, or start a new Wayfarer chat.'));
  if (state.nativeDetailBusy && !detail) {
    el.nativeThread.appendChild(node('p', 'wf-thread-empty', 'Loading the native transcript…'));
    return;
  }
  if (state.nativeDetailError) {
    const failure = node('div', 'wf-card wf-native-failure');
    failure.appendChild(node('p', 'wf-card-error', state.nativeDetailError));
    const again = button('wf-btn ghost', 'Try again');
    again.onclick = function () { openNativeSession(state.nativeDetailProvider, state.nativeDetailId); };
    failure.appendChild(again);
    el.nativeThread.appendChild(failure);
    return;
  }
  if (!detail) {
    el.nativeThread.appendChild(node('p', 'wf-thread-empty', 'Pick a session from the list to read its transcript.'));
    return;
  }
  const list = Array.isArray(detail.messages) ? detail.messages.filter(isObject) : [];
  if (!list.length) el.nativeThread.appendChild(node('p', 'wf-thread-empty', 'The bridge returned no messages for this session.'));
  for (const message of list) el.nativeThread.appendChild(nativeMessageNode(message));
  const provenance = nativeProvenance(detail, provider);
  if (provenance.firstChild) el.nativeThread.appendChild(provenance);
  if (fromBottom) el.nativeThread.scrollTop = el.nativeThread.scrollHeight;
  else {
    el.nativeThread.scrollTop = keepTop;
    updateJumpButton(el.nativeThread);
  }
}

export async function openNativeSession(provider, id) {
  const providerId = nativeProviderValue(provider);
  const nativeId = text(id).trim();
  if (!nativeId) return;
  setSidebar(false);
  setContext(false);
  state.nativeProvider = providerId;
  store(KEY_NATIVE_PROVIDER, providerId);
  state.nativeDetailProvider = providerId;
  state.nativeDetailId = nativeId;
  store(KEY_NATIVE_REF, providerId + ':' + nativeId);
  state.nativeDetail = null;
  state.nativeDetailSource = '';
  state.nativeDetailTruncated = false;
  state.nativeDetailError = '';
  state.nativeDetailBusy = true;
  state.nativeDetailSeq += 1;
  const seq = state.nativeDetailSeq;
  if (state.nativeDetailAbort) state.nativeDetailAbort.abort();
  const controller = new AbortController();
  state.nativeDetailAbort = controller;
  readerStamp = '';
  renderNativeLibrary();
  renderNativeReader();
  try {
    const out = await api('/native-sessions/' + encodeURIComponent(providerId) + '/' + encodeURIComponent(nativeId),
      { signal: controller.signal });
    if (seq !== state.nativeDetailSeq) return; /* A newer selection owns the reader. */
    const payload = isObject(out) ? out : {};
    const session = isObject(payload.session) ? payload.session : (isObject(out) ? out : null);
    state.nativeDetail = isObject(session) ? session : null;
    state.nativeDetailSource = text(payload.source || (isObject(session) ? session.source : ''));
    /* A bounded read is a preview, not the provider's whole transcript. The
       flag is carried through to the reader so the cap is never silent. */
    state.nativeDetailTruncated = payload.truncated === true;
    state.nativeProvider = nativeProviderValue((isObject(session) && session.provider) || providerId);
  } catch (error) {
    if (seq !== state.nativeDetailSeq) return;
    if (error.code === 'aborted') return;
    if (isAuthError(error)) { markAuthStale(); return; }
    state.nativeDetail = null;
    state.nativeDetailError = nativeDetailErrorText(error);
  } finally {
    if (seq === state.nativeDetailSeq) {
      state.nativeDetailBusy = false;
      state.nativeDetailAbort = null;
      readerStamp = '';
      renderNativeLibrary();
      renderNativeReader();
    }
  }
}

/* The reader heading keeps the real catalog name when the detail payload has
   no title of its own, so an opened session is not relabelled with a
   provider-plus-id string the row already knew better. The detail title still
   wins whenever the bridge reported one. */
function nativeReaderTitle(provider, detail) {
  const named = detail ? text(detail.title || detail.name).trim() : '';
  if (named) return named;
  const id = text(state.nativeDetailId).trim();
  for (const session of state.nativeSessions) {
    if (session && session.provider === provider && session.id === id && session.title) return session.title;
  }
  return nativeProviderTitle(provider) + ' session ' + shortId(state.nativeDetailId);
}

/* Reopening the reader must repaint it, even when the same transcript is still loaded. */
export function forgetPaintedReader() {
  readerStamp = '';
}
