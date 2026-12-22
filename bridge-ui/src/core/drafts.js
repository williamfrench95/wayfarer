// Unsent composer text, kept per conversation in this browser.

import { DRAFT_COUNT_LIMIT, DRAFT_LIMIT, KEY_DRAFTS } from './constants.js';
import { isNumber, isObject } from './format.js';
import { state } from './state.js';
import { recall, store } from './storage.js';

const drafts = (function () {
  let value = {};
  try {
    const raw = recall(KEY_DRAFTS);
    const parsed = raw ? JSON.parse(raw) : null;
    if (isObject(parsed)) {
      for (const key of Object.keys(parsed)) {
        const entry = parsed[key];
        const body = isObject(entry) ? entry.text : entry;
        if (typeof body === 'string' && body) value[key] = { text: body.slice(0, DRAFT_LIMIT), at: isObject(entry) && isNumber(entry.at) ? entry.at : Date.now() };
      }
    }
  } catch (error) { value = {}; }
  return value;
})();

function persistDrafts() {
  try {
    const keys = Object.keys(drafts);
    if (keys.length > DRAFT_COUNT_LIMIT) {
      keys.sort(function (a, b) { return (drafts[a].at || 0) - (drafts[b].at || 0); });
      while (keys.length > DRAFT_COUNT_LIMIT) delete drafts[keys.shift()];
    }
    store(KEY_DRAFTS, JSON.stringify(drafts));
  } catch (error) { /* a failing store must never break composing */ }
}

function draftKey(id) { return id ? String(id) : 'new'; }

export function getDraft(id) {
  const entry = drafts[draftKey(id)];
  return entry && typeof entry.text === 'string' ? entry.text : '';
}

/* The in-memory draft map is the association of text with a conversation: it
   is updated synchronously with the exact id the text was typed under, before
   anything can switch the composer. persisting it to storage is a separate,
   debounced step. */
export function rememberDraft(id, value) {
  const key = draftKey(id);
  const body = String(value || '').slice(0, DRAFT_LIMIT);
  if (!body) delete drafts[key];
  else drafts[key] = { text: body, at: Date.now() };
}

export function persistDraftsSoon() {
  clearTimeout(state.draftTimer);
  state.draftTimer = setTimeout(persistDrafts, 180);
}

export function setDraft(id, value) {
  rememberDraft(id, value);
  persistDrafts();
}
