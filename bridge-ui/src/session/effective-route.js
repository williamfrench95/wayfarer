// The provider and model that answered last, as the server reported them.

import { isObject, text } from '../core/format.js';
import { messages } from '../core/session-view.js';
import { state } from '../core/state.js';

function effectiveRoute(message) {
  if (!isObject(message)) return null;
  if (!message.provider && !message.model) return null;
  return { text: [text(message.provider), text(message.model)].filter(Boolean).join(' · ') };
}

export function trackEffective() {
  const list = messages();
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const found = effectiveRoute(list[index]);
    if (found) { state.lastEffective = found; return; }
  }
}
