// The conversation rail.

import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { titleOf } from '../core/format.js';
import { state } from '../core/state.js';
import { setSidebar } from '../layout/drawers.js';
import { openSession } from '../session/load.js';
import {
  closeRowMenus, focusRowMenuItem, rowMenuTrigger, rowNeedsAttention, rowTooltip, sessionMenu
} from './row-menu.js';
import { sessionMatches, sessionTree, visibleSessions } from './tree.js';

function sessionRow(session) {
  const row = node('div', 'wf-item-row' + (session.relation === 'subagent' ? ' wf-worker-row' : ''));
  row.setAttribute('data-session-row', session.id);
  if (session.archived) row.setAttribute('data-archived', 'true');
  const item = node('button', 'wf-item');
  item.type = 'button';
  item.setAttribute('aria-current', session.id === state.activeId ? 'true' : 'false');
  item.setAttribute('aria-label', titleOf(session));
  const title = node('span', null, titleOf(session));
  const tooltip = rowTooltip(session);
  if (tooltip) title.setAttribute('title', tooltip);
  item.appendChild(title);
  if (rowNeedsAttention(session)) {
    const dot = node('span', 'wf-dot wf-row-attention');
    dot.setAttribute('title', 'Needs you');
    dot.setAttribute('aria-label', 'Needs you');
    item.appendChild(dot);
  }
  item.onclick = function () {
    closeRowMenus();
    setSidebar(false);
    openSession(session.id);
  };
  row.appendChild(item);
  row.appendChild(rowMenuTrigger(session));
  if (state.rowMenuId === session.id) row.appendChild(sessionMenu(session));
  return row;
}

function sessionBranch(session, tree) {
  const group = node('div', 'wf-session-branch');
  const row = sessionRow(session);
  group.appendChild(row);
  const children = tree.children.get(session.id) || [];
  if (!children.length) return group;
  const expansionKey = state.query.trim() ? 'search:' + state.query.trim() + ':' + session.id : session.id;
  const open = Object.hasOwn(state.expandedSessions, expansionKey) ? state.expandedSessions[expansionKey] : !!state.query.trim();
  const toggle = button('wf-subagents-toggle', open ? '⌄' : '›');
  toggle.setAttribute('data-subagents-for', session.id);
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggle.setAttribute('aria-label', (open ? 'Hide' : 'Show') + ' subagent chats for ' + titleOf(session));
  toggle.setAttribute('title', children.length + ' subagent chat' + (children.length === 1 ? '' : 's'));
  row.insertBefore(toggle, row.firstChild);
  toggle.onclick = function () {
    state.expandedSessions[expansionKey] = !open;
    renderSessions();
  };
  if (open) {
    const list = node('div', 'wf-subagent-list');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Subagent chats for ' + titleOf(session));
    for (const child of children) if (!state.query.trim() || sessionMatches(session) || tree.matches(child)) {
      list.appendChild(sessionBranch(child, tree));
    }
    group.appendChild(list);
  }
  return group;
}

export function renderSessions() {
  const activeElement = document.activeElement;
  const menuHadFocus = !!(activeElement && activeElement.closest && activeElement.closest('.wf-row-menu'));
  const disclosureFocus = activeElement && activeElement.getAttribute && activeElement.getAttribute('data-subagents-for');
  const tree = sessionTree();
  const live = visibleSessions(tree, false);
  const pinned = live.filter(function (session) { return session.pinned; });
  const recent = live.filter(function (session) { return !session.pinned; });
  clear(el.pinned); clear(el.sessions); clear(el.archived);
  el.pinnedGroup.hidden = !pinned.length;
  for (const session of pinned) el.pinned.appendChild(sessionBranch(session, tree));
  if (!recent.length && !pinned.length) {
    el.sessions.appendChild(node('p', 'wf-empty', state.query ? 'No conversation matches this search.' : 'No conversations in this project yet.'));
  } else {
    for (const item of recent) el.sessions.appendChild(sessionBranch(item, tree));
  }
  const archived = visibleSessions(tree, true);
  const detached = tree.detached.filter(function (session) {
    return (!state.activeProject || session.projectId === state.activeProject) && sessionMatches(session);
  });
  // Missing parents and malformed cycles stay reachable without polluting the main chat list.
  for (const archivedGroup of [false, true]) {
    const unlinked = detached.filter(function (session) { return !!session.archived === archivedGroup; });
    if (!unlinked.length) continue;
    const orphanKey = archivedGroup ? 'orphan-archived' : 'orphan-live';
    const disclosure = node('details', 'wf-detached-subagents');
    disclosure.open = !!state.expandedSessions[orphanKey] || !!state.query.trim();
    disclosure.appendChild(node('summary', null, 'Other subagent chats · ' + unlinked.length));
    disclosure.addEventListener('toggle', (function (key, element) {
      return function () { state.expandedSessions[key] = element.open; };
    })(orphanKey, disclosure));
    for (const child of unlinked) disclosure.appendChild(sessionRow(child));
    (archivedGroup ? el.archived : el.sessions).appendChild(disclosure);
  }
  el.archivedGroup.hidden = !archived.length && !el.archived.firstChild;
  if (el.archivedGroup.hidden && el.archivedGroup.open) el.archivedGroup.open = false;
  for (const old of archived) el.archived.appendChild(sessionBranch(old, tree));
  if (state.rowMenuId && !document.querySelector('.wf-row-menu')) state.rowMenuId = null;
  else if (state.rowMenuId && menuHadFocus) focusRowMenuItem(state.rowMenuFocus);
  if (disclosureFocus) {
    for (const trigger of document.querySelectorAll('[data-subagents-for]')) {
      if (trigger.getAttribute('data-subagents-for') === disclosureFocus) { trigger.focus(); break; }
    }
  }
}
