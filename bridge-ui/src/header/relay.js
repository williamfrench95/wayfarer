// The dialog that relays a conversation to another provider.

import { api } from '../core/api.js';
import { button, clear, node } from '../core/dom.js';
import { errorText } from '../core/errors.js';
import { text, titleOf } from '../core/format.js';
import { activeMeta, findSession } from '../core/session-view.js';
import { state } from '../core/state.js';
import { recall, store } from '../core/storage.js';
import { stableUuid } from '../delivery/records.js';
import { openSession } from '../session/load.js';

export function openRelayDialog() {
  const sourceId = state.activeId, source = activeMeta();
  if (!sourceId || !source || source.relation === 'subagent') return;
  const dialog = node('dialog', 'wf-shortcuts wf-relay-dialog');
  dialog.id = 'wf-relay-dialog'; dialog.setAttribute('aria-labelledby', 'wf-relay-title');
  const heading = node('h2', '', 'Messages between chats'); heading.id = 'wf-relay-title';
  const close = button('wf-btn ghost', 'Close'); close.onclick = function () { dialog.close(); };
  const head = node('div', 'wf-relay-head'); head.append(heading, close); dialog.appendChild(head);
  dialog.appendChild(node('p', 'wf-relay-note', 'From ' + titleOf(source) + '. Only your message is shared. Busy chats queue it; each chat keeps its own permissions.'));
  const label = node('label', '', 'To'); label.setAttribute('for', 'wf-relay-target');
  const target = node('select'); target.id = 'wf-relay-target';
  for (const session of state.sessions) {
    if (session.id === sourceId || session.archived || session.relation === 'subagent') continue;
    const option = node('option', '', titleOf(session)); option.value = session.id; target.appendChild(option);
  }
  const messageLabel = node('label', '', 'Message'); messageLabel.setAttribute('for', 'wf-relay-text');
  const input = node('textarea'); input.id = 'wf-relay-text'; input.maxLength = 4000; input.rows = 4;
  const draftKey = 'wayfarer.relay.' + sourceId;
  let pending = null;
  try { pending = JSON.parse(recall(draftKey) || 'null'); } catch (_) {}
  if (pending && typeof pending.text === 'string') { input.value = pending.text; target.value = pending.sessionId || ''; }
  const sendButton = button('wf-btn primary', 'Send message'); sendButton.id = 'wf-relay-send';
  const status = node('p', 'wf-relay-note'); status.id = 'wf-relay-status'; status.setAttribute('role', 'status');
  const rows = node('div', 'wf-relay-inbox'); rows.id = 'wf-relay-inbox';
  const refresh = button('wf-btn ghost', 'Refresh delivery status'); refresh.onclick = refreshInbox;
  dialog.append(label, target, messageLabel, input, sendButton, status, refresh, rows);
  let busy = false, timer = null;
  function sync() { sendButton.disabled = busy || !target.value || !input.value.trim(); }
  function saveDraft() {
    if (!pending || pending.sessionId !== target.value || pending.text !== input.value.trim()) {
      pending = { sessionId: target.value, text: input.value.trim(), requestId: stableUuid() };
    }
    store(draftKey, JSON.stringify(pending)); sync();
  }
  input.oninput = saveDraft; target.onchange = saveDraft;
  async function refreshInbox() {
    clearTimeout(timer);
    try {
      const out = await api('/sessions/' + encodeURIComponent(sourceId) + '/inbox');
      if (!dialog.open) return;
      clear(rows);
      const items = Array.isArray(out.messages) ? out.messages : [];
      if (!items.length) rows.appendChild(node('p', 'wf-relay-note', 'No messages between chats yet.'));
      for (const item of items.slice(0, 30)) {
        const otherId = item.sourceSessionId === sourceId ? item.targetSessionId : item.sourceSessionId;
        const other = findSession(otherId);
        const row = node('div', 'wf-relay-receipt');
        row.appendChild(node('strong', '', (item.sourceSessionId === sourceId ? 'To ' : 'From ') + (other ? titleOf(other) : 'Another chat')));
        row.appendChild(node('span', 'wf-relay-note', text(item.status)));
        row.appendChild(node('p', '', text(item.text)));
        const open = button('wf-btn ghost', 'Open chat');
        open.onclick = (function (id) { return function () { dialog.close(); openSession(id); }; })(otherId);
        row.appendChild(open); rows.appendChild(row);
      }
    } catch (error) { if (dialog.open) rows.textContent = 'Delivery status unavailable · ' + errorText(error); }
    finally { if (dialog.open) timer = setTimeout(refreshInbox, 5000); }
  }
  sendButton.onclick = async function () {
    if (busy || !input.value.trim() || !target.value) return;
    saveDraft(); const body = Object.assign({}, pending);
    busy = true; sync(); input.disabled = true; target.disabled = true; status.textContent = 'Sending…';
    try {
      const out = await api('/sessions/' + encodeURIComponent(sourceId) + '/relay', { method: 'POST', body: body });
      if (!out.receipt || !out.receipt.id) throw new Error('No delivery receipt returned');
      status.textContent = 'Message ' + text(out.receipt.status) + '. A delivery receipt is not a completed reply.';
      input.value = ''; pending = null;
      try { if (JSON.parse(recall(draftKey) || 'null')?.requestId === body.requestId) store(draftKey, null); } catch (_) {}
      refreshInbox();
    } catch (error) {
      status.textContent = 'Delivery not confirmed · ' + errorText(error) + '. Your draft is saved; retry uses the same request ID.';
    } finally { busy = false; input.disabled = false; target.disabled = false; sync(); }
  };
  dialog.addEventListener('close', function () { clearTimeout(timer); dialog.remove(); });
  document.body.appendChild(dialog); dialog.showModal(); sync(); refreshInbox();
}
