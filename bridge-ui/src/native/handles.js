// Identifiers of the provider's own local sessions.

import { isObject, text } from '../core/format.js';

/* The bridge records the provider's own conversation id beside the dashboard
   session. Everything here is shown exactly as reported: no URL is invented,
   nothing is launched by a render, and a shell line is offered only for an id
   that cannot smuggle a flag into the copied text. */
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALNUM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

const RESUME_COMMAND = {
  codex: function (id) { return 'codex resume ' + id; },
  claude: function (id) { return 'claude --resume ' + id; }
};

/* Only the Codex thread link is verified; other providers get their CLI
   resume line and never a desktop URL that would be a guess. */
const DEEP_LINK = {
  codex: function (id) { return 'codex://threads/' + id; }
};

export function safeNativeId(value) {
  const id = text(value).trim();
  return UUID_ID.test(id) || ALNUM_ID.test(id) ? id : '';
}

export function resumeCommand(provider, id) {
  const make = RESUME_COMMAND[text(provider).toLowerCase()];
  const safe = safeNativeId(id);
  return make && safe ? make(safe) : '';
}

export function deepLink(provider, id) {
  const make = DEEP_LINK[text(provider).toLowerCase()];
  const safe = safeNativeId(id);
  return make && safe ? make(safe) : '';
}

export function normaliseNativeSessions(value) {
  let raw = [];
  if (Array.isArray(value)) raw = value.slice(0, 12);
  else if (isObject(value)) raw = Object.keys(value).slice(0, 12).map(function (provider) {
    const entry = value[provider];
    if (isObject(entry)) {
      const copy = { provider: provider };
      for (const key in entry) copy[key] = entry[key];
      return copy;
    }
    return { provider: provider, id: entry };
  });
  return raw.filter(isObject);
}
