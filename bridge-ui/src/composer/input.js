// The text box: its height and its saved draft.

import { persistDraftsSoon, rememberDraft, setDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { state } from '../core/state.js';

export function autosize() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(180, Math.max(40, el.input.scrollHeight)) + 'px';
}

export function persistDraftNow() {
  clearTimeout(state.draftTimer);
  setDraft(state.activeId, el.input.value);
}

export function queueDraftSave() {
  /* Bind the text to the session it was typed in NOW: the active id and the
     textarea can both change before the debounce fires. Only the storage
     serialization is debounced, so a fast switch can neither drop this draft
     nor write it into the conversation the reader moved to. */
  rememberDraft(state.activeId, el.input.value);
  persistDraftsSoon();
}

export function firstLine(value) {
  const line = String(value || '').split('\n')[0].trim();
  return line.length > 80 ? line.slice(0, 77) + '…' : line;
}
