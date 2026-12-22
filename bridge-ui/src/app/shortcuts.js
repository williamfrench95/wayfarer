// Page-wide keyboard shortcuts, and closing a popup by pressing outside it.

import { el } from '../core/elements.js';
import { state } from '../core/state.js';
import { closeHeaderMenu, headerMenuOpen } from '../header/menu.js';
import { isEditableTarget, setContext, setHelp, setMemory, setSidebar } from '../layout/drawers.js';
import { memoryPaneOpen } from '../layout/panes.js';
import { setView } from '../native/view.js';
import { startNewChat } from '../session/actions.js';
import { closeRowMenus } from '../sidebar/row-menu.js';

function closestIn(target, selector) {
  return !!(target && target.closest && target.closest(selector));
}

/* A press outside an open popup dismisses it: the rail row menu first, then
   the header action menu. A press inside either keeps it open. */
function dismissPopups(event) {
  const target = event.target;
  if (state.rowMenuId && !closestIn(target, '.wf-row-menu') && !closestIn(target, '.wf-row-more')) {
    closeRowMenus();
  }
  if (headerMenuOpen() && !closestIn(target, '#wf-action-host') && !closestIn(target, '#wf-menu-button')) {
    closeHeaderMenu();
  }
}

/* A popup is the innermost surface; Escape closes it and hands focus back to
   the control that opened it. Then the help card, and out through the rail, the
   context panel and a transcript. */
function closeInnermost() {
  if (state.rowMenuId) closeRowMenus(true);
  else if (headerMenuOpen()) closeHeaderMenu(true);
  else if (state.helpOpen) setHelp(false);
  else if (el.body.getAttribute('data-side') === 'open') setSidebar(false);
  else if (el.body.getAttribute('data-context') === 'open') setContext(false);
  else if (memoryPaneOpen()) setMemory(false);
  else if (state.view === 'native' && state.nativeDetailId) setView('wayfarer');
}

function handleShortcut(event) {
  const modified = event.ctrlKey || event.metaKey;
  /* Ctrl/Cmd+K puts the caret in the conversation search without leaving the
     keyboard. It works from a text field too, which is the point of it. */
  if (modified && !event.altKey && !event.shiftKey && (event.key === 'k' || event.key === 'K')) {
    event.preventDefault();
    el.query.focus();
    el.query.select();
    return;
  }
  /* Ctrl/Cmd+Shift+O is the new-conversation shortcut; the draft typed so far
     stays with the conversation it belongs to. */
  if (modified && event.shiftKey && !event.altKey && (event.key === 'o' || event.key === 'O')) {
    event.preventDefault();
    setSidebar(false);
    startNewChat();
    return;
  }
  if (event.key === 'Escape') { closeInnermost(); return; }
  /* '?' opens the shortcut list, but only outside editable fields, where the
     character is a question mark the reader meant to type. */
  if (event.key === '?' && !modified && !event.altKey && !isEditableTarget(event.target)) {
    event.preventDefault();
    setHelp(true);
  }
}

export function wireShortcuts() {
  document.addEventListener('mousedown', dismissPopups);
  document.addEventListener('keydown', handleShortcut);
}
