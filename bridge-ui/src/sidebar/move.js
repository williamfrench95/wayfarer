// Moves an existing conversation between projects.

import { PROJECT_MOVE_LIMIT } from '../core/constants.js';
import { button, node } from '../core/dom.js';
import { errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { isNumber, text } from '../core/format.js';
import { render, renderMemoryForm, renderSessions } from '../core/repaint.js';
import { findSession, projectName, turnWaiting } from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale, markUnavailable, noteError, setStatus } from '../core/status.js';
import { steerPending } from '../delivery/steering.js';
import { memoryPaneOpen } from '../layout/panes.js';
import { updateSession } from '../session/actions.js';
import { loadSessions } from '../session/load.js';

/* A conversation is moved, never copied: the same session id keeps its
   messages, its provider and its native handle, and only its projectId is
   PATCHed. Moving a running or waiting turn is refused here rather than
   guessed at, so the one write this page offers stays predictable. */
function sessionProjectId(id) {
  const known = findSession(id);
  if (known) return known.projectId ? text(known.projectId) : null;
  if (id && id === state.activeId && state.session) return state.session.projectId ? text(state.session.projectId) : null;
  return null;
}

export function moveBlocked(id) {
  if (state.moveBusy) return true;
  const target = text(id) || state.activeId;
  if (!target) return true;
  if (target === state.activeId) {
    return !!state.turn || (Array.isArray(state.pending) && state.pending.length > 0)
      || turnWaiting(state.turn) || !!steerPending();
  }
  const known = findSession(target);
  return !!(known && isNumber(known.pending) && known.pending > 0);
}

export function moveBlockedNote() {
  return 'Move is off while this conversation is running or waiting for an answer.';
}

/* The compact chooser every menu points at: the bridge's own project registry
   plus the explicit way back out. Nothing here renames, creates or deletes a
   project; a bridge with no registry gets the honest empty note instead. */
export function projectChooser(sessionId, close) {
  const current = sessionProjectId(sessionId);
  const box = node('div', 'wf-project-picker');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Move to project');
  const options = [];
  for (const project of state.projects) {
    if (!project || !project.id) continue;
    options.push({ id: text(project.id), name: text(project.name || project.title || project.id) });
    if (options.length >= PROJECT_MOVE_LIMIT) break;
  }
  for (const option of options) {
    const pick = button('wf-btn ghost wf-move-option', option.name);
    pick.setAttribute('data-wf-project', option.id);
    pick.setAttribute('aria-pressed', current === option.id ? 'true' : 'false');
    pick.onclick = (function (id) { return function (event) {
      event.preventDefault();
      event.stopPropagation();
      close();
      moveSessionToProject(sessionId, id);
    }; })(option.id);
    box.appendChild(pick);
  }
  const none = button('wf-btn ghost wf-move-option', 'No project');
  none.setAttribute('data-wf-project', '');
  none.setAttribute('aria-pressed', current ? 'false' : 'true');
  none.onclick = function (event) {
    event.preventDefault();
    event.stopPropagation();
    close();
    moveSessionToProject(sessionId, null);
  };
  box.appendChild(none);
  if (!options.length) {
    box.appendChild(node('p', 'wf-move-note', state.projectsSupported
      ? 'No projects yet · the conversation can still be moved to no project.'
      : 'No project registry reported by this bridge yet.'));
  }
  return box;
}

export function moveItem(opened, id) {
  const item = button('wf-btn ghost wf-menu-item', 'Move to project');
  item.setAttribute('role', 'menuitem');
  item.setAttribute('aria-haspopup', 'true');
  item.setAttribute('aria-expanded', opened ? 'true' : 'false');
  item.setAttribute('data-wf-action', 'move');
  const blocked = moveBlocked(id);
  item.disabled = blocked;
  item.title = blocked ? moveBlockedNote() : 'Move to another project';
  item.onclick = function (event) {
    event.preventDefault();
    event.stopPropagation();
    state.rowMoveOpen = opened ? null : text(id);
    renderSessions();
    if (!opened) {
      const chooser = document.querySelector('.wf-row-menu .wf-project-picker .wf-move-option');
      if (chooser && typeof chooser.focus === 'function') chooser.focus();
    }
  };
  item.addEventListener('focus', function () {
    const menu = item.closest ? item.closest('.wf-row-menu') : null;
    if (menu) state.rowMenuFocus = Array.prototype.indexOf.call(menu.querySelectorAll('.wf-menu-item'), item);
  });
  return item;
}

/* The PATCH is the whole write: on its success the local rail row and, when
   this is the open conversation, the session metadata both take the returned
   projectId, then the counts, grouping and sidebar refresh from the server. */
async function moveSessionToProject(id, projectId) {
  const target = text(id);
  if (!target || state.moveBusy) return;
  const next = projectId ? text(projectId) : null;
  if (sessionProjectId(target) === next) return;
  state.moveBusy = true;
  try {
    const session = await updateSession(target, { projectId: next });
    const written = session && Object.prototype.hasOwnProperty.call(session, 'projectId')
      ? (session.projectId ? text(session.projectId) : null) : next;
    const known = findSession(target);
    if (known) known.projectId = written;
    if (target === state.activeId && state.session) state.session.projectId = written;
    render();
    if (memoryPaneOpen()) renderMemoryForm();
    setStatus('', written ? 'Moved to ' + projectName(written) : 'Moved out of its project');
    loadSessions();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    noteError('Move refused · ' + errorText(error));
  } finally {
    state.moveBusy = false;
  }
}
