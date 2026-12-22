// Loads and changes memory. Nothing here runs without a press.

import { el } from '../core/elements.js';
import { errorText, isAuthError } from '../core/errors.js';
import { isNumber, isObject, text } from '../core/format.js';
import { renderMemory, renderMemoryForm } from '../core/repaint.js';
import { activeMeta } from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale } from '../core/status.js';
import { memoryPayloadGap, memoryProblem, memoryRowId, memoryRows, memorySentReport } from './model.js';
import {
  MEMORY_CONTENT_LIMIT, MEMORY_DEFAULT_SOURCE, MEMORY_LIST_LIMIT, MEMORY_PROVIDERS, MEMORY_SCOPES,
  memoryAbsent, memoryGetPath, memoryPostPath, memoryReady, memoryRequest
} from './routes.js';

/* One read of the ledger's three GET routes, plus the turn report the bridge
   publishes on the open conversation. A route this build does not answer is
   reported per section and, when every route is missing, as one honest
   unavailable state instead of empty lists that would read as an empty
   store. Nothing here writes and nothing here invents a route. */
export async function loadMemory(options) {
  const settings = options || {};
  if (!memoryReady()) return;
  state.memorySeq += 1;
  const seq = state.memorySeq;
  state.memoryBusy = true;
  if (!settings.keepError) state.memoryError = '';
  if (settings.clearNotice) state.memoryNotice = '';
  state.memoryDraftError = '';
  state.memoryGap = {};
  state.memoryIssue = {};
  state.memoryUnavailable = false;
  renderMemory();
  /* "Sent this turn" is not a memory route: the bridge attaches the
     compiled-memory report to the conversation's activeTurn, and it is only
     present while that turn exists. Read it from the open conversation. */
  state.memorySent = {
    at: Date.now(),
    sessionId: state.activeId ? text(state.activeId) : null,
    report: memorySentReport(state.turn && state.turn.memory ? state.turn.memory : null)
  };
  const jobs = [
    { key: 'records', path: memoryGetPath('records', { limit: MEMORY_LIST_LIMIT }) },
    { key: 'proposals', path: memoryGetPath('proposals', { status: 'pending', limit: MEMORY_LIST_LIMIT }) },
    /* /snapshot is the only route that reports forgotten records: as a count. */
    { key: 'forgotten', path: memoryGetPath('forgotten') }
  ];
  const answers = await Promise.all(jobs.map(function (job) {
    return memoryRequest(job.path, { method: 'GET' }).then(
      function (payload) { return { key: job.key, path: job.path, payload: payload }; },
      function (error) { return { key: job.key, path: job.path, error: error }; }
    );
  }));
  if (seq !== state.memorySeq || !memoryReady()) return;
  const gaps = {};
  const issues = {};
  let stale = false;
  for (const answer of answers) {
    const gap = memoryPayloadGap(answer.payload) || memoryAbsent(answer.error);
    if (gap) {
      gaps[answer.key] = gap + ' · ' + answer.path;
      continue;
    }
    const problem = memoryProblem(answer.payload, answer.error);
    if (problem) {
      issues[answer.key] = problem + ' · ' + answer.path;
      if (isAuthError(answer.error)) stale = true;
      continue;
    }
    if (answer.key === 'records') {
      state.memoryRecords = memoryRows(answer.payload, ['memories', 'records', 'items', 'rows']);
    } else if (answer.key === 'proposals') {
      state.memoryProposals = memoryRows(answer.payload, ['proposals', 'items', 'rows']);
    } else {
      const snapshot = isObject(answer.payload) && isObject(answer.payload.snapshot) ? answer.payload.snapshot : null;
      const memoryState = snapshot && isObject(snapshot.memory) ? snapshot.memory : null;
      state.memoryForgottenTotal = memoryState && isNumber(memoryState.forgotten) ? memoryState.forgotten : 0;
    }
  }
  state.memoryGap = gaps;
  state.memoryIssue = issues;
  state.memoryAt = Date.now();
  state.memoryUnavailable = Object.keys(gaps).length === jobs.length;
  state.memoryBusy = false;
  if (stale) markAuthStale();
  renderMemory();
}

/* One write. It always reports what actually happened: the notice names the
   new id when the bridge reported one, and a failure says that nothing was
   written and where. */
async function memoryWrite(verb, body, message) {
  if (!memoryReady() || state.memoryBusy || state.memoryUnavailable) return false;
  state.memoryBusy = true;
  state.memoryError = '';
  state.memoryNotice = '';
  state.memoryDraftError = '';
  renderMemory();
  const route = memoryPostPath(verb);
  let written = '';
  let ok = false;
  try {
    const out = await memoryRequest(route, { method: 'POST', body: body });
    const gap = memoryPayloadGap(out);
    const problem = gap ? '' : memoryProblem(out, null);
    if (gap) {
      state.memoryUnavailable = true;
      state.memoryError = 'Nothing was written · ' + gap + ' · POST ' + route;
    } else if (problem) {
      state.memoryError = 'Nothing was written · ' + problem + ' · POST ' + route;
    } else {
      ok = true;
      written = memoryWrittenId(out);
    }
  } catch (error) {
    const absent = memoryAbsent(error);
    if (absent) {
      state.memoryUnavailable = true;
      state.memoryError = 'Nothing was written · ' + absent + ' · POST ' + route;
    } else {
      state.memoryError = 'Nothing was written · ' + errorText(error) + ' · POST ' + route;
      if (isAuthError(error)) markAuthStale();
    }
  }
  state.memoryBusy = false;
  if (ok) state.memoryNotice = message + (written ? ' · ' + written : '');
  if (state.memoryUnavailable) renderMemory();
  else await loadMemory({ keepError: true });
  return ok;
}

