// Reading position: the thread never moves while the reader is reading it.

import { el } from '../core/elements.js';
import { text } from '../core/format.js';
import { messages } from '../core/session-view.js';
import { state } from '../core/state.js';

/* The backend branches from an exact message id and answers 404 for a missing or
   unknown one, so the header action reuses the newest message the session holds. */
export function lastMessageId() {
  const list = messages();
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const id = text(list[index].id).trim();
    if (id) return id;
  }
  return '';
}

/* The reading column is the Wayfarer thread while that view is active and the
   read-only native transcript while a native session is open, so the jump
   control and the anchor test follow whichever one the reader is looking at. */
function threadScroll() {
  if (state.view === 'native') return el.nativeThread;
  return el.thread;
}

export function nearBottom(target) {
  if (!target) return true;
  return target.scrollHeight - target.scrollTop - target.clientHeight < 80;
}

export function updateJumpButton(target) {
  if (!el.jump) return;
  const away = !!target && target.scrollHeight - target.clientHeight > 4 && !nearBottom(target);
  el.jump.hidden = !away;
}

export function jumpToLatest() {
  const target = threadScroll();
  if (target) target.scrollTop = target.scrollHeight;
  updateJumpButton(target);
}

/* A programmatic restore must not animate: the stylesheet asks for a smooth
   scroll, and a reader who was mid-list must not watch the thread slide
   during a poll. */
export function placeScrollTop(target, top) {
  const previous = target.style.scrollBehavior;
  target.style.scrollBehavior = 'auto';
  target.scrollTop = top;
  target.style.scrollBehavior = previous;
}
