// The action menu of one conversation row.

import { button, node } from '../core/dom.js';
import { clock, isNumber, text, titleOf } from '../core/format.js';
import { renderSessions } from '../core/repaint.js';
import { state } from '../core/state.js';
import { popupKeydown } from '../layout/popup.js';
import { renameSession, runSessionUpdate } from '../session/actions.js';
import { moveItem, projectChooser } from './move.js';

/* One recent row: the title is the row's own label and takes the slack; the
   mode and time it used to print permanently are now the title's tooltip, a
   pending question is a small named dot, and Pin / Rename / Archive live
   behind the ellipsis so no action holds permanent row space. */
export function rowNeedsAttention(session) {
  return !!session && (session.pending === true || (isNumber(session.pending) && session.pending > 0));
}

export function rowTooltip(session) {
  return [text(session.mode).trim(), isNumber(session.updatedAt) ? clock(session.updatedAt) : '']
    .filter(Boolean).join(' · ');
}

export function rowMenuTrigger(session) {
  const more = button('wf-mini wf-row-more', '', 'more');
  more.setAttribute('data-wf-session', text(session.id));
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', state.rowMenuId === session.id ? 'true' : 'false');
  more.setAttribute('aria-label', 'Conversation actions');
  more.onclick = function (event) {
    event.preventDefault();
    event.stopPropagation();
    if (state.rowMenuId === session.id) closeRowMenus(true);
    else openRowMenu(session.id);
  };
  return more;
}

/* Every item is a real button that runs the same handler the header owns: the
   rail never invents its own mutation, and there is no delete here. */
function rowMenuItem(menu, label, pressed, run) {
  const item = button('wf-btn ghost wf-menu-item', label);
  item.setAttribute('role', 'menuitem');
  if (pressed !== null) item.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  item.onclick = function () {
    closeRowMenus();
    run();
  };
  item.addEventListener('focus', function () {
    state.rowMenuFocus = Array.prototype.indexOf.call(menu.querySelectorAll('.wf-menu-item'), item);
  });
  menu.appendChild(item);
  return item;
}

export function sessionMenu(session) {
  const menu = node('div', 'wf-row-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Actions for ' + titleOf(session));
  menu.addEventListener('keydown', function (event) {
    popupKeydown(event, menu, function () { closeRowMenus(true); }, function () {
      state.rowMoveOpen = null;
      renderSessions();
      const toggle = document.querySelector('.wf-row-menu [data-wf-action="move"]');
      if (toggle) toggle.focus();
    });
  });
  menu.appendChild(node('div', 'wf-menu-head', titleOf(session)));
  rowMenuItem(menu, session.pinned ? 'Unpin' : 'Pin', session.pinned === true, function () {
    runSessionUpdate(session.id, { pinned: !session.pinned }, session.pinned ? 'Unpinned' : 'Pinned');
  });
  rowMenuItem(menu, 'Rename', null, function () { renameSession(session.id); });
  rowMenuItem(menu, session.archived ? 'Restore' : 'Archive', null, function () {
    runSessionUpdate(session.id, { archived: !session.archived }, session.archived ? 'Restored' : 'Archived');
  });
  const moving = state.rowMoveOpen === session.id;
  menu.appendChild(moveItem(moving, session.id));
  /* A chosen project is the end of this visit: the popup folds away instead
     of hanging over the rail while the counts repaint underneath it. */
  if (moving) menu.appendChild(projectChooser(session.id, function () {
    state.rowMoveOpen = null;
    closeRowMenus();
  }));
  return menu;
}

function openRowMenu(id) {
  closeRowMenus();
  state.rowMenuId = id;
  state.rowMenuFocus = 0;
  renderSessions();
  focusRowMenuItem(0);
}

export function closeRowMenus(restoreFocus) {
  const openId = state.rowMenuId;
  state.rowMenuId = null;
  state.rowMenuFocus = 0;
  state.rowMoveOpen = null;
  const menus = document.querySelectorAll('.wf-row-menu');
  for (const menu of menus) if (menu.parentNode) menu.parentNode.removeChild(menu);
  const triggers = document.querySelectorAll('.wf-row-more');
  for (const trigger of triggers) trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus && openId) {
    for (const candidate of triggers) {
      if (candidate.getAttribute('data-wf-session') === openId) { candidate.focus(); return; }
    }
  }
}

export function focusRowMenuItem(index) {
  const menu = document.querySelector('.wf-row-menu');
  const items = menu ? menu.querySelectorAll('.wf-menu-item') : [];
  if (!items.length) return;
  const target = items[Math.min(Math.max(0, index || 0), items.length - 1)];
  if (target) target.focus();
}
