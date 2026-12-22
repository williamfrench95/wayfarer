// The first render and the first reads, once the controls are wired.

import { renderComposer } from '../composer/composer.js';
import { buildProviderOptions, setMode, updateRouteLabel } from '../composer/controls.js';
import { autosize } from '../composer/input.js';
import { api } from '../core/api.js';
import { config } from '../core/config.js';
import { KEY_SESSION, KEY_SIDE_OPEN } from '../core/constants.js';
import { getDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { findSession } from '../core/session-view.js';
import { state } from '../core/state.js';
import { banner, markAuthStale, markUnavailable, noteError, renderStatus, setStatus } from '../core/status.js';
import { recall, store } from '../core/storage.js';
import { setContext, setSidebar } from '../layout/drawers.js';
import { renderWorkspace } from '../layout/workspace.js';
import { loadNativeSessions } from '../native/library.js';
import { openNativeSession } from '../native/reader.js';
import { applyStoredView } from '../native/view.js';
import { loadProjects, normaliseProjects } from '../projects/actions.js';
import { trackEffective } from '../session/effective-route.js';
import {
  loadSessions, normaliseSessions, openSession, scheduleList, scheduleSessionPoll
} from '../session/load.js';
import { refreshLiveTimes } from '../thread/live-view.js';
import { render } from './render.js';

function snapshotStale() {
  /* One cheap sanity check that the token this page carries is the one the
     running bridge expects. It is a GET, so it is read-only. */
  return api('/sessions').then(function (out) {
    renderWorkspace(out.workspace);
    state.capabilities = out.capabilities || state.capabilities;
    state.sessions = normaliseSessions(out);
    if (Array.isArray(out.projects)) { state.projects = normaliseProjects(out); state.projectsSupported = true; }
    buildProviderOptions();
    render();
    if (state.activeId && !findSession(state.activeId)) {
      /* The server no longer knows this conversation: forget only the id. */
      state.activeId = null;
      state.viewGen += 1;
      state.session = null;
      store(KEY_SESSION, null);
    }
    if (state.activeId) return openSession(state.activeId);
    const first = state.sessions.find(function (session) { return !session.archived && session.relation !== 'subagent'; });
    if (first) return openSession(first.id);
    setStatus('', 'Ready · no conversation yet');
    return null;
  });
}
export async function boot() {
  setMode('plan');
  el.input.value = getDraft(state.activeId);
  autosize();
  setContext(false);
  /* Layout only, read back on boot: the stored rail choice returns, and a
     first visit keeps the desktop column and the shut narrow drawer. */
  const storedSide = recall(KEY_SIDE_OPEN);
  setSidebar(storedSide === '1', storedSide !== null);
  applyStoredView();
  render();
  if (!config.token) {
    banner('This page was served without the per-process dashboard token, so no conversation can be read or written. Reload it from the bridge.',
      'Reload', function () { window.location.reload(); }, 'Token missing.');
    setStatus('error', 'Token missing');
    renderComposer();
    return;
  }
  setStatus('busy', 'Checking the bridge…');
  try {
    await snapshotStale();
    trackEffective();
    updateRouteLabel();
    if (state.view === 'native') {
      loadNativeSessions({ reset: true });
      if (state.nativeDetailId) openNativeSession(state.nativeDetailProvider, state.nativeDetailId);
    }
    loadProjects();
    loadSessions();
    scheduleSessionPoll();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    noteError('Bridge unreachable · ' + errorText(error));
    scheduleList();
  }
  state.tickTimer = setInterval(function () {
    if (state.turn || state.sending) renderStatus();
    if (state.turn) refreshLiveTimes();
  }, 1000);
}
