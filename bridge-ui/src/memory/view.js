// Renders the Memory drawer.

import { config } from '../core/config.js';
import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { clock, isNumber, isObject, plural, text } from '../core/format.js';
import { activeMeta, projectName } from '../core/session-view.js';
import { state } from '../core/state.js';
import { forgetMemory, memoryProvider, reviewMemoryProposal } from './actions.js';
import {
  memoryGroups, memoryOmissions, memoryOmittedCount, memoryPreview, memoryRowId, memoryScopeOf,
  memorySectionNote, memorySections, memorySentIds, memorySourceOf, memoryText
} from './model.js';
import {
  MEMORY_DEFAULT_SOURCE, MEMORY_SECTION_LIMIT, memoryReady, memoryRoot, memoryRouteTable
} from './routes.js';

function memoryStatusText() {
  if (state.memoryUnavailable) {
    let first = '';
    for (const key of Object.keys(state.memoryGap)) { first = state.memoryGap[key]; break; }
    return 'Memory API unavailable in this bridge build · ' + (first || memoryRouteTable())
      + ' · nothing was read and nothing can be written from this panel.';
  }
  const parts = [];
  if (state.memoryAt) parts.push('Read ' + clock(state.memoryAt));
  else parts.push('Not read yet');
  const counts = [['remembered', state.memoryRecords], ['proposed', state.memoryProposals]];
  for (const entry of counts) if (Array.isArray(entry[1])) parts.push(entry[1].length + ' ' + entry[0]);
  if (isNumber(state.memoryForgottenTotal)) parts.push(state.memoryForgottenTotal + ' forgotten');
  if (state.memoryBusy) parts.push(state.memoryAt ? 'reading again…' : 'reading…');
  if (state.memoryNotice) parts.push(state.memoryNotice);
  if (state.memoryError) parts.push(state.memoryError);
  if (!state.memoryAt && !state.memoryBusy) parts.push('press Refresh to read ' + memoryRoot());
  parts.push('nothing is written unless you press a button here');
  return parts.join(' · ');
}

function memoryRowNode(row) {
  const box = node('div', 'wf-memory-row');
  const facts = [];
  const id = memoryRowId(row);
  if (id) facts.push(id);
  const scope = memoryScopeOf(row);
  if (scope) facts.push(scope);
  const source = memorySourceOf(row);
  if (source) facts.push('source ' + source);
  if (isNumber(row.confidence)) facts.push('confidence ' + row.confidence);
  if (row.userConfirmed === true) facts.push('operator confirmed');
  if (row.status) facts.push(text(row.status));
  if (isNumber(row.createdAt)) facts.push('created ' + clock(row.createdAt));
  if (isNumber(row.forgottenAt)) facts.push('forgotten ' + clock(row.forgottenAt));
  const reason = text(row.forgottenReason || row.reason).trim();
  if (reason) facts.push('reason ' + memoryPreview(reason));
  box.appendChild(node('p', 'wf-memory-meta', facts.length ? facts.join(' · ') : 'record with no reported fields'));
  const content = memoryText(row);
  if (content) box.appendChild(node('p', 'wf-memory-text', content));
  const note = text(row.note).trim();
  if (note) box.appendChild(node('p', 'wf-memory-meta', 'review note ' + memoryPreview(note)));
  if (isNumber(row.reviewedAt)) box.appendChild(node('p', 'wf-memory-meta', 'reviewed ' + clock(row.reviewedAt) + (row.reviewer ? ' by ' + text(row.reviewer) : '')));
  return box;
}

