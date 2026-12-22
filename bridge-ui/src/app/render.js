// Renders the whole view from the state.

import { renderComposer } from '../composer/composer.js';
import { renderContext } from '../context/panel.js';
import { state } from '../core/state.js';
import { renderStatus } from '../core/status.js';
import { renderActions, renderCrumb } from '../header/header.js';
import { renderNativeLibrary } from '../native/library.js';
import { renderNativeReader } from '../native/reader.js';
import { renderProjects } from '../projects/projects.js';
import { renderSessions } from '../sidebar/sessions.js';
import { renderThread } from '../thread/render.js';
import { dropTrajectoryPanel, refreshLiveTrajectory } from '../thread/trajectory.js';
import { renderWorkers } from '../workers/panel.js';

/* A selected trajectory belongs to the conversation it was opened in; a
   different conversation closes the pane instead of showing stale steps. */
function syncTrajectory() {
  const focus = state.trajectoryFocus;
  if (!focus) return;
  if (focus.sessionId && state.activeId && focus.sessionId !== state.activeId) {
    state.trajectoryFocus = null;
    dropTrajectoryPanel();
  }
}

/* Handoff and reclaim results belong to one conversation only. */
let scopedSessionId = null;

function syncSessionScoped() {
  if (scopedSessionId === state.activeId) return;
  scopedSessionId = state.activeId;
  state.handoff = {};
  state.handoffCopied = {};
  state.handoffError = {};
  state.reclaimError = '';
  state.children = null;
  state.childrenAt = 0;
  state.childrenError = '';
  state.childrenUnsupported = false;
  state.childDetailId = null;
  state.childDetail = null;
  state.childPartial = '';
  state.childPending = [];
  if (state.childAbort) state.childAbort.abort();
  state.childAbort = null;
  state.childBusy = false;
  state.childError = '';
  state.delegateError = '';
  state.delegateNotice = '';
}

export function render() {
  syncSessionScoped();
  syncTrajectory();
  renderCrumb();
  renderThread();
  renderStatus();
  renderComposer();
  renderActions();
  renderProjects();
  renderSessions();
  renderNativeLibrary();
  renderContext();
  renderWorkers();
  renderNativeReader();
  refreshLiveTrajectory();
}
