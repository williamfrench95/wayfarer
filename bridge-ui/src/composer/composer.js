// The composer: what can be sent now, and how the box behaves.

import { config } from '../core/config.js';
import { el } from '../core/elements.js';
import { externalControl } from '../core/session-view.js';
import { state } from '../core/state.js';
import { sendRecord, sendUncertain } from '../delivery/records.js';
import { steerPending, steerable } from '../delivery/steering.js';
import { renderExecutionChoice } from '../projects/access.js';
import { syncEdits, syncEffort, syncWorktree } from './controls.js';
import { syncHint } from './hint.js';

export function renderComposer() {
  renderExecutionChoice();
  const busy = !!state.turn;
  /* A handed-off conversation belongs to the provider until it is reclaimed,
     so the dashboard does not offer a turn it knows the bridge will refuse.
     An expired page token does not block the control: pressing send is one of
     the ways the reader reconnects, and the transport owns the single
     refresh-and-replay for the explicit 401/403 refusal. */
  const blocked = state.unavailable || !config.token || externalControl() || state.handoffBusy || state.reclaimBusy;
  /* A running turn the bridge reports as steerable takes the one send control:
     the same button steers that turn instead of being disabled. A turn that is
     not steerable keeps the old disabled send (unless an unresolved receipt
     still needs the exact retry below), and the hint names the reason the
     bridge gave rather than inventing support. */
  const steer = !blocked && steerable();
  const waiting = !!steerPending();
  /* An unresolved submission keeps the one send control usable even when the
     running turn's steering was just retired: the same press retries the
     exact frozen receipt (send() answers a pending normal send or steer
     before it ever considers the running-turn branch), so a changed control
     never strands that request. */
  const retry = sendUncertain(sendRecord(state.activeId || 'new')) || waiting;
  el.send.disabled = blocked || state.sending || !el.input.value.trim() || (busy && !steer && !retry);
  el.send.title = steer ? 'Steer current turn' : 'Send message';
  el.send.setAttribute('aria-label', steer ? 'Steer current turn' : 'Send message');
  if (el.composer && el.composer.classList) el.composer.classList.toggle('wf-steer', steer);
  el.input.disabled = false;
  el.input.setAttribute('aria-busy', state.sending ? 'true' : 'false');
  syncEdits();
  syncWorktree();
  syncEffort();
  syncHint(steer, waiting);
}
