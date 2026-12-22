// The compact readout of a running turn.

import { modelShortLabel } from '../core/config.js';
import { button, node } from '../core/dom.js';
import { age, isNumber, isObject, text } from '../core/format.js';
import { turnWaiting } from '../core/session-view.js';
import { state } from '../core/state.js';
import { renderRich } from '../markdown/blocks.js';
import { childSessionChip } from './activity-row.js';
import {
  LIVE_LOG_LIMIT, LIVE_ROW_LIMIT, compactLive, liveEventKey, liveEvents, liveIsSubagent, liveLastProgress,
  liveRowLabel, liveStateOf, liveStatusWord
} from './live-events.js';
import { setTrajectoryFocus } from './trajectory.js';
import { lastProviderUsage, usageBadge } from './usage.js';

/* A short route label for the head ("Auto · Astra"), with the full requested
   and effective evidence and the routing reason kept in the title. Nothing is
   invented when the backend omits a field. */
function liveRoute(turn) {
  const requested = isObject(turn.requested) ? turn.requested : null;
  const requestedProvider = text((requested && requested.provider) || turn.requestedProvider).trim();
  const requestedModel = text((requested && requested.model) || turn.requestedModel).trim();
  const effectiveProvider = text(turn.provider).trim();
  const effectiveModel = text(turn.model).trim();
  const reason = text(turn.routing || turn.routingReason).trim();
  const evidence = [];
  if (requestedProvider || requestedModel) evidence.push('requested ' + [requestedProvider, requestedModel].filter(Boolean).join(' '));
  if (effectiveProvider || effectiveModel) evidence.push('effective ' + [effectiveProvider, effectiveModel].filter(Boolean).join(' '));
  if (reason) evidence.push('routing: ' + reason.slice(0, 160));
  const requestedShort = /^auto$/i.test(requestedProvider)
    ? 'Auto' : (modelShortLabel(requestedProvider, requestedModel) || requestedProvider);
  const effectiveShort = modelShortLabel(effectiveProvider, effectiveModel) || effectiveProvider;
  let label = requestedShort;
  if (effectiveShort && (!label || effectiveShort.toLowerCase() !== label.toLowerCase())) {
    label = label ? label + ' · ' + effectiveShort : effectiveShort;
  }
  return { label: label, title: evidence.join(' · ') };
}

function liveTimeNode(at) {
  const span = node('span', 'wf-live-time');
  span.setAttribute('data-wf-at', String(at));
  span.textContent = age(at) + ' ago';
  return span;
}

function liveRowNode(event, tag, verbose) {
  const row = event.row;
  const item = node(tag || 'li', 'wf-live-row');
  item.setAttribute('data-state', liveStateOf(row));
  if (row.phase) item.setAttribute('data-phase', row.phase);
  item.appendChild(node('span', 'wf-live-dot'));
  const label = node('span', 'wf-live-tool', liveRowLabel(row));
  if (row.tool) label.setAttribute('title', 'Reported tool: ' + row.tool + (row.toolId ? ' (' + row.toolId + ')' : ''));
  item.appendChild(label);
  if (verbose && row.toolId) item.appendChild(node('span', 'wf-live-id', 'id ' + row.toolId));
  if (liveIsSubagent(row)) item.appendChild(node('span', 'wf-live-chip', 'subagent'));
  const stateWord = liveStatusWord(row);
  /* A phase row such as "Thinking" does not also need to repeat "thinking". */
  if (stateWord && stateWord.toLowerCase() !== liveRowLabel(row).toLowerCase()) {
    item.appendChild(node('span', 'wf-live-state', stateWord));
  }
  const badge = usageBadge(row.providerUsage);
  if (badge) item.appendChild(badge);
  if (row.model) item.appendChild(node('span', 'wf-live-model', modelShortLabel('', row.model)));
  const child = childSessionChip(row);
  if (child) item.appendChild(child);
  if (isNumber(row.at)) item.appendChild(liveTimeNode(row.at));
  return item;
}

/* One row in the bounded history, with its reported detail behind a nested
   disclosure whose open state is keyed to the event and kept on state. */
function liveHistoryRow(event, turnKey) {
  const row = event.row;
  const item = node('div', 'wf-live-event');
  item.setAttribute('data-state', liveStateOf(row));
  item.appendChild(liveRowNode(event, 'div', true));
  const hasDetail = !!(row.summary || row.detail || row.parentId);
  if (!hasDetail) return item;
  const key = turnKey + '#' + liveEventKey(event);
  const details = node('details', 'wf-live-detail');
  details.open = state.liveRowOpen[key] === true;
  details.addEventListener('toggle', function () { state.liveRowOpen[key] = details.open === true; });
  details.appendChild(node('summary', null, row.parentId ? 'Subagent detail' : 'Reported detail'));
  if (row.summary) details.appendChild(node('p', 'wf-live-summary', row.summary));
  if (row.detail) { const body = node('div', 'wf-live-detail-body'); renderRich(body, row.detail); details.appendChild(body); }
  if (row.parentId) details.appendChild(node('p', 'wf-live-parent', 'Reported by ' + row.parentId));
  item.appendChild(details);
  return item;
}

