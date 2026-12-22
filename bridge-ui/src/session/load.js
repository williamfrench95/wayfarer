// Reads, applies and polls conversations.

import { buildProviderOptions, updateRouteLabel } from '../composer/controls.js';
import { autosize, persistDraftNow } from '../composer/input.js';
import { renderContext } from '../context/panel.js';
import { api } from '../core/api.js';
import { adoptModels } from '../core/config.js';
import {
  KEY_SESSION, LIST_MS, MESSAGE_RENDER_LIMIT, POLL_BUSY_MS, POLL_HIDDEN_MS, POLL_IDLE_MS
} from '../core/constants.js';
import { getDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { partialFrom, pendingFrom } from '../core/envelope.js';
import { errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { isNumber, isObject, text } from '../core/format.js';
import { render, renderActions, renderCrumb, renderProjects, renderSessions } from '../core/repaint.js';
import { findSession, isSubagentSession } from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale, markUnavailable, noteError, renderStatus, setStatus } from '../core/status.js';
import { store } from '../core/storage.js';
import { reconcilePendingSends, sendRecord, sendUncertain } from '../delivery/records.js';
import { reconcileSteeringReceipts, steerPending } from '../delivery/steering.js';
import { contextPaneOpen } from '../layout/panes.js';
import { renderWorkspace } from '../layout/workspace.js';
import { normaliseProjects } from '../projects/actions.js';
import { expandSessionAncestors } from '../sidebar/tree.js';
import { childrenRunning, workerUnsupported } from '../workers/identity.js';
import { loadChildDetail, loadChildren } from '../workers/requests.js';
import { trackEffective } from './effective-route.js';

/* A resolved, interrupted or cancelled request can never be answered again, so
   its held draft and its old error are dropped instead of lingering. */
function pruneAnswerState(payload) {
  if (!isObject(payload)) return;
  const list = Array.isArray(payload.interactions) ? payload.interactions
    : isObject(payload.session) && Array.isArray(payload.session.interactions) ? payload.session.interactions : [];
  for (const entry of list) {
    if (!isObject(entry) || entry.status === 'pending') continue;
    const id = text(entry.id);
    if (!id) continue;
    delete state.answerDrafts[id];
    delete state.interactionErrors[id];
  }
}

export function applyPayload(payload, options) {
  const envelope = isObject(payload) ? payload : {};
  const session = isObject(envelope.session) ? envelope.session : envelope;
  if (isObject(session) && (session.id || Array.isArray(session.messages))) {
    state.session = session;
    if (session.id) state.activeId = text(session.id);
    state.turn = session.turn || session.activeTurn || null;
    reconcileSteeringReceipts(envelope, session);
    reconcilePendingSends(session);
  }
  state.pending = pendingFrom(envelope, state.session);
  state.partial = partialFrom(envelope, state.session, state.turn);
  if (isObject(envelope.context)) state.contextPreview = { sessionId: state.activeId, context: envelope.context };
  pruneAnswerState(envelope);
  const known = findSession(state.activeId);
  /* The list may report "needs you" before the detail payload with the actual
     card arrives. That is shown as a notice, never as a card without an id. */
  state.pendingHint = !!(known && !state.turn && !state.pending.length && isNumber(known.pending) && known.pending > 0);
  trackEffective();
  updateRouteLabel();
  render();
  scheduleSessionPoll();
}

export function applySession(session, options) {
  applyPayload(isObject(session) ? { session: session } : {}, options);
}

export function normaliseSessions(payload) {
  const raw = payload && (payload.sessions || payload.items);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isObject).map(function (session) {
    return {
      id: text(session.id),
      title: text(session.title),
      updatedAt: isNumber(session.updatedAt) ? session.updatedAt : null,
      projectId: session.projectId ? text(session.projectId) : null,
      workspaceId: session.workspaceId ? text(session.workspaceId) : null,
      parentSessionId: session.parentSessionId ? text(session.parentSessionId) : null,
      relation: session.relation === 'subagent' ? 'subagent' : null,
      pinned: session.pinned === true,
      archived: session.archived === true,
      mode: session.mode ? text(session.mode) : null,
      pending: isNumber(session.pending) ? session.pending : session.pending === true ? 1 : 0
    };
  }).filter(function (session) { return session.id; });
}

export async function loadSessions() {
  if (state.listBusy || state.authStale) return;
  state.listBusy = true;
  state.listSeq += 1;
  try {
    const out = await api('/sessions');
    renderWorkspace(out.workspace);
    if (out.capabilities && out.capabilities !== state.capabilities) {
      state.capabilities = out.capabilities;
      adoptModels(out.capabilities.models);
      buildProviderOptions();
    } else if (out.capabilities) {
      state.capabilities = out.capabilities;
    }
    state.sessions = normaliseSessions(out);
    if (Array.isArray(out.projects)) { state.projects = normaliseProjects(out); state.projectsSupported = true; }
    renderSessions();
    renderProjects();
    renderCrumb();
    renderActions();
    renderContext();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    noteError('Conversation list unavailable · ' + errorText(error));
  } finally {
    state.listBusy = false;
    scheduleList();
  }
}

