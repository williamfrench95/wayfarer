// Reads the current conversation out of the state: its row, turn, project and native session.

import { normaliseNativeSessions, safeNativeId } from '../native/handles.js';
import { MESSAGE_RENDER_LIMIT } from './constants.js';
import { isNumber, isObject, text } from './format.js';
import { state } from './state.js';

export function turnStart(turn) {
  if (!isObject(turn)) return null;
  const times = [];
  if (isNumber(turn.startedAt)) times.push(turn.startedAt);
  for (const entry of Array.isArray(turn.trajectory) ? turn.trajectory : []) {
    if (isObject(entry) && isNumber(entry.startedAt)) times.push(entry.startedAt);
  }
  return times.length ? Math.min.apply(null, times) : null;
}

export function messages() {
  const list = state.session && Array.isArray(state.session.messages) ? state.session.messages.filter(isObject) : [];
  return list.length > MESSAGE_RENDER_LIMIT ? list.slice(-MESSAGE_RENDER_LIMIT) : list;
}

export function turnWaiting(turn) {
  if (!isObject(turn)) return false;
  if (turn.waitingForUser === true) return true;
  return text(turn.status).toLowerCase() === 'waiting_for_user';
}

export function findSession(id) {
  for (const session of state.sessions) if (session && session.id === id) return session;
  return null;
}

export function activeMeta() { return state.session || findSession(state.activeId) || null; }

export function projectName(id) {
  if (!id) return '';
  for (const project of state.projects) if (project && project.id === id) return text(project.name || project.title || project.id);
  return text(id);
}

export function nativeMeta() { return activeMeta() || {}; }

export function nativeSessions() { return normaliseNativeSessions(nativeMeta().nativeSessions); }

export function nativeControl() { return text(nativeMeta().nativeControl).toLowerCase(); }

export function externalControl() { return nativeControl() === 'external'; }

export function nativeEntryProvider(entry) { return text(entry.provider || entry.host || entry.kind).toLowerCase(); }

export function nativeEntryReported(entry) { return text(entry.id || entry.sessionId || entry.nativeId || entry.uuid); }

export function nativeEntryId(entry) { return safeNativeId(nativeEntryReported(entry)); }

export function hasNativeHandle(provider, id) {
  return nativeSessions().some(function (entry) {
    return nativeEntryProvider(entry) === provider && nativeEntryId(entry) === id;
  });
}

export function isSubagentSession() {
  const meta = isObject(state.session) ? state.session : activeMeta();
  if (!isObject(meta)) return false;
  return text(meta.relation).toLowerCase() === 'subagent';
}

// Only explicit subagent relations are nested. A user-created branch is an independent chat.
export function subagentParentId(session) {
  return session && session.relation === 'subagent' ? text(session.parentSessionId).trim() : '';
}
