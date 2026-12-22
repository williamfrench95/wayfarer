// Loads child conversations and delegates new ones.

import { api } from '../core/api.js';
import { LIST_MS, MESSAGE_RENDER_LIMIT } from '../core/constants.js';
import { partialFrom, pendingFrom } from '../core/envelope.js';
import { errorText, isAuthError } from '../core/errors.js';
import { isObject, shortId, text } from '../core/format.js';
import { renderDelegateControls, renderWorkers } from '../core/repaint.js';
import { isSubagentSession } from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale } from '../core/status.js';
import { idleParent, normaliseChildren, workerUnsupported } from './identity.js';

export async function loadChildren(force) {
  if (!state.activeId || workerUnsupported() || isSubagentSession()) return;
  if (state.childrenBusy || state.authStale || state.unavailable) return;
  if (!force && Date.now() - state.childrenAt < LIST_MS) return;
  const seq = state.openSeq;
  state.childrenBusy = true;
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '/children');
    if (seq !== state.openSeq) return;
    state.children = normaliseChildren(out);
    state.childrenError = '';
    state.childrenUnsupported = false;
    state.childrenAt = Date.now();
  } catch (error) {
    if (seq !== state.openSeq) return;
    if (isAuthError(error)) { markAuthStale(); return; }
    if (error.status === 404 || error.status === 405 || error.code === 'unsupported') {
      state.childrenUnsupported = true;
      state.children = [];
    } else {
      state.childrenError = 'Subagent chats unavailable · ' + errorText(error);
      state.children = [];
    }
    state.childrenAt = Date.now();
  } finally {
    state.childrenBusy = false;
    renderWorkers();
  }
}

/* A click toggles the selected child; a poll refreshes it without closing the
   pane and keeps the previous transcript visible until the new one arrives. */
export async function loadChildDetail(id, options) {
  const settings = isObject(options) ? options : {};
  const refresh = settings.refresh === true;
  const childId = text(id);
  if (!childId) return;
  const sameSelected = state.childDetailId === childId;
  if (!refresh && sameSelected && isObject(state.childDetail)) {
    if (state.childAbort) state.childAbort.abort();
    state.childAbort = null;
    state.childDetailId = null;
    state.childDetail = null;
    state.childPartial = '';
    state.childPending = [];
    state.childBusy = false;
    state.childError = '';
    renderWorkers();
    return;
  }
  if (refresh && state.childBusy) return;
  if (state.childAbort) state.childAbort.abort();
  const controller = new AbortController();
  state.childAbort = controller;
  state.childDetailId = childId;
  if (!refresh || !sameSelected) {
    state.childDetail = null;
    state.childPartial = '';
    state.childPending = [];
  }
  state.childError = '';
  state.childBusy = true;
  renderWorkers();
  const seq = state.openSeq;
  try {
    const out = await api('/sessions/' + encodeURIComponent(childId) + '?limit=' + MESSAGE_RENDER_LIMIT,
      { signal: controller.signal });
    if (state.childAbort !== controller || controller.signal.aborted) return;
    if (seq !== state.openSeq || state.childDetailId !== childId) return;
    const session = isObject(out) && isObject(out.session) ? out.session : (isObject(out) ? out : null);
    state.childDetail = session;
    state.childPartial = partialFrom(out, session, session && (session.turn || session.activeTurn));
    state.childPending = pendingFrom(out, session);
  } catch (error) {
    if (error.code === 'aborted') return;
    if (state.childAbort !== controller || controller.signal.aborted) return;
    if (seq !== state.openSeq || state.childDetailId !== childId) return;
    if (isAuthError(error)) { markAuthStale(); return; }
    if (error.status === 404 || !refresh || !isObject(state.childDetail)) {
      state.childDetail = null;
      state.childPartial = '';
      state.childPending = [];
    }
    state.childError = error.status === 404
      ? 'That subagent chat is no longer on the server.'
      : 'Could not open that subagent chat · ' + errorText(error);
  } finally {
    /* Only the request that still owns the pane may hand back the busy flag: an
       abandoned read must not clear the busy state of the one that replaced it. */
    if (state.childAbort === controller) {
      state.childBusy = false;
      state.childAbort = null;
    }
    if (state.childDetailId === childId) renderWorkers();
  }
}

/* One delegate: the body is exactly {text, provider}; a 202 answer carries the
   child session and the turn id. Nothing is launched from this page. */
export async function delegateTurn() {
  const value = text(state.delegateText).trim();
  if (!value || state.delegating || !idleParent()) return;
  state.delegating = true;
  state.delegateError = '';
  state.delegateNotice = '';
  renderDelegateControls();
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '/children',
      { method: 'POST', body: { text: value, provider: state.delegateProvider } });
    const child = isObject(out) && isObject(out.session) ? out.session : null;
    state.delegateText = '';
    state.delegateNotice = 'Delegated' + (child && child.id ? ' to ' + shortId(child.id) : '')
      + (text(out && out.turnId) ? ' · turn ' + shortId(out.turnId) : '')
      + ' · it runs in its own chat, never in this transcript.';
    state.children = null;
    if (child && child.id) state.childDetailId = text(child.id);
    state.childDetail = null;
    state.childError = '';
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (error.status === 404 || error.status === 405) {
      state.childrenUnsupported = true;
      state.delegateError = 'This bridge build does not expose the subagent chat route yet, so nothing was delegated.';
    } else {
      state.delegateError = 'Delegation refused · ' + errorText(error);
    }
  } finally {
    state.delegating = false;
    renderWorkers();
    if (!state.delegateError) {
      loadChildren(true);
      if (state.childDetailId) loadChildDetail(state.childDetailId, { refresh: true });
    }
  }
}
