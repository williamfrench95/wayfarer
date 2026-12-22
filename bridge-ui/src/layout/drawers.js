// Opens and closes the rail, the Context and Memory drawers and the shortcut sheet.

import { KEY_SIDE_OPEN } from '../core/constants.js';
import { el } from '../core/elements.js';
import { renderMemory } from '../core/repaint.js';
import { state } from '../core/state.js';
import { store } from '../core/storage.js';
import { loadMemory } from '../memory/actions.js';
import { refreshSelectedChild } from '../session/load.js';
import { memoryPaneOpen } from './panes.js';

export function setMemory(open) {
  const next = !!open;
  if (!el.memory || !el.memoryToggle) return;
  state.memoryOpen = next;
  if (next && el.body && el.body.getAttribute('data-context') === 'open') {
    /* One right drawer at a time: memory takes the Context slot, so the
       reading column never loses width to two panels at once. */
    setContext(false);
  }
  if (el.body) el.body.setAttribute('data-memory', next ? 'open' : 'closed');
  el.memoryToggle.setAttribute('aria-pressed', next ? 'true' : 'false');
  el.memoryToggle.setAttribute('aria-expanded', next ? 'true' : 'false');
  el.memory.hidden = !next;
  if (next) {
    renderMemory();
    if (typeof el.memory.focus === 'function') el.memory.focus();
    loadMemory({ clearNotice: true });
    return;
  }
  /* Escape and Close both land here; focus returns to the control that opened
     the drawer, and only when it was actually inside it. */
  const active = document.activeElement;
  if (active && typeof el.memory.contains === 'function' && el.memory.contains(active)) el.memoryToggle.focus();
}

/* The rail preference is layout only: it remembers whether this browser keeps
   the rail expanded, never a transcript, title or message. The narrow drawer
   and the desktop column are one choice, folded by html[data-wf-rail]; only a
   settled choice writes it, so a transient close leaves the layout alone. */
export function setSidebar(open, explicit) {
  state.sideOpen = !!open;
  if (explicit) {
    store(KEY_SIDE_OPEN, state.sideOpen ? '1' : '0');
    if (state.sideOpen) document.documentElement.removeAttribute('data-wf-rail');
    else document.documentElement.setAttribute('data-wf-rail', 'collapsed');
  }
  el.body.setAttribute('data-side', open ? 'open' : 'closed');
  el.sideToggle.setAttribute('aria-pressed', open ? 'true' : 'false');
  el.sideToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  el.scrim.setAttribute('aria-hidden', open ? 'false' : 'true');
}

export function setContext(open) {
  /* Context and Memory share one right-hand slot, so opening Context folds a
     Memory drawer that was open; the conversation column never loses width to
     two panels at once. */
  if (open && memoryPaneOpen()) setMemory(false);
  el.body.setAttribute('data-context', open ? 'open' : 'closed');
  el.contextToggle.setAttribute('aria-pressed', open ? 'true' : 'false');
  el.context.hidden = !open;
  if (open) refreshSelectedChild();
}

/* The shortcut sheet is the native dialog the stylesheet already dresses, so
   the browser owns the scrim, the focus trap and the Escape key. */
export function setHelp(open) {
  const dialog = el.helpDialog;
  if (!dialog) return;
  const next = !!open;
  state.helpOpen = next;
  if (el.help) el.help.setAttribute('aria-expanded', next ? 'true' : 'false');
  if (next && !dialog.open) {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    if (el.helpClose) el.helpClose.focus();
  } else if (!next && dialog.open) {
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }
}

/* Shortcuts must never hijack typing, so printable keys ask the event target
   what it is before acting on it. */
export function isEditableTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = String(target.tagName).toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return target.isContentEditable === true;
}
