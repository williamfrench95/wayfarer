// Writes to a conversation: create, rename, pin, archive, clear, cancel and branch.

import { autosize, persistDraftNow } from '../composer/input.js';
import { api } from '../core/api.js';
import { KEY_SESSION } from '../core/constants.js';
import { getDraft } from '../core/drafts.js';
import { el } from '../core/elements.js';
import { ApiError, errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { text, titleOf } from '../core/format.js';
import { render } from '../core/repaint.js';
import { activeMeta, findSession } from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale, markUnavailable, noteError, setStatus } from '../core/status.js';
import { store } from '../core/storage.js';
import { setView } from '../native/view.js';
import { lastMessageId } from '../thread/position.js';
import { applySession, loadSessions, openSession } from './load.js';

export async function createSession(fields) {
  const body = {};
  if (fields && fields.title) body.title = fields.title;
  if (fields && fields.projectId) body.projectId = fields.projectId;
  const out = await api('/sessions', { method: 'POST', body: body });
  return out.session || null;
}

export async function updateSession(id, fields) {
  if (!id) return null;
  const body = {};
  for (const key of Object.keys(fields)) if (fields[key] !== undefined) body[key] = fields[key];
  try {
    const out = await api('/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: body });
    return out.session || null;
  } catch (error) {
    /* Some builds accept only GET/POST on the session resource. Only a
       routing refusal falls back; a real error is reported unchanged. */
    if (error.status === 404 || error.status === 405 || error.code === 'method_not_allowed' || error.code === 'chat_not_found') {
      const retry = await api('/sessions/' + encodeURIComponent(id), { method: 'POST', body: body });
      return retry.session || null;
    }
    throw error;
  }
}

async function newChat() {
  if (state.creatingChat) return;
  state.creatingChat = true;
  el.newChat.disabled = true;
  const sourceSeq = state.openSeq;
  try {
    const session = await createSession({ title: '', projectId: state.activeProject || null });
    if (!session || !session.id) throw ApiError('The bridge created no session id.', 0, 'create_failed');
    // A conversation is independent of the running turn. Use the normal switch path so
    // a late poll from the previous chat cannot replace this new one or lose its draft.
    if (sourceSeq === state.openSeq) {
      persistDraftNow();
      await openSession(text(session.id));
      if (state.activeId === text(session.id)) focusComposerWhenReady();
    }
    loadSessions();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    noteError('Could not create a conversation · ' + errorText(error));
  } finally {
    state.creatingChat = false;
    el.newChat.disabled = false;
  }
}

/* A new conversation is focused once its own view is actually on screen.
   The delay keeps the focus off a native transcript that the same click is
   switching away from; it never sends, imports, or writes a turn. */
function focusComposerWhenReady() {
  clearTimeout(state.focusTimer);
  state.focusTimer = setTimeout(function () {
    state.focusTimer = null;
    if (state.view !== 'wayfarer') return;
    if (!el.input || el.input.disabled || typeof el.input.focus !== 'function') return;
    el.input.focus();
  }, 0);
}

export async function renameActive() {
  const meta = activeMeta();
  if (!state.activeId || !meta) return;
  let next = window.prompt('Rename this conversation', titleOf(meta));
  if (next === null) return;
  next = next.trim();
  if (!next || next === titleOf(meta)) return;
  await runSessionUpdate(state.activeId, { title: next });
}

/* The rail menu renames the conversation its own row names, through the same
   prompt and the same update path the header uses. */
export async function renameSession(id) {
  const session = findSession(id);
  if (!session) return;
  let next = window.prompt('Rename this conversation', titleOf(session));
  if (next === null) return;
  next = next.trim();
  if (!next || next === titleOf(session)) return;
  await runSessionUpdate(id, { title: next }, 'Renamed');
}

export async function runSessionUpdate(id, fields, success) {
  try {
    const session = await updateSession(id, fields);
    if (id === state.activeId) applySession(session || state.session);
    else {
      const known = findSession(id);
      if (known) for (const key of Object.keys(fields)) known[key] = fields[key];
      render();
    }
    if (success) setStatus('', success);
    loadSessions();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { markUnavailable('This bridge build does not expose the conversation API yet.'); return; }
    noteError('Update refused · ' + errorText(error));
  }
}

export async function clearActive() {
  const meta = activeMeta();
  if (!state.activeId) return;
  if (!window.confirm('Clear "' + titleOf(meta) + '"? Every message in this conversation is deleted on the server; other conversations are untouched.')) return;
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '/clear', { method: 'POST', body: {} });
    state.turn = null;
    state.pending = [];
    state.partial = '';
    applySession(out.session || null);
    setStatus('', 'Conversation cleared · only this conversation was reset');
    loadSessions();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    noteError('Clear refused · ' + errorText(error));
  }
}

export async function cancelTurn() {
  if (!state.activeId || !state.turn) return;
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '/cancel', { method: 'POST', body: {} });
    applySession(out.session || null);
    setStatus('', 'Cancellation requested · the server reports the final turn state');
    loadSessions();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    noteError('Cancel refused · ' + errorText(error));
  }
}

export async function branchFrom(messageId) {
  if (!state.activeId) return;
  if (state.turn) { noteError('Stop the running turn before branching.'); return; }
  /* A branch always names a message: the clicked one, or the newest in the loaded
     session for the header action. An empty body is a 404 on this backend. */
  const target = text(messageId).trim() || lastMessageId();
  if (!target) {
    noteError('Branching needs a message to branch from · this conversation has none yet.');
    return;
  }
  try {
    const out = await api('/sessions/' + encodeURIComponent(state.activeId) + '/branch', { method: 'POST', body: { messageId: target } });
    const session = out.session || null;
    if (session && session.id) {
      state.session = session;
      state.activeId = text(session.id);
      state.viewGen += 1;
      state.turn = null;
      state.pending = [];
      state.partial = '';
      store(KEY_SESSION, state.activeId);
      el.input.value = getDraft(state.activeId);
      autosize();
      render();
    }
    setStatus('', 'Branched · the source conversation keeps its full history');
    loadSessions();
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    noteError('Branch refused · ' + errorText(error));
  }
}

/* Starting a conversation keeps the draft of the one being left: the
   composer is flushed into this browser's draft store before the switch, so
   the text is restored whenever that conversation is reopened. */
export function startNewChat() {
  persistDraftNow();
  if (state.view === 'native') setView('wayfarer');
  newChat();
}