function memoryWrittenId(payload) {
  if (!isObject(payload)) return '';
  /* The bridge reports the new id both at the top level (remember/forget) and
     on the created record; a review reports it on the proposal. */
  const direct = text(payload.memoryId).trim();
  if (direct) return direct;
  for (const key of ['memory', 'record', 'row', 'proposal']) {
    const id = memoryRowId(payload[key]);
    if (id) return id;
  }
  return '';
}

/* The provider the open conversation actually used: the active turn's own
   provider when it reports one, else the newest message that carries one.
   Only a provider_resume write needs it, and only a reported one is sent. */
export function memoryProvider() {
  if (isObject(state.turn) && text(state.turn.provider).trim()) return text(state.turn.provider).trim();
  const list = state.session && Array.isArray(state.session.messages) ? state.session.messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (isObject(list[i]) && text(list[i].provider).trim()) return text(list[i].provider).trim();
  }
  return '';
}

function memoryDraftBody(raw) {
  const content = String(raw === undefined || raw === null ? '' : raw);
  if (!content.trim()) return { error: 'Write the fact first: nothing is sent while the content field is empty.' };
  if (content.length > MEMORY_CONTENT_LIMIT) {
    return { error: 'The ledger stores at most ' + MEMORY_CONTENT_LIMIT + ' characters; this draft is ' + content.length + '.' };
  }
  const scope = el.memoryScope ? text(el.memoryScope.value).trim() : '';
  if (MEMORY_SCOPES.indexOf(scope) < 0) return { error: 'Choose one of the four ledger scopes.' };
  const body = { scope: scope, content: content };
  body.source = (el.memorySource ? text(el.memorySource.value).trim() : '') || MEMORY_DEFAULT_SOURCE;
  /* The bridge validates each id against its own registry and requires only
     the one its scope names, so exactly that one travels: an id the scope
     does not use could only turn a valid write into a refusal. */
  const sessionId = state.activeId ? text(state.activeId).trim() : '';
  const meta = activeMeta();
  const projectId = meta ? text(meta.projectId).trim() : '';
  if (scope === 'session_state') {
    if (!sessionId) return { error: 'Session state needs an open conversation; open one first.' };
    body.sessionId = sessionId;
  } else if (scope === 'project_fact') {
    if (!projectId) return { error: 'A project fact needs a project; this conversation reports none.' };
    body.projectId = projectId;
  } else if (scope === 'provider_resume') {
    const provider = memoryProvider();
    if (!provider) return { error: 'A provider resume point needs the provider this conversation used; none is reported yet.' };
    if (MEMORY_PROVIDERS.indexOf(provider) < 0) return { error: 'The reported provider ' + provider + ' is not one the ledger scopes.' };
    body.provider = provider;
  }
  return { body: body };
}

export async function submitMemory(verb) {
  if (!memoryReady()) return;
  const drafted = memoryDraftBody(el.memoryContent ? el.memoryContent.value : '');
  if (drafted.error) {
    state.memoryDraftError = drafted.error;
    renderMemoryForm();
    return;
  }
  const body = Object.assign({}, drafted.body, {
    /* A direct Remember is the operator's own statement; a proposal is a
       candidate that waits for review, and is never confirmed by itself. */
    userConfirmed: verb === 'remember'
  });
  const ok = await memoryWrite(verb, body, verb === 'remember'
    ? 'Remembered · ' + body.scope
    : 'Proposed · ' + body.scope + ' · it waits for review');
  if (ok && verb === 'remember') {
    if (el.memoryContent) el.memoryContent.value = '';
    renderMemoryForm();
  }
}

export function reviewMemoryProposal(row, verb) {
  const id = memoryRowId(row);
  if (!id) return;
  const message = verb === 'accept'
    ? 'Accepted the proposal · the record is stored'
    : 'Rejected the proposal · it stays in the audit';
  /* The bridge keys a review by memoryId (the proposal id it published) and
     records the reviewer itself; nothing else is sent. */
  memoryWrite(verb, { memoryId: id }, message);
}

export function forgetMemory(row) {
  const id = memoryRowId(row);
  if (!id) return;
  const question = 'Forget ' + id + '? The record and its content stay in the ledger as forgotten; it is removed from what a turn is offered.';
  if (typeof window.confirm === 'function' && !window.confirm(question)) return;
  memoryWrite('forget', { memoryId: id, reason: 'forgotten from the dashboard' }, 'Forgot ' + id);
}
