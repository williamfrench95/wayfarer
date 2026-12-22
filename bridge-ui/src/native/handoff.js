// Hands a conversation to the provider's own client and takes it back.

import { api } from '../core/api.js';
import { button, clear, node, textNode } from '../core/dom.js';
import { el } from '../core/elements.js';
import { errorText, isAuthError } from '../core/errors.js';
import { clock, isNumber, text } from '../core/format.js';
import { render } from '../core/repaint.js';
import {
  externalControl, hasNativeHandle, nativeControl, nativeEntryId, nativeEntryProvider, nativeEntryReported,
  nativeMeta, nativeSessions
} from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale } from '../core/status.js';
import { copyAction } from '../markdown/blocks.js';
import { applyPayload } from '../session/load.js';
import { deepLink, normaliseNativeSessions, resumeCommand } from './handles.js';

function nativePanelBody() {
  if (el.nativeBody && el.nativePanel && el.nativePanel.parentNode === el.context) return el.nativeBody;
  if (!el.context) return null;
  const panel = node('div', 'wf-panel');
  const head = node('div', 'wf-panel-head');
  head.appendChild(node('span', 'wf-label', 'Native local session'));
  panel.appendChild(head);
  const body = node('div');
  panel.appendChild(body);
  el.context.appendChild(panel);
  el.nativePanel = panel;
  el.nativeBody = body;
  return body;
}

function handoffKey(provider, id) { return provider + ':' + id; }

function handoffErrorText(error) {
  if (error && (error.status === 404 || error.status === 405)) {
    return 'This bridge build does not expose the handoff route yet, so nothing was recorded.';
  }
  if (error && error.status === 409) return 'The bridge refused the handoff · ' + errorText(error);
  return 'Handoff failed · ' + errorText(error);
}

function nativeActionBusy() {
  return !state.session || state.session.id !== state.activeId || !!state.turn || state.sending
    || state.handoffBusy || state.reclaimBusy;
}

async function requestHandoff(provider, id) {
  if (!state.activeId || nativeActionBusy() || !hasNativeHandle(provider, id)) return;
  const sessionId = state.activeId, seq = state.openSeq;
  const current = function () { return state.activeId === sessionId && state.openSeq === seq; };
  const key = handoffKey(provider, id);
  state.handoffBusy = true;
  state.handoffError[key] = '';
  render();
  try {
    const out = await api('/sessions/' + encodeURIComponent(sessionId) + '/handoff',
      { method: 'POST', body: { provider: provider } });
    if (!current()) return;
    const accepted = out && out.session;
    const matched = accepted && normaliseNativeSessions(accepted.nativeSessions).some(function (entry) {
      return nativeEntryProvider(entry) === provider && nativeEntryId(entry) === id;
    });
    if (!accepted || accepted.id !== sessionId || accepted.nativeControl !== 'external'
        || accepted.activeTurn || accepted.turn || out.storeError || !matched) {
      throw new Error('The bridge did not confirm a saved handoff for this native session. Refresh before continuing.');
    }
    state.handoff[key] = true;
    applyPayload(out, { keepScroll: true });
  } catch (error) {
    if (!current()) return;
    if (isAuthError(error)) { markAuthStale(); return; }
    state.handoffError[key] = handoffErrorText(error);
  } finally {
    state.handoffBusy = false;
    render();
  }
}

async function requestReclaim() {
  if (!state.activeId || nativeActionBusy()) return;
  const sessionId = state.activeId, seq = state.openSeq;
  const current = function () { return state.activeId === sessionId && state.openSeq === seq; };
  state.reclaimBusy = true;
  state.reclaimError = '';
  render();
  try {
    const out = await api('/sessions/' + encodeURIComponent(sessionId) + '/reclaim', { method: 'POST' });
    if (!current()) return;
    if (!out || !out.session || out.session.id !== sessionId || out.session.nativeControl !== 'dashboard' || out.storeError) {
      throw new Error('The bridge did not confirm a saved dashboard checkpoint. Refresh before continuing.');
    }
    state.handoff = {};
    applyPayload(out, { keepScroll: true });
  } catch (error) {
    if (!current()) return;
    if (isAuthError(error)) { markAuthStale(); return; }
    state.reclaimError = error && (error.status === 404 || error.status === 405)
      ? 'This bridge build does not expose the reclaim route yet, so the checkpoint was not started.'
      : 'Reclaim failed · ' + errorText(error);
  } finally {
    state.reclaimBusy = false;
    render();
  }
}

/* Ordinary conversation actions use the same verified handles as Context.
   A saved external handoff survives reload; no render launches an app. */
