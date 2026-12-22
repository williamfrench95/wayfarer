// The dock between transcript and composer that holds unanswered requests.

import { clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { elementFocusState, focusByPath } from '../core/focus.js';
import { state } from '../core/state.js';
import { interactionCard } from './card.js';

/* The pending-question dock is inserted between the transcript and the
   composer by this script, so the markup stays minimal and the page still
   reads linearly without JavaScript. */
export function mountQuestionDock() {
  el.questionDock = node('div', 'wf-question-dock');
  el.questionDock.hidden = true;
  el.questionDockHead = node('div', 'wf-question-dock-head');
  el.questionDockScroll = node('div', 'wf-question-dock-scroll');
  el.questionDock.appendChild(el.questionDockHead);
  el.questionDock.appendChild(el.questionDockScroll);
  if (el.composer && el.composer.parentNode) el.composer.parentNode.insertBefore(el.questionDock, el.composer);
}

export function renderQuestionDock() {
  if (!el.questionDock) return;
  const pending = Array.isArray(state.pending) ? state.pending : [];
  const hint = state.pendingHint && !pending.length && !state.turn;
  const active = document.activeElement;
  const focusState = active && typeof active.nodeType === 'number' && typeof el.questionDock.contains === 'function'
    && el.questionDock.contains(active) ? elementFocusState(el.questionDock, active) : null;
  if (!pending.length && !hint) {
    el.questionDock.hidden = true;
    clear(el.questionDockScroll);
    state.pendingSeen = {};
    return;
  }
  el.questionDock.hidden = false;
  const seen = state.pendingSeen || (state.pendingSeen = {});
  const fresh = pending.filter(function (entry) { return entry && entry.id && !seen[String(entry.id)]; }).length;
  for (const key of Object.keys(seen)) {
    const stillPending = pending.some(function (entry) { return entry && String(entry.id) === key; });
    if (!stillPending) delete seen[key];
  }
  let heading = pending.length === 1 ? 'Waiting for your answer' : 'Waiting for your answers';
  if (pending.length > 1) heading += ' · ' + pending.length;
  clear(el.questionDockHead);
  el.questionDockHead.appendChild(node('span', null,
    (fresh ? 'New question · ' : '') + heading + ' · answer above this composer'));
  for (const entry of pending) if (entry && entry.id) seen[String(entry.id)] = true;
  clear(el.questionDockScroll);
  if (pending.length) {
    const cards = node('div', 'wf-cards');
    for (const interaction of pending) cards.appendChild(interactionCard(interaction));
    el.questionDockScroll.appendChild(cards);
  } else {
    el.questionDockScroll.appendChild(node('p', 'wf-question-dock-empty',
      'The bridge reports this conversation is waiting for an answer; the question itself arrives with the next session payload.'));
  }
  if (focusState) focusByPath(el.questionDock, focusState);
}
