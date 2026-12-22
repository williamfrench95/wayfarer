// The banner and the status line.

import { persistDraftNow } from '../composer/input.js';
import { sendRecord, sendUncertain } from '../delivery/records.js';
import { clear, node } from './dom.js';
import { el } from './elements.js';
import { isNumber, text } from './format.js';
import { stopPolling } from './polling.js';
import { renderComposer } from './repaint.js';
import { externalControl, turnStart, turnWaiting } from './session-view.js';
import { state } from './state.js';

export function banner(message, actionLabel, action, kind) {
  if (!message) {
    el.banner.hidden = true;
    el.bannerText.textContent = '';
    el.bannerAction.hidden = true;
    el.bannerAction.onclick = null;
    return;
  }
  el.banner.hidden = false;
  clear(el.bannerText);
  if (kind) el.bannerText.appendChild(node('b', null, kind + ' '));
  el.bannerText.appendChild(node('span', null, message));
  if (actionLabel && action) {
    el.bannerAction.hidden = false;
    el.bannerAction.textContent = actionLabel;
    el.bannerAction.onclick = action;
  } else {
    el.bannerAction.hidden = true;
    el.bannerAction.onclick = null;
  }
}

export function markAuthStale(message) {
  if (state.authStale) return;
  state.authStale = true;
  stopPolling();
  persistDraftNow();
  /* The running turn is NOT forgotten here. It keeps running on the bridge
     while this page's nonce is stale, and pressing send is one of the ways
     the reader reconnects: the transport renews the token and the steer (or
     the frozen receipt retry) is replayed under its own id. Clearing the turn
     would silently convert that reconnect into a fresh normal turn. */
  banner(
    message || 'The running bridge issued a new per-process token, so this page holds an older one.',
    'Reload to reconnect',
    function () { window.location.reload(); },
    'Session expired.'
  );
  /* The composer keeps the draft exactly as typed: nothing here clears the
     textarea, a stored draft or a queued message. A reload re-templates the
     page with the current token and the draft is restored from this browser. */
  renderStatus();
  renderComposer();
}

export function markUnavailable(message) {
  state.unavailable = true;
  stopPolling();
  banner(message, null, null, 'Chat backend unavailable.');
  renderStatus();
}

export function noteError(message) {
  state.lastError = message || '';
  renderStatus();
}

export function setStatus(kind, message) {
  state.statusOverride = message ? { cls: kind || '', text: message } : null;
  renderStatus();
}

function statusLine() {
  if (state.authStale) return { cls: 'error', text: 'Reload to reconnect' };
  if (state.unavailable) return { cls: 'error', text: 'Chat backend unavailable' };
  if (externalControl()) return { cls: 'waiting', text: 'Controlled outside the dashboard · reclaim to send again' };
  if (state.pending.length) return { cls: 'waiting', text: 'Waiting for your answer · nothing is sent until you choose' };
  if (state.pendingHint && !state.turn) return { cls: 'waiting', text: 'This conversation is waiting for your answer · reopen it to load the question' };
  if (turnWaiting(state.turn)) return { cls: 'waiting', text: 'Turn waiting for your answer · nothing is sent until you choose' };
  if (state.turn) {
    const started = turnStart(state.turn);
    const elapsed = isNumber(started) ? Math.max(0, Math.round((Date.now() - started) / 1000)) + 's elapsed' : 'running';
    return { cls: 'busy', text: 'Turn ' + text(state.turn.status || 'running') + ' · ' + elapsed + ' · runs server-side' };
  }
  if (state.sending) return { cls: 'busy', text: 'Sending…' };
  if (sendUncertain(sendRecord())) return { cls: 'waiting', text: 'Delivery unconfirmed · the bridge has not confirmed this send · not retried automatically' };
  if (sendRecord() && sendRecord().status === 'accepted') return { cls: 'busy', text: 'Accepted by bridge · waiting for the server history to carry it' };
  if (state.lastError) return { cls: 'error', text: state.lastError };
  if (state.statusOverride) return state.statusOverride;
  if (state.session) return { cls: '', text: 'Idle · server history loaded' };
  return { cls: '', text: 'Ready' };
}

export function renderStatus() {
  const line = statusLine();
  clear(el.status);
  el.status.className = 'wf-status ' + line.cls;
  el.status.appendChild(node('span', 'wf-dot'));
  el.status.appendChild(node('span', null, line.text));
  if (state.turn && state.turn.mode) {
    const runningScope = node('span', 'wf-running-scope', 'Current: ' + state.turn.mode
      + (state.turn.workspace ? ' · ' + (state.turn.workspace.label || state.turn.workspace.id) : ''));
    if (state.turn.workspace) runningScope.title = state.turn.workspace.path;
    el.status.appendChild(runningScope);
  }
}