function renderMemorySent() {
  const host = el.memorySent;
  if (!host) return;
  clear(host);
  const note = memorySectionNote('sent');
  if (note) { host.appendChild(note); return; }
  const held = state.memorySent;
  if (!held) { host.appendChild(node('p', 'wf-memory-empty', 'Not read yet.')); return; }
  if (held.sessionId && state.activeId && held.sessionId !== state.activeId) {
    host.appendChild(node('p', 'wf-memory-empty',
      'This report was read for another conversation; press Refresh to read the selected one.'));
    return;
  }
  const report = held.report;
  if (!report) {
    /* The bridge publishes a turn's compiled-memory report on the turn
       itself, not on a memory route, and clears it when the turn settles. */
    host.appendChild(node('p', 'wf-memory-empty', state.turn
      ? 'The bridge published no compiled-memory metadata on this conversation\'s active turn, so there is nothing to show for it; memory may be unavailable in this build.'
      : 'No turn is active in this conversation. The bridge publishes what a turn was handed on the turn itself, so open this drawer while a turn runs, or press Refresh then.'));
    return;
  }
  const omitted = memoryOmittedCount(report);
  const ids = memorySentIds(report);
  const facts = [];
  const turnId = text(report.turnId || report.id).trim();
  if (turnId) facts.push('turn ' + turnId);
  facts.push(isNumber(report.estimatedTokens)
    ? '~' + report.estimatedTokens + ' estimated tokens' + (isNumber(report.maxTokens) ? ' of ' + report.maxTokens : '')
    : 'estimated tokens not reported');
  facts.push(plural(omitted, 'memory omitted'));
  facts.push(plural(ids.length, 'memory id'));
  host.appendChild(node('p', 'wf-memory-meta', facts.join(' · ')));
  host.appendChild(node('p', 'wf-memory-meta', ids.length
    ? ids.join(', ')
    : 'no memory id is listed for this turn, so no stored record reached it'));
  const sections = memorySections(report);
  if (!sections.length) {
    host.appendChild(node('p', 'wf-memory-empty', 'The report carries no section breakdown.'));
  } else {
    const list = node('div', 'wf-memory-list');
    for (const section of sections) list.appendChild(memorySectionNode(section));
    host.appendChild(list);
  }
  const omissions = memoryOmissions(report);
  if (omissions.length) {
    const box = node('div', 'wf-memory-list');
    for (const entry of omissions.slice(0, MEMORY_SECTION_LIMIT)) {
      const entryFacts = [];
      if (text(entry.memoryId).trim()) entryFacts.push(text(entry.memoryId).trim());
      if (text(entry.section).trim()) entryFacts.push(text(entry.section).trim());
      if (text(entry.scope).trim()) entryFacts.push(text(entry.scope).trim());
      if (text(entry.stage).trim()) entryFacts.push(text(entry.stage).trim());
      entryFacts.push('omitted: ' + (text(entry.reason).trim() || 'no reason reported'));
      box.appendChild(node('p', 'wf-memory-meta', entryFacts.join(' · ')));
    }
    if (omissions.length > MEMORY_SECTION_LIMIT) {
      box.appendChild(node('p', 'wf-memory-meta',
        (omissions.length - MEMORY_SECTION_LIMIT) + ' further omissions are not listed here'));
    }
    host.appendChild(box);
  }
  if (isObject(report.truncation) && report.truncation.severe === true) {
    host.appendChild(node('p', 'wf-memory-meta', 'the report says the turn envelope itself was trimmed.'));
  }
}

function memorySectionNode(section) {
  const box = node('div', 'wf-memory-row');
  const id = text(section.id).trim();
  const title = text(section.title).trim() || id || 'section';
  const facts = [];
  if (id && id !== title) facts.push(id);
  if (isNumber(section.priority)) facts.push('priority ' + section.priority);
  if (isNumber(section.included)) facts.push(plural(section.included, 'item'));
  if (isNumber(section.tokens)) facts.push(section.tokens + ' tokens');
  if (isNumber(section.budget)) facts.push('budget ' + section.budget);
  box.appendChild(node('p', 'wf-memory-meta', title + (facts.length ? ' · ' + facts.join(' · ') : '')));
  const items = Array.isArray(section.items) ? section.items.filter(isObject) : [];
  for (const item of items.slice(0, MEMORY_SECTION_LIMIT)) {
    const itemFacts = [];
    if (text(item.memoryId).trim()) itemFacts.push(text(item.memoryId).trim());
    if (text(item.scope).trim()) itemFacts.push(text(item.scope).trim());
    if (text(item.kind).trim()) itemFacts.push(text(item.kind).trim());
    if (isNumber(item.tokens)) itemFacts.push(item.tokens + ' tokens');
    if (isNumber(item.chars)) itemFacts.push(item.chars + ' characters');
    box.appendChild(node('p', 'wf-memory-meta', itemFacts.join(' · ') || 'item'));
    const body = text(item.text).trim();
    if (body) box.appendChild(node('p', 'wf-memory-text', memoryPreview(body)));
  }
  if (!items.length) {
    const ids = Array.isArray(section.memoryIds) ? section.memoryIds.map(text).filter(Boolean) : [];
    box.appendChild(node('p', 'wf-memory-meta', ids.length ? ids.join(', ') : 'no item is listed in this section'));
  } else if (items.length > MEMORY_SECTION_LIMIT) {
    box.appendChild(node('p', 'wf-memory-meta',
      (items.length - MEMORY_SECTION_LIMIT) + ' further items are not listed here'));
  }
  return box;
}

