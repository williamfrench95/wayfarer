// Sends the answer to one request.

import { api } from '../core/api.js';
import { errorText, isAuthError } from '../core/errors.js';
import { renderThread } from '../core/repaint.js';
import { state } from '../core/state.js';
import { markAuthStale, noteError } from '../core/status.js';
import { applyPayload, refreshSession } from '../session/load.js';
import { dropAnswerDraft } from './model.js';

export async function submitInteraction(id, body) {
  if (!id || !state.session) return;
  state.submitting[id] = 'submitting';
  delete state.interactionErrors[id];
  renderThread();
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.session.id) + '/interactions/' + encodeURIComponent(id), { method: 'POST', body: body });
    delete state.submitting[id];
    /* The answer response is {interaction,storeError}: the request is resolved and
       no longer pending, so its held draft is dropped before the re-read. */
    dropAnswerDraft(id);
    if (out.session) applyPayload(out, { keepScroll: true });
    await refreshSession();
  } catch (error) {
    delete state.submitting[id];
    if (isAuthError(error)) { markAuthStale(); return; }
    state.interactionErrors[id] = 'Not submitted: ' + errorText(error) + ' Nothing was answered.';
    renderThread();
    noteError('Answer not submitted');
  }
}
