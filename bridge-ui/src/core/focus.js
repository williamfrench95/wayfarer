// Keeps keyboard focus in place across a re-render.

import { isNumber } from './format.js';

/* One backend question card sits between the transcript and the composer so
   the reader answers where they read the question. The dock rebuilds on every
   render, so the held answer draft and the caret are captured and restored
   by element path: a poll must never steal focus or drop a part-typed answer,
   and nothing here answers a question on its own. */
function elementFocusPath(root, active) {
  const path = [];
  let walk = active;
  while (walk && walk !== root) {
    const parent = walk.parentNode;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, walk));
    walk = parent;
  }
  return walk === root ? path : null;
}

/* The caret is part of what the reader owns: a poll that rebuilds the dock
   restores the exact selection and direction it captured, so editing the
   middle of an answer never jumps the cursor to the end. A field with no
   selection (a plain focus, a non-text control) still lands at the value's
   end, which is what it did before. */
export function elementFocusState(root, active) {
  const path = elementFocusPath(root, active);
  if (!path) return null;
  let selection = null;
  if (active && typeof active.selectionStart === 'number') {
    selection = {
      start: active.selectionStart,
      end: isNumber(active.selectionEnd) ? active.selectionEnd : active.selectionStart,
      direction: typeof active.selectionDirection === 'string' ? active.selectionDirection : 'none'
    };
  }
  return { path: path, selection: selection };
}

export function focusByPath(root, focus) {
  const path = focus && Array.isArray(focus.path) ? focus.path : focus;
  const selection = focus && focus.selection ? focus.selection : null;
  let walk = root;
  for (let index = 0; Array.isArray(path) && index < path.length; index += 1) {
    walk = walk.childNodes[path[index]];
    if (!walk) return;
  }
  if (walk && typeof walk.focus === 'function') {
    walk.focus();
    const length = walk.value === undefined ? null : walk.value.length;
    if (length !== null && typeof walk.setSelectionRange === 'function') {
      let start = selection ? selection.start : length;
      let end = selection ? selection.end : length;
      start = Math.max(0, Math.min(isNumber(start) ? start : length, length));
      end = Math.max(start, Math.min(isNumber(end) ? end : start, length));
      const direction = selection ? selection.direction : '';
      try {
        if (direction && direction !== 'none') walk.setSelectionRange(start, end, direction);
        else walk.setSelectionRange(start, end);
      } catch (error) { /* passwordless inputs only */ }
    }
  }
}