export async function openSession(id) {
  if (!id) return;
  if (state.activeId === id && state.session) { scheduleSessionPoll(); return; }
  if (state.session) persistDraftNow();
  if (state.activeId && state.session) state.readPositions[state.activeId] = el.thread.scrollTop;
  state.restorePosition = Object.hasOwn(state.readPositions, id) ? { id: id, top: state.readPositions[id] } : null;
  state.openSeq += 1;
  const seq = state.openSeq;
  if (state.openAbort) state.openAbort.abort();
  const controller = new AbortController();
  state.openAbort = controller;
  state.activeId = text(id);
  state.viewGen += 1;
  state.session = null;
  state.turn = null;
  state.pending = [];
  state.pendingHint = false;
  state.interactionErrors = {};
  state.partial = '';
  state.lastError = '';
  store(KEY_SESSION, state.activeId);
  el.input.value = getDraft(state.activeId);
  autosize();
  render();
  setStatus('busy', 'Loading conversation…');
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '?limit=' + MESSAGE_RENDER_LIMIT, { signal: controller.signal });
    if (seq !== state.openSeq) return; /* A newer selection owns the view. */
    expandSessionAncestors(out.session);
    applyPayload(out, { keepScroll: true });
    if (!state.turn && !state.pending.length && !state.lastError) setStatus('', 'Idle · server history loaded');
    renderStatus();
  } catch (error) {
    if (seq !== state.openSeq) return;
    if (error.code === 'aborted') return;
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    if (error.status === 404) {
      noteError('That conversation is no longer on the server.');
      state.session = null;
      state.activeId = null;
      state.viewGen += 1;
      store(KEY_SESSION, null);
      render();
      loadSessions();
      return;
    }
    noteError('Could not open this conversation · ' + errorText(error));
  } finally {
    if (seq === state.openSeq) state.openAbort = null;
  }
}

export async function refreshSession(options) {
  if (!state.activeId || state.authStale) return;
  /* A read-only native transcript is on screen: a poll must never repaint or
     steal that view. Returning to Wayfarer refreshes explicitly instead. */
  if (state.view === 'native') return;
  if (state.sessionBusy) return;
  if (state.openAbort) state.openAbort.abort();
  state.sessionBusy = true;
  const seq = state.openSeq;
  const controller = new AbortController();
  state.pollAbort = controller;
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '?limit=' + MESSAGE_RENDER_LIMIT, { signal: controller.signal });
    if (seq !== state.openSeq) return;
    const keep = options && options.keepScroll;
    applyPayload(out, { keepScroll: keep });
    if (state.children !== null && !workerUnsupported() && !isSubagentSession()) {
      loadChildren(childrenRunning() || !!state.childDetailId);
    }
    if (!state.turn && !state.pending.length && !state.lastError) setStatus('', 'Idle · server history loaded');
  } catch (error) {
    if (seq !== state.openSeq || error.code === 'aborted') return;
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    noteError('Poll failed · ' + errorText(error));
  } finally {
    state.sessionBusy = false;
  }
}

export function refreshSelectedChild() {
  if (!state.childDetailId || !contextPaneOpen() || state.childBusy) return Promise.resolve();
  return loadChildDetail(state.childDetailId, { refresh: true });
}

export function scheduleSessionPoll() {
  clearTimeout(state.sessionTimer);
  if (state.authStale || state.unavailable || !state.activeId) return;
  /* While the native library owns the reading column the Wayfarer poll stays
     stopped, so a running turn can neither repaint nor replace it. */
  if (state.view === 'native') return;
  /* A submission with no definite outcome is reconciled promptly: the poll
     that carries the server's own history (or its steering receipts) is what
     settles it, so this surface never has to resend to find out. */
  const unresolved = state.turn || state.pending.length || !!steerPending() || sendUncertain(sendRecord());
  const interval = unresolved ? POLL_BUSY_MS : document.hidden ? POLL_HIDDEN_MS : POLL_IDLE_MS;
  state.sessionTimer = setTimeout(function () {
    refreshSession({ keepScroll: true })
      .then(function () { return refreshSelectedChild(); })
      .then(scheduleSessionPoll, scheduleSessionPoll);
  }, interval);
}

export function scheduleList() {
  clearTimeout(state.listTimer);
  if (state.authStale || state.unavailable) return;
  state.listTimer = setTimeout(function () { loadSessions(); }, LIST_MS);
}

export function pollNow() {
  scheduleSessionPoll();
  scheduleList();
}
