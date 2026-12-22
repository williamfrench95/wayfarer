// Switches between Wayfarer conversations and native history.

import { autosize } from '../composer/input.js';
import { KEY_NATIVE_PROVIDER, KEY_NATIVE_REF, KEY_VIEW } from '../core/constants.js';
import { getDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { text } from '../core/format.js';
import { render, renderComposer, renderNativeLibrary } from '../core/repaint.js';
import { state } from '../core/state.js';
import { recall, store } from '../core/storage.js';
import { refreshSession } from '../session/load.js';
import { nativeProviderValue } from './library-model.js';
import { loadNativeSessions } from './library.js';
import { forgetPaintedReader, renderNativeReader } from './reader.js';

function restoreComposer() {
  el.input.value = getDraft(state.activeId);
  autosize();
  renderComposer();
}

export function applyStoredView() {
  state.view = recall(KEY_VIEW) === 'native' ? 'native' : 'wayfarer';
  state.nativeProvider = nativeProviderValue(recall(KEY_NATIVE_PROVIDER) || 'codex');
  const ref = text(recall(KEY_NATIVE_REF)).trim();
  const at = ref.indexOf(':');
  if (at <= 0) return;
  const provider = nativeProviderValue(ref.slice(0, at));
  const id = ref.slice(at + 1).trim();
  if (!id) return;
  state.nativeProvider = provider;
  state.nativeDetailProvider = provider;
  state.nativeDetailId = id;
}

export function setView(view) {
  const next = view === 'native' ? 'native' : 'wayfarer';
  if (next === state.view) { renderNativeLibrary(); renderNativeReader(); return; }
  state.view = next;
  state.viewGen += 1;
  store(KEY_VIEW, next);
  forgetPaintedReader();
  if (next === 'native') {
    if (!state.nativeLoaded && !state.nativeBusy) loadNativeSessions({ reset: true });
  } else {
    /* Back to Wayfarer: the same conversation stays selected and the same
       draft is restored. Nothing is sent, and no native id becomes the
       composer target. */
    restoreComposer();
    if (state.activeId) refreshSession({ keepScroll: true });
  }
  render();
}
