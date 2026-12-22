// Normalizes and groups the read-only native history catalog.

import { NATIVE_PROVIDERS } from '../core/constants.js';
import { errorText } from '../core/errors.js';
import { isNumber, isObject, text } from '../core/format.js';
import { state } from '../core/state.js';

/* The bridge lists the Codex and Claude sessions it found on this computer and
   answers one transcript for a session it names. This rail shows the backend
   title verbatim, groups strictly by the project metadata the bridge reported
   (project.source === 'working-directory' means a directory grouping on the
   dashboard side, never a claim that the native app's own project list was
   read), and renders the transcript with the same formatter the conversation
   thread uses. Nothing here writes to a native session, submits a turn, or
   invents a deep link. */
export function nativeProviderValue(value) {
  const id = text(value).toLowerCase();
  return NATIVE_PROVIDERS.indexOf(id) >= 0 ? id : 'codex';
}

export function nativeProviderTitle(provider) {
  return nativeProviderValue(provider) === 'claude' ? 'Claude' : 'Codex';
}

export function nativeNormaliseProject(value) {
  const raw = isObject(value) ? value : {};
  return {
    id: text(raw.id || raw.projectId || raw.slug),
    name: text(raw.name || raw.title),
    path: text(raw.path || raw.cwd || raw.directory),
    source: text(raw.source).toLowerCase()
  };
}

export function nativeNormaliseSession(entry) {
  const raw = isObject(entry) ? entry : {};
  const id = text(raw.id || raw.sessionId);
  if (!id) return null;
  return {
    id: id,
    provider: nativeProviderValue(raw.provider || state.nativeProvider),
    title: text(raw.title || raw.name).trim(),
    project: nativeNormaliseProject(raw.project),
    updatedAt: isNumber(raw.updatedAt) ? raw.updatedAt : null,
    status: text(raw.status).trim(),
    linkedSessionId: text(raw.linkedSessionId).trim() || null
  };
}

export function nativeSessionKey(entry) { return entry.provider + ':' + entry.id; }

function nativeProjectKey(entry) {
  /* The bridge's own project id wins, then its name, then the working
     directory it reported for the session. Grouping on the path keeps the
     sessions that share one reported directory together even when the bridge
     never named that project. */
  return (entry.project && (entry.project.id || entry.project.name || entry.project.path)) || '';
}

export function nativeGroupNote() {
  return 'Grouped by the working directory the bridge reported. That is a directory grouping on this page, not a sync of any native app project list.';
}

export function nativeSelectedRef() {
  if (!state.nativeDetailProvider || !state.nativeDetailId) return '';
  return nativeProviderValue(state.nativeDetailProvider) + ':' + text(state.nativeDetailId);
}

export function nativeGroups() {
  const groups = [];
  const byKey = {};
  for (const entry of state.nativeSessions) {
    const key = nativeProjectKey(entry);
    if (!Object.prototype.hasOwnProperty.call(byKey, key)) {
      byKey[key] = { key: key, project: entry.project, sessions: [] };
      groups.push(byKey[key]);
    }
    byKey[key].sessions.push(entry);
  }
  return groups;
}

export function nativeListErrorText(error) {
  if (error && (error.status === 404 || error.status === 405)) return 'This bridge build does not expose the native session route yet.';
  if (error && error.status === 503) return 'The bridge cannot read native sessions right now.';
  return 'Native sessions unavailable · ' + errorText(error);
}

export function nativeDetailErrorText(error) {
  if (error && (error.status === 404 || error.status === 405)) return 'This bridge build does not expose that native session.';
  return 'Could not read this native session · ' + errorText(error);
}

export function mergeNativeSessions(list) {
  const seen = {};
  for (const entry of state.nativeSessions) seen[nativeSessionKey(entry)] = true;
  for (const next of list) {
    const key = nativeSessionKey(next);
    if (seen[key]) continue;
    seen[key] = true;
    state.nativeSessions.push(next);
  }
}
