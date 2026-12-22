// The conversation header and its action menu.

import { clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { titleOf } from '../core/format.js';
import { activeMeta, findSession, projectName, subagentParentId } from '../core/session-view.js';
import { state } from '../core/state.js';
import { renderNativeContinuation } from '../native/handoff.js';
import { openSession } from '../session/load.js';
import { moveBlocked, moveBlockedNote } from '../sidebar/move.js';
import { lastMessageId } from '../thread/position.js';
import { closeHeaderMenu, closeHeaderMovePicker, headerMoveItem, headerRelayItem } from './menu.js';

export function renderCrumb() {
  const current = activeMeta();
  const parentId = subagentParentId(current);
  if (el.parentBack) {
    el.parentBack.hidden = !parentId;
    const parent = findSession(parentId);
    el.parentBack.textContent = subagentParentId(parent) ? '← Parent chat' : '← Main chat';
    el.parentBack.setAttribute('title', parent ? 'Back to ' + titleOf(parent) : 'Back to parent conversation');
    el.parentBack.setAttribute('aria-label', parent ? 'Back to ' + titleOf(parent) : 'Back to parent conversation');
    el.parentBack.onclick = parentId ? function () { openSession(parentId); } : null;
  }
  if (el.title) el.title.textContent = parentId ? 'Subagent chat' : 'Conversations';
  if (!state.activeId) {
    el.crumb.textContent = 'No conversation selected · pick one from the list or start a new one';
    return;
  }
  const meta = activeMeta() || {};
  const project = projectName(meta.projectId);
  clear(el.crumb);
  if (project) {
    el.crumb.appendChild(node('strong', null, project));
    el.crumb.appendChild(node('span', null, ' · '));
  }
  el.crumb.appendChild(node('span', null, titleOf(meta) || 'Conversation'));
  if (meta.archived) el.crumb.appendChild(node('span', null, ' · archived'));
}

export function renderActions() {
  const meta = activeMeta();
  const has = !!state.activeId;
  const busy = !!state.turn;
  if (headerRelayItem) headerRelayItem.disabled = !has || (meta && meta.relation === 'subagent');
  el.pin.disabled = !has || busy;
  el.rename.disabled = !has || busy;
  el.archive.disabled = !has || busy;
  if (el.branch) el.branch.disabled = !has || busy || !lastMessageId();
  el.clear.disabled = !has || busy;
  if (headerMoveItem) {
    const moveOff = !has || moveBlocked(state.activeId);
    headerMoveItem.disabled = moveOff;
    headerMoveItem.title = moveOff ? moveBlockedNote() : 'Move to another project';
    if (moveOff) closeHeaderMovePicker();
  }
  if (el.menuButton) {
    el.menuButton.disabled = !has;
    if (!has) closeHeaderMenu();
  }
  el.pin.setAttribute('aria-pressed', meta && meta.pinned ? 'true' : 'false');
  el.pin.lastChild.textContent = meta && meta.pinned ? 'Unpin' : 'Pin';
  el.archive.lastChild.textContent = meta && meta.archived ? 'Restore' : 'Archive';
  const archiveIcon = el.archive.querySelector('use');
  if (archiveIcon) archiveIcon.setAttribute('href', meta && meta.archived ? '#wf-i-restore' : '#wf-i-archive');
  el.cancel.hidden = !busy;
  renderNativeContinuation();
}
