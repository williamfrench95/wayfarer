// The Context drawer: session facts, route facts and the history preview.

import {
  boundaryText, buildFacts, currentRoute, directDshRoute, dshWriteCapable, editsAvailable, editsOptIn,
  orchestratorRoute
} from '../composer/route.js';
import { PROVIDERS, config } from '../core/config.js';
import { clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { clock, isNumber, isObject, plural, text, titleOf } from '../core/format.js';
import { renderNativeSessions } from '../core/repaint.js';
import { activeMeta, projectName } from '../core/session-view.js';
import { state } from '../core/state.js';

export function renderContext() {
  if (!el.sessionFacts) return;
  fillFacts(el.sessionFacts, [
    ['conversation', state.activeId ? text(state.activeId) : '—'],
    ['title', titleOf(activeMeta()) || '—'],
    ['project', projectName(activeMeta() && activeMeta().projectId) || 'unassigned'],
    ['state', state.turn ? 'turn ' + text(state.turn.status || 'running') : state.pending.length ? 'waiting for you' : 'idle'],
    ['pinned', activeMeta() && activeMeta().pinned ? 'yes' : 'no'],
    ['archived', activeMeta() && activeMeta().archived ? 'yes' : 'no'],
    ['messages', state.session && Array.isArray(state.session.messages) ? String(state.session.messages.length) : '—'],
    ['updated', isNumber(activeMeta() && activeMeta().updatedAt) ? clock(activeMeta().updatedAt) : '—']
  ]);
  renderHistoryPreview();
  const route = currentRoute();
  fillFacts(el.routeFacts, [
    ['requested provider', route.provider],
    ['requested model', route.model || 'backend default'],
    ['mode', route.mode],
    ['worktree edits', route.mode !== 'build' ? 'none; plan is read-only'
      : directDshRoute() ? (editsAvailable()
        ? (editsOptIn() ? 'allowed · this turn runs directly in DSH · git worktree isolation only' : 'allow DSH to edit this worktree')
        : 'implementation unavailable · no write-capable DSH worker is reported')
      : buildFacts(el.provider.value)
        ? (buildFacts(el.provider.value).available === true
          ? 'implementation available · ' + (boundaryText(buildFacts(el.provider.value)) || 'see permissions')
          : 'implementation unavailable · ' + (buildFacts(el.provider.value).reason || 'not offered by this provider'))
      : orchestratorRoute()
        ? (dshWriteCapable()
          ? 'implementation available · DSH implements on request in the selected worktree'
          : 'implementation unavailable · no write-capable DSH worker is reported')
        : 'implementation unavailable on this route'],
    ['service writes', route.mode === 'build' ? 'Build only · each write needs a persisted approval' : 'none; plan is read-only'],
    ['last effective route', state.lastEffective && state.lastEffective.text ? state.lastEffective.text : 'not reported yet'],
    ['api base', config.base]
  ]);
  if (el.caps) {
    clear(el.caps);
    const caps = state.capabilities;
    if (!caps) {
      el.caps.appendChild(node('li', null, 'The bridge has not reported provider capabilities yet.'));
    } else {
      for (const provider of PROVIDERS) {
        if (provider.id === 'auto') continue;
        const flag = caps[provider.id];
        const available = provider.id === 'agy' || provider.id === 'dsh' ? flag === true : flag !== false;
        let label = provider.label + ' — ' + (available ? 'reported available' : 'reported unavailable') + ' · ' + provider.note;
        if (provider.id === 'dsh' && available) {
          label += dshWriteCapable() ? ' · reports a write-capable worker for direct edits' : ' · no write-capable worker reported for direct edits';
        }
        el.caps.appendChild(node('li', null, label));
      }
    }
  }
  renderNativeSessions();
}

/* The next-turn history preview the bridge already computed for the loaded
   conversation. It counts characters, never tokens, and it says plainly that
   the draft still in the composer is not part of it. Rows are bounded: at
   most five short lines, each capped, so nothing here can grow a wall. */
function boundedPreviewLine(value, cap) {
  const body = text(value).replace(/\s+/g, ' ').trim();
  if (!body) return '';
  return body.length > cap ? body.slice(0, cap - 1) + '…' : body;
}

function renderHistoryPreview() {
  if (!el.historyPreview) return;
  const held = state.contextPreview;
  const context = held && held.sessionId === state.activeId && isObject(held.context) ? held.context : null;
  if (!context) {
    clear(el.historyPreview);
    el.historyPreview.hidden = true;
    return;
  }
  const included = isNumber(context.messagesIncluded) ? context.messagesIncluded : null;
  const omitted = isNumber(context.messagesOmitted) ? context.messagesOmitted : 0;
  const basis = isNumber(context.basisMessages) ? context.basisMessages : null;
  const characters = isNumber(context.characters) ? context.characters : null;
  const limit = isNumber(context.limit) ? context.limit : null;
  const raw = text(context.source).trim();
  const source = raw === 'native-resume' ? 'native resume'
    : raw === 'recent-history' ? 'recent history'
    : (boundedPreviewLine(raw, 40) || 'reported by the bridge');
  const lines = [
    source
      + (included === null ? '' : ' · ' + plural(included, 'message') + ' included')
      + (characters === null ? '' : ' · ' + characters + ' characters' + (limit === null ? '' : ' of ' + limit + ' budget')),
    'resume basis ' + (basis === null ? 'not reported' : plural(basis, 'message'))
      + (omitted > 0 ? ' · ' + plural(omitted, 'older message') + ' left out' : '')
      + (isNumber(context.messageWindow) ? ' · window ' + context.messageWindow : '')
  ];
  /* At most one extra line, so the plain statement about the draft is never
     the row that gets pushed out of the bounded block. */
  if (context.resumeAbandoned === true) {
    lines.push('the earlier resume was abandoned, so the next turn starts from what is counted here');
  }
  const caveat = boundedPreviewLine(context.caveat, 180);
  if (caveat && lines.length < 3) lines.push(caveat);
  clear(el.historyPreview);
  el.historyPreview.appendChild(node('span', 'wf-label', 'Next-turn history preview'));
  for (const line of lines.slice(0, 3)) el.historyPreview.appendChild(node('span', 'wf-history-row', line));
  el.historyPreview.appendChild(node('span', 'wf-history-row', 'the draft in the composer is not included · it is added only when you send'));
  el.historyPreview.hidden = false;
}

function fillFacts(target, rows) {
  clear(target);
  for (const row of rows) {
    target.appendChild(node('dt', null, row[0]));
    target.appendChild(node('dd', null, text(row[1])));
  }
}