export function renderNativeContinuation() {
  if (!el.actionHost) return;
  let box = document.getElementById('wf-native-continuation');
  if (!box) {
    box = node('div');
    box.id = 'wf-native-continuation';
    box.onclick = function (event) { event.stopPropagation(); };
    el.actionHost.appendChild(box);
  }
  clear(box);
  box.hidden = !state.activeId;
  if (!state.activeId) return;
  box.appendChild(node('div', 'wf-menu-head', 'Continue in a native app'));
  box.appendChild(node('p', 'wf-card-note', 'Prior cockpit instructions remain. Native tools and permissions may differ; external messages are not synced back.'));
  let offered = false;
  nativeSessions().forEach(function (entry) {
    const provider = nativeEntryProvider(entry), id = nativeEntryId(entry);
    if (!id || !resumeCommand(provider, id)) return;
    offered = true;
    box.appendChild(handoffRow(provider, id, true));
  });
  if (!offered) box.appendChild(node('p', 'wf-card-note',
    'Unavailable: no verified Codex or Claude session is linked to this conversation.'));
  if (nativeActionBusy()) box.appendChild(node('p', 'wf-card-note', 'Finish the active operation before continuing in a native app.'));
  if (externalControl()) {
    const reclaim = button('wf-btn ghost wf-menu-item', 'Start new dashboard checkpoint');
    reclaim.setAttribute('role', 'menuitem');
    reclaim.disabled = nativeActionBusy();
    reclaim.onclick = requestReclaim;
    box.appendChild(reclaim);
    box.appendChild(node('p', 'wf-card-note', 'External messages are not synced here. A new checkpoint uses this dashboard history and clears its native links.'));
    if (state.reclaimError) box.appendChild(node('p', 'wf-card-error', state.reclaimError));
  }
}

function handoffRow(provider, id, compact) {
  const box = node('div', compact ? '' : 'wf-step');
  const sessionId = state.activeId, seq = state.openSeq;
  const usable = function () {
    return state.activeId === sessionId && state.openSeq === seq && !nativeActionBusy()
      && hasNativeHandle(provider, id);
  };
  if (!compact) box.appendChild(node('div', 'wf-msg-head', provider === 'codex' ? 'Codex' : 'Claude'));
  const handle = nativeSessions().find(function (entry) {
    return nativeEntryProvider(entry) === provider && nativeEntryId(entry) === id;
  });
  const legacy = provider === 'codex' && handle && /^native-v([1-6])(?:\.|$)/.exec(text(handle.policy));
  if (legacy) {
    const warning = node('p', 'wf-card-note', 'Legacy Codex task (v' + legacy[1]
      + '): its blanket developer restriction persists, and dashboard history was imported as one prompt. '
      + 'Opening Codex does not clear that restriction. Start a clean Codex task with a handoff summary.');
    warning.setAttribute('data-native-legacy-warning', 'true');
    box.appendChild(warning);
  }
  const key = handoffKey(provider, id);
  const cls = compact ? 'wf-btn ghost wf-menu-item' : 'wf-btn ghost';
  if (!externalControl()) {
    const action = button(cls, provider === 'codex' ? 'Open in Codex…' : 'Continue in Claude Code…');
    action.setAttribute('role', compact ? 'menuitem' : 'button');
    action.disabled = nativeActionBusy();
    action.onclick = function () { if (usable()) requestHandoff(provider, id); };
    box.appendChild(action);
    if (state.handoffError[key]) box.appendChild(node('p', 'wf-card-error', state.handoffError[key]));
    box.appendChild(node('p', 'wf-card-note', provider === 'codex'
      ? 'First save the handoff and pause Wayfarer sending; then open the verified thread link.'
      : 'Save the handoff, then copy a CLI resume command. Claude desktop continuation is not available.'));
    return box;
  }
  const link = deepLink(provider, id);
  if (link) {
    const anchor = node('a', cls, 'Open in Codex');
    anchor.setAttribute('role', compact ? 'menuitem' : 'link');
    anchor.setAttribute('aria-disabled', nativeActionBusy() ? 'true' : 'false');
    if (!nativeActionBusy()) anchor.setAttribute('href', link);
    anchor.onclick = function (event) { if (!usable() || !externalControl()) event.preventDefault(); };
    box.appendChild(anchor);
    box.appendChild(node('p', 'wf-card-note', 'Handoff saved. Opens the linked Codex thread; desktop visibility is not verified here.'));
  } else {
    const command = resumeCommand(provider, id);
    box.appendChild(node('code', null, command));
    const copy = button(cls, 'Copy Claude Code resume command');
    copy.setAttribute('role', compact ? 'menuitem' : 'button');
    copy.disabled = nativeActionBusy();
    copy.onclick = async function () {
      if (!usable() || !externalControl()) return;
      try { await navigator.clipboard.writeText(command); copy.textContent = 'Copied'; }
      catch { copy.textContent = 'Copy blocked — select the command above'; }
    };
    box.appendChild(copy);
    box.appendChild(node('p', 'wf-card-note', 'Run this command in your terminal to continue in Claude Code. No desktop link or launcher is available.'));
  }
  return box;
}

