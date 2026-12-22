// The header action menu and its move and relay entries.

import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { state } from '../core/state.js';
import { popupKeydown } from '../layout/popup.js';
import { projectChooser } from '../sidebar/move.js';
import { openRelayDialog } from './relay.js';

/* The header actions are one popup behind More. Its items keep their own
   handlers and ids; this only opens, closes and focuses them, and a menu
   with no conversation to act on is never left open. */
export function headerMenuOpen() {
  return !!(el.actionHost && el.actionHost.hidden === false);
}

export function closeHeaderMenu(restoreFocus) {
  if (!el.actionHost) return;
  const wasOpen = el.actionHost.hidden === false;
  closeHeaderMovePicker();
  el.actionHost.hidden = true;
  if (el.menuButton) el.menuButton.setAttribute('aria-expanded', 'false');
  if (wasOpen && restoreFocus && el.menuButton) el.menuButton.focus();
}

function openHeaderMenu() {
  if (!el.actionHost || !el.menuButton || el.menuButton.disabled) return;
  el.actionHost.hidden = false;
  el.menuButton.setAttribute('aria-expanded', 'true');
  const items = el.actionHost.querySelectorAll('.wf-menu-item');
  for (const item of items) if (!item.disabled) { item.focus(); return; }
}

export function toggleHeaderMenu() {
  if (headerMenuOpen()) closeHeaderMenu(true);
  else openHeaderMenu();
}

/* The current conversation's More menu carries the same chooser as a row's
   ellipsis. The item is built here, not in the page markup, so the compact
   option stays inside the one popup both surfaces already share. */
export let headerMoveItem = null;
let headerMovePicker = null;

export function closeHeaderMovePicker() {
  if (headerMovePicker) headerMovePicker.hidden = true;
  if (headerMoveItem) headerMoveItem.setAttribute('aria-expanded', 'false');
}

function openHeaderMovePicker() {
  if (!headerMoveItem || !headerMovePicker) return;
  clear(headerMovePicker);
  headerMovePicker.appendChild(projectChooser(state.activeId, closeHeaderMenu));
  headerMovePicker.hidden = false;
  headerMoveItem.setAttribute('aria-expanded', 'true');
  const option = headerMovePicker.querySelector('.wf-move-option');
  if (option && typeof option.focus === 'function') option.focus();
}

export function buildHeaderMove() {
  if (!el.actionHost || headerMoveItem) return;
  headerMoveItem = button('wf-btn ghost wf-menu-item', 'Move to project');
  headerMoveItem.id = 'wf-move';
  headerMoveItem.setAttribute('role', 'menuitem');
  headerMoveItem.setAttribute('aria-haspopup', 'true');
  headerMoveItem.setAttribute('aria-expanded', 'false');
  headerMoveItem.setAttribute('data-wf-action', 'move');
  headerMoveItem.onclick = function (event) {
    event.preventDefault();
    event.stopPropagation();
    if (headerMovePicker && headerMovePicker.hidden === false) closeHeaderMovePicker();
    else openHeaderMovePicker();
  };
  el.actionHost.appendChild(headerMoveItem);
  /* The wrapper carries only the open/closed state; the chooser inside it owns
     the .wf-project-picker box, so the two popups render one identical block. */
  headerMovePicker = node('div', 'wf-header-move-picker');
  headerMovePicker.hidden = true;
  el.actionHost.appendChild(headerMovePicker);
  el.actionHost.addEventListener('keydown', function (event) {
    popupKeydown(event, el.actionHost, function () { closeHeaderMenu(true); }, function () {
      closeHeaderMovePicker();
      if (headerMoveItem) headerMoveItem.focus();
    });
  });
}

export let headerRelayItem = null;

export function buildHeaderRelay() {
  if (!el.actionHost || headerRelayItem) return;
  headerRelayItem = button('wf-btn ghost wf-menu-item', 'Messages between chats');
  headerRelayItem.id = 'wf-relay';
  headerRelayItem.setAttribute('role', 'menuitem');
  headerRelayItem.setAttribute('aria-haspopup', 'dialog');
  headerRelayItem.onclick = function () { closeHeaderMenu(); openRelayDialog(); };
  el.actionHost.appendChild(headerRelayItem);
}