function liveEmptyNote(turn) {
  if (turnWaiting(turn)) return 'Waiting for your answer.';
  const progress = liveLastProgress(turn);
  if (isNumber(progress)) return 'Last progress ' + age(progress) + ' ago · no tool event reported yet.';
  return 'No activity reported yet. Providers that stream no tool lifecycle show nothing further here.';
}

/* The active-turn readout: a compact latest-rows list inline, and a bounded,
   scrollable history of every recorded event behind one disclosure. */
export function liveActivityNode(turn) {
  const wrap = node('div', 'wf-live');
  const turnKey = text(turn.id || '') || 'turn';
  wrap.setAttribute('data-live-turn', turnKey);
  wrap.setAttribute('data-live-state', turnWaiting(turn) ? 'waiting' : 'running');

  const head = node('div', 'wf-live-head');
  head.appendChild(node('span', 'wf-live-title', 'Turn · ' + (turnWaiting(turn) ? 'waiting for your answer' : text(turn.status || 'running'))));
  const route = liveRoute(turn);
  if (route.label) {
    const routeNode = node('span', 'wf-live-route', route.label);
    if (route.title) { routeNode.setAttribute('title', route.title); routeNode.setAttribute('aria-label', route.title); }
    head.appendChild(routeNode);
  }
  const turnUsage = lastProviderUsage(Array.isArray(turn.trajectory) ? turn.trajectory : []);
  const turnBadge = usageBadge(turnUsage);
  if (turnBadge) head.appendChild(turnBadge);
  const progress = liveLastProgress(turn);
  if (isNumber(progress)) {
    const stamp = liveTimeNode(progress);
    stamp.className = 'wf-live-progress';
    head.appendChild(node('span', 'wf-live-progress-label', 'last progress '));
    head.appendChild(stamp);
  }
  const detailsLink = button('wf-link wf-live-open', 'Details');
  detailsLink.setAttribute('aria-label', 'Open the recorded trajectory for this turn in the Context panel');
  detailsLink.onclick = function () {
    setTrajectoryFocus({ id: 'turn:' + turnKey, steps: [], label: 'this turn', sessionId: state.activeId, live: true });
  };
  head.appendChild(detailsLink);
  wrap.appendChild(head);

  const events = liveEvents(turn);
  const visible = compactLive(events);
  if (!visible.length) {
    wrap.appendChild(node('p', 'wf-live-empty', liveEmptyNote(turn)));
    return wrap;
  }
  const list = node('ol', 'wf-live-rows');
  for (const event of visible.slice(-LIVE_ROW_LIMIT)) list.appendChild(liveRowNode(event));
  wrap.appendChild(list);

  const more = node('details', 'wf-live-more');
  more.open = state.liveOpen[turnKey] === true;
  more.addEventListener('toggle', function () { state.liveOpen[turnKey] = more.open === true; });
  more.appendChild(node('summary', 'wf-live-more-summary', 'Activity history'));
  const log = node('div', 'wf-live-log');
  log.setAttribute('data-live-log', turnKey);
  log.setAttribute('tabindex', '0');
  log.addEventListener('scroll', function () { state.liveScroll[turnKey] = log.scrollTop; });
  const bounded = events.length > LIVE_LOG_LIMIT ? events.slice(-LIVE_LOG_LIMIT) : events;
  if (bounded.length < events.length) {
    log.appendChild(node('p', 'wf-live-note', events.length - bounded.length + ' earlier events are outside the bounded window.'));
  }
  for (const row of bounded) log.appendChild(liveHistoryRow(row, turnKey));
  more.appendChild(log);
  wrap.appendChild(more);
  /* The reader's own scroll inside the history is restored by renderThread
     once the node is laid out, so a poll never yanks the list back to the top. */
  wrap.liveLog = log;
  wrap.liveTurnKey = turnKey;
  return wrap;
}

/* Restore the reader's scroll inside a live history after the browser has laid
   the rebuilt node out on the next frame, so the offset is not clamped to 0. */
export function restoreLiveLog(host) {
  if (!host || !host.liveLog) return;
  const log = host.liveLog;
  const turnKey = host.liveTurnKey;
  const run = function () { log.scrollTop = state.liveScroll[turnKey] || 0; };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else run();
}

/* The relative times are the only thing that needs to advance between polls;
   they are rewritten in place from the reported timestamps, never by a fake
   timer that implies progress the provider never reported. */
export function refreshLiveTimes() {
  if (!document.querySelectorAll) return;
  const nodes = document.querySelectorAll('[data-wf-at]');
  for (const element of nodes) {
    if (!element || !element.closest || !element.closest('.wf-live')) continue;
    const at = Number(element.getAttribute && element.getAttribute('data-wf-at'));
    if (isNumber(at)) element.textContent = age(at) + ' ago';
  }
}