function handoffBlock(list) {
  const box = node('div');
  let offered = false;
  for (const entry of list) {
    const provider = nativeEntryProvider(entry);
    const id = nativeEntryId(entry);
    if (!id || !resumeCommand(provider, id)) continue;
    offered = true;
    box.appendChild(handoffRow(provider, id));
  }
  if (!offered) {
    box.appendChild(node('p', 'wf-empty',
      'No provider session with a known handoff has been reported for this conversation yet.'));
  }
  box.appendChild(node('p', 'wf-card-note',
    'A handoff hands this conversation to the provider\'s own session and stops the dashboard from sending turns until you reclaim it. Nothing is launched from this page.'));
  return box;
}

function reclaimBlock() {
  const box = node('div', 'wf-step');
  box.appendChild(node('div', 'wf-msg-head', 'Controlled outside the dashboard · ' + (nativeControl() || 'external')));
  box.appendChild(node('p', 'wf-card-note',
    'The provider owns this conversation now, so the dashboard will not send turns. Messages written in the provider\'s own session are not imported into this history.'));
  const reclaim = button('wf-btn ghost', 'Start new dashboard checkpoint');
  reclaim.disabled = nativeActionBusy();
  reclaim.onclick = function () { requestReclaim(); };
  box.appendChild(reclaim);
  box.appendChild(node('p', 'wf-card-note',
    'Reclaiming clears the native handles and starts a fresh checkpoint from the dashboard history shown here. It stops nothing that is running elsewhere.'));
  if (text(state.reclaimError)) box.appendChild(node('p', 'wf-card-error', text(state.reclaimError)));
  return box;
}

export function renderNativeSessions() {
  const body = nativePanelBody();
  if (!body) return;
  clear(body);
  const meta = nativeMeta();
  const list = nativeSessions();
  body.appendChild(node('p', 'wf-card-note',
    'The provider\'s own local session, exactly as the bridge reported it. Desktop visibility of that session is unverified from here, so this panel only shows, copies and hands off — it opens nothing by itself and invents no URL.'));
  const last = text(meta.lastMessageId).trim();
  body.appendChild(node('p', 'wf-card-note',
    last ? 'Last message id: ' + last : 'Last message id: not reported for this conversation.'));
  if (!list.length) {
    body.appendChild(node('p', 'wf-empty', 'No native session has been reported for this conversation yet.'));
  }
  for (const entry of list) {
    const provider = nativeEntryProvider(entry);
    const reported = nativeEntryReported(entry);
    const id = nativeEntryId(entry);
    const card = node('div', 'wf-step');
    const facts = node('dl');
    facts.appendChild(node('dt', null, 'provider'));
    facts.appendChild(node('dd', null, provider || 'reported'));
    facts.appendChild(node('dt', null, 'native id'));
    facts.appendChild(node('dd', null, reported || 'not reported'));
    if (text(entry.cwd)) {
      facts.appendChild(node('dt', null, 'cwd'));
      facts.appendChild(node('dd', null, text(entry.cwd)));
    }
    if (isNumber(entry.updatedAt)) {
      facts.appendChild(node('dt', null, 'updated'));
      facts.appendChild(node('dd', null, clock(entry.updatedAt)));
    }
    const command = resumeCommand(provider, id);
    facts.appendChild(node('dt', null, 'resume'));
    if (command) {
      const cell = node('dd');
      cell.appendChild(node('code', null, command));
      cell.appendChild(textNode(' '));
      cell.appendChild(copyAction(button('wf-link', 'Copy'), command, 'Copy', 'Copy blocked — select the command'));
      facts.appendChild(cell);
    } else {
      facts.appendChild(node('dd', null, id ? 'no command: the id is not a UUID or an alphanumeric-dash id'
        : 'no command: no native id reported'));
    }
    card.appendChild(facts);
    body.appendChild(card);
  }
  body.appendChild(handoffBlock(list));
  if (externalControl()) body.appendChild(reclaimBlock());
}