function renderMemoryRecords() {
  const host = el.memoryRecords;
  if (!host) return;
  clear(host);
  if (el.memoryRecordsCount) el.memoryRecordsCount.textContent = Array.isArray(state.memoryRecords) ? String(state.memoryRecords.length) : '';
  const note = memorySectionNote('records');
  if (note) { host.appendChild(note); return; }
  if (!Array.isArray(state.memoryRecords)) { host.appendChild(node('p', 'wf-memory-empty', 'Not read yet.')); return; }
  if (!state.memoryRecords.length) { host.appendChild(node('p', 'wf-memory-empty', 'No remembered record is stored for this dashboard.')); return; }
  let printed = 0;
  for (const scope of memoryGroups(state.memoryRecords, memoryScopeOf)) {
    host.appendChild(node('p', 'wf-memory-scope', scope.key + ' · ' + plural(scope.rows.length, 'record')));
    for (const source of memoryGroups(scope.rows, memorySourceOf)) {
      host.appendChild(node('p', 'wf-memory-meta', 'provenance ' + source.key + ' · ' + plural(source.rows.length, 'record')));
      for (const row of source.rows) {
        if (printed >= MEMORY_SECTION_LIMIT) break;
        printed += 1;
        const box = memoryRowNode(row);
        if (!state.memoryUnavailable) {
          const actions = node('div', 'wf-memory-actions');
          const forget = button('wf-btn ghost', 'Forget');
          forget.disabled = state.memoryBusy || !memoryRowId(row);
          forget.onclick = function () { forgetMemory(row); };
          actions.appendChild(forget);
          box.appendChild(actions);
        }
        host.appendChild(box);
      }
    }
  }
  if (printed < state.memoryRecords.length) {
    host.appendChild(node('p', 'wf-memory-meta', (state.memoryRecords.length - printed) + ' further records are not listed here'));
  }
}

function renderMemoryProposals() {
  const host = el.memoryProposals;
  if (!host) return;
  clear(host);
  if (el.memoryProposalsCount) el.memoryProposalsCount.textContent = Array.isArray(state.memoryProposals) ? String(state.memoryProposals.length) : '';
  const note = memorySectionNote('proposals');
  if (note) { host.appendChild(note); return; }
  if (!Array.isArray(state.memoryProposals)) { host.appendChild(node('p', 'wf-memory-empty', 'Not read yet.')); return; }
  if (!state.memoryProposals.length) { host.appendChild(node('p', 'wf-memory-empty', 'No proposal is waiting for review.')); return; }
  for (const row of state.memoryProposals.slice(0, MEMORY_SECTION_LIMIT)) {
    const box = memoryRowNode(row);
    if (!state.memoryUnavailable) {
      const actions = node('div', 'wf-memory-actions');
      const accept = button('wf-btn', 'Accept');
      accept.disabled = state.memoryBusy || !memoryRowId(row);
      accept.onclick = function () { reviewMemoryProposal(row, 'accept'); };
      const reject = button('wf-btn ghost', 'Reject');
      reject.disabled = state.memoryBusy || !memoryRowId(row);
      reject.onclick = function () { reviewMemoryProposal(row, 'reject'); };
      actions.appendChild(accept);
      actions.appendChild(reject);
      box.appendChild(actions);
    }
    host.appendChild(box);
  }
  if (state.memoryProposals.length > MEMORY_SECTION_LIMIT) {
    host.appendChild(node('p', 'wf-memory-meta',
      (state.memoryProposals.length - MEMORY_SECTION_LIMIT) + ' further proposals are not listed here'));
  }
}

