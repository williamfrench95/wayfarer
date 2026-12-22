// Renders the transcript.

import { clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { messages } from '../core/session-view.js';
import { state } from '../core/state.js';
import { pendingDeliveryNodes } from '../delivery/pending-view.js';
import { renderQuestionDock } from '../interactions/dock.js';
import { workerJobNode } from '../workers/children.js';
import { liveActivityNode, restoreLiveLog } from './live-view.js';
import { messageNode } from './message.js';
import { nearBottom, placeScrollTop, updateJumpButton } from './position.js';
import { streamingNode, threadTimeline } from './timeline.js';

function threadEmpty() {
  const message = node('p', 'wf-thread-empty');
  if (!state.session) {
    message.textContent = state.activeId
      ? 'Opening this conversation…'
      : 'Start a conversation, or open one from the list. Nothing is written to the workspace in Plan mode.';
  } else if (!messages().length) {
    message.textContent = 'No messages yet. The first turn defines the conversation.';
  }
  return message;
}

/* The conversation the current thread offset belongs to, so a rebuild for the
   same conversation can put the reader back where they were. */
let threadSessionKey = '';

export function renderThread() {
  const pinnedToBottom = nearBottom(el.thread);
  /* Removing every child clamps scrollTop to 0, so the reader's own offset is
     read before the clear and put back after the rebuild. */
  const sessionKey = state.activeId || 'new';
  const sameSession = sessionKey === threadSessionKey;
  threadSessionKey = sessionKey;
  const keepTop = el.thread.scrollTop;
  /* Persist the reader's scroll inside the live history before the rebuild,
     so it survives the poll deterministically rather than relying on a
     scroll event that may fire after the old node is gone. */
  if (typeof el.thread.querySelector === 'function') {
    const previousLog = el.thread.querySelector('.wf-live-log');
    if (previousLog && previousLog.getAttribute) {
      const previousKey = previousLog.getAttribute('data-live-log');
      if (previousKey) state.liveScroll[previousKey] = previousLog.scrollTop;
    }
  }
  clear(el.thread);
  /* The backend question is answered directly above the composer, not at the
     top of the transcript; renderQuestionDock owns that surface. */
  renderQuestionDock();
  const job = workerJobNode(state.session && state.session.job);
  if (job) el.thread.appendChild(job);
  const list = messages();
  for (const row of threadTimeline(list, state.turn, state.partial)) {
    el.thread.appendChild(row.message ? messageNode(row.message) : streamingNode(row.segment, row.live));
  }
  /* The immediate delivery readout for a submission with no settled outcome
     rides here, between the settled history and the streaming answer, so the
     first send is visible before the bridge's own message row arrives. */
  const deliveryRows = pendingDeliveryNodes();
  for (const pendingNode of deliveryRows) el.thread.appendChild(pendingNode);
  if (state.turn) {
    /* The running turn is one compact live readout: the newest meaningful
       rows are visible inline, and the bounded history opens in place. The
       heavy per-step view stays behind the Context "Details" link instead of
       covering the thread. */
    const liveBox = node('div', 'wf-msg wf-msg-assistant');
    liveBox.appendChild(liveActivityNode(state.turn));
    el.thread.appendChild(liveBox);
    restoreLiveLog(liveBox.firstChild);
  }
  if (!list.length && !deliveryRows.length && !state.partial && !state.turn && !state.pending.length && !state.pendingHint) el.thread.appendChild(threadEmpty());
  if (state.session && state.restorePosition && state.restorePosition.id === state.activeId) {
    placeScrollTop(el.thread, state.restorePosition.top);
    state.restorePosition = null;
  } else if (pinnedToBottom) el.thread.scrollTop = el.thread.scrollHeight;
  else if (sameSession) placeScrollTop(el.thread, keepTop);
  if (state.view !== 'native') updateJumpButton(el.thread);
}
