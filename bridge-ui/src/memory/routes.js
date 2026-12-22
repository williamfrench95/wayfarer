// Memory inspector requests: the only place its routes are declared.

import { transport } from '../core/api.js';
import { config } from '../core/config.js';
import { MEMORY_ROOT } from '../core/constants.js';
import { el } from '../core/elements.js';
import { errorText } from '../core/errors.js';
import { text } from '../core/format.js';

const MEMORY_GET_ROUTES = {
  records: 'list',
  proposals: 'proposals',
  forgotten: 'snapshot'
};

const MEMORY_POST_VERBS = {
  remember: 'remember',
  propose: 'propose',
  accept: 'accept',
  reject: 'reject',
  forget: 'forget'
};

/* The ledger's own four scopes, in the order the write form offers them. */
export const MEMORY_SCOPES = ['global_preference', 'project_fact', 'session_state', 'provider_resume'];
export const MEMORY_CONTENT_LIMIT = 4000;
export const MEMORY_LIST_LIMIT = 50;
export const MEMORY_SECTION_LIMIT = 40;
export const MEMORY_ITEM_CHARS = 600;

/* The provenance the bridge stores when the field is left empty. A proposal
   keeps it; a direct Remember records the operator as the source. */
export const MEMORY_DEFAULT_SOURCE = 'operator';
export const MEMORY_PROVIDERS = ['codex', 'claude', 'deepseek', 'agy', 'dsh'];

/* A refusal that means "this bridge build has no memory API", as opposed to a
   validation error the operator can fix. Both are reported; only the first
   one marks the whole panel unavailable. */
export const MEMORY_ABSENT_CODES = [
  'memory_unavailable', 'memory_not_configured', 'memory_disabled',
  'not_implemented', 'unsupported_action', 'unknown_action', 'chat_not_found',
  'route_not_found', 'no_memory_api', 'memory_api_missing'
];

/* One optional drawer beside Context: what the last turn was handed, what the
   ledger holds, what waits for review and what was forgotten. It reads when
   it is opened and when Refresh is pressed, and it writes only when the
   operator presses Remember, Propose, Accept, Reject or Forget. No timer, no
   boot call and no turn ever writes a memory from this page. */
export function memoryReady() {
  return !!(el.memory && el.memoryStatus && el.memorySent);
}

export function memoryRoot() {
  return config.memory || MEMORY_ROOT;
}

/* The two route tables above are the whole contract; every request this
   panel makes is built here and nowhere else. */
/* GET routes are one path segment under the ledger root and carry only the
   filters the bridge's memorySearchPlan reads: limit, scope, query and the
   two ids. An action with no segment is addressed at the root. */
function memoryQuery(params) {
  const query = [], extra = params || {};
  for (const key of Object.keys(extra)) {
    const value = extra[key];
    if (value === undefined || value === null || value === '') continue;
    query.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
  }
  return query.join('&');
}

export function memoryGetPath(action, params) {
  const segment = MEMORY_GET_ROUTES[action] || '';
  const path = segment ? memoryRoot() + '/' + segment : memoryRoot();
  const query = memoryQuery(params);
  return query ? path + '?' + query : path;
}

export function memoryPostPath(verb) {
  return memoryRoot() + '/' + encodeURIComponent(MEMORY_POST_VERBS[verb] || verb);
}

/* The exact routes this panel speaks, printed in the drawer so an operator
   can see what a build would have to answer. */
export function memoryRouteTable() {
  const gets = [], posts = [];
  for (const action of Object.keys(MEMORY_GET_ROUTES)) gets.push('/' + MEMORY_GET_ROUTES[action]);
  for (const verb of Object.keys(MEMORY_POST_VERBS)) posts.push('/' + MEMORY_POST_VERBS[verb]);
  return memoryRoot() + ' · GET ' + gets.join(' | ') + ' · POST ' + posts.join(' | ');
}

export function memoryRequest(path, settings) {
  /* The ledger rides the chat API's own prefix, so it is addressed by its
     absolute path; every other rule is the one api() already applies. */
  return transport(path, settings);
}

/* "This build has no memory API" as opposed to a refusal the operator can
   fix. Only the first kind marks the whole panel unavailable. */
export function memoryAbsent(error) {
  if (!error) return '';
  if (error.status === 404 || error.status === 405 || error.status === 501 || error.status === 503) return errorText(error);
  if (MEMORY_ABSENT_CODES.indexOf(text(error.code)) >= 0) return errorText(error);
  return '';
}