function renderMemoryForgotten() {
  const host = el.memoryForgotten;
  if (!host) return;
  clear(host);
  const total = isNumber(state.memoryForgottenTotal) ? state.memoryForgottenTotal : null;
  if (el.memoryForgottenCount) el.memoryForgottenCount.textContent = total === null ? '' : String(total);
  const note = memorySectionNote('forgotten');
  if (note) { host.appendChild(note); return; }
  if (total === null) { host.appendChild(node('p', 'wf-memory-empty', 'Not read yet.')); return; }
  if (!total) { host.appendChild(node('p', 'wf-memory-empty', 'No record has been forgotten.')); return; }
  /* The ledger keeps every forgotten row and its content, but the bridge
     publishes only this count; a forgotten row's detail is never invented. */
  host.appendChild(node('p', 'wf-memory-meta', plural(total, 'record is', 'records are') + ' forgotten.'));
  host.appendChild(node('p', 'wf-memory-meta',
    'Forgetting keeps the record and its content in the ledger; it only removes the row from what a turn is offered.'));
  host.appendChild(node('p', 'wf-memory-empty',
    'The memory API publishes this count and no forgotten-row list, so no forgotten row is shown here.'));
}

export function renderMemoryForm() {
  if (!el.memoryForm) return;
  const blocked = state.memoryBusy || state.memoryUnavailable || state.authStale || !config.token;
  const drafted = !!(el.memoryContent && String(el.memoryContent.value || '').trim());
  if (el.memoryRemember) el.memoryRemember.disabled = blocked || !drafted;
  if (el.memoryPropose) el.memoryPropose.disabled = blocked || !drafted;
  if (el.memoryContent) el.memoryContent.disabled = blocked;
  if (el.memoryScope) el.memoryScope.disabled = blocked;
  if (el.memorySource) el.memorySource.disabled = blocked;
  if (el.memoryTarget) {
    const parts = [];
    const scope = el.memoryScope ? text(el.memoryScope.value).trim() : '';
    if (scope === 'session_state') parts.push(state.activeId ? 'writes to sessionId ' + text(state.activeId) : 'needs an open conversation');
    else if (scope === 'project_fact') {
      const metaProject = activeMeta();
      const projectId = metaProject ? text(metaProject.projectId).trim() : '';
      parts.push(projectId ? 'writes to projectId ' + projectId + ' (' + projectName(projectId) + ')' : 'needs a conversation attached to a project');
    } else if (scope === 'provider_resume') {
      const provider = memoryProvider();
      parts.push(provider ? 'writes to provider ' + provider : 'needs a provider this conversation reported');
    } else parts.push('every project · no id is sent');
    parts.push('nothing is stored until you press Remember or Propose');
    el.memoryTarget.textContent = parts.join(' · ');
  }
  if (el.memoryFormNote) {
    const notes = [];
    if (state.memoryUnavailable) notes.push('Remember and Propose are disabled: this bridge build answers no memory route to write to.');
    if (state.memoryDraftError) notes.push(state.memoryDraftError);
    notes.push('provenance defaults to ' + MEMORY_DEFAULT_SOURCE + ' when the field is left empty.');
    notes.push('Remember stores the fact now; Propose only queues it for Accept or Reject.');
    el.memoryFormNote.textContent = notes.join(' ');
  }
}

export function renderMemory() {
  if (!memoryReady()) return;
  if (el.memoryRoutes) el.memoryRoutes.textContent = memoryRouteTable();
  if (el.memoryStatus) el.memoryStatus.textContent = memoryStatusText();
  if (el.memory) {
    el.memory.setAttribute('data-wf-memory',
      state.memoryUnavailable ? 'unavailable' : state.memoryBusy ? 'busy' : state.memoryAt ? 'ready' : 'idle');
  }
  renderMemorySent();
  renderMemoryRecords();
  renderMemoryProposals();
  renderMemoryForgotten();
  renderMemoryForm();
}
