// Which right-hand drawer is open.

import { el } from '../core/elements.js';

export function memoryPaneOpen() {
  return !!(el.memory && el.memory.hidden === false && el.body && el.body.getAttribute('data-memory') === 'open');
}

export function contextPaneOpen() {
  return !!el.context && !el.context.hidden && !!el.body
    && el.body.getAttribute('data-context') === 'open';
}
