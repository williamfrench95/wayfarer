// Which conversations the rail shows, and in what order.

import { text, titleOf } from '../core/format.js';
import { findSession, subagentParentId } from '../core/session-view.js';
import { state } from '../core/state.js';

export function sessionMatches(session) {
  const needle = state.query.trim().toLowerCase();
  return !needle || (titleOf(session) + ' ' + text(session.id)).toLowerCase().indexOf(needle) >= 0;
}

export function sessionTree() {
  const byId = new Map(state.sessions.map(function (session) { return [session.id, session]; }));
  const children = new Map(), roots = [], detached = [];
  for (const session of state.sessions) {
    if (session.relation !== 'subagent') { roots.push(session); continue; }
    const parentId = subagentParentId(session), seen = new Set([session.id]);
    let cursor = session;
    let linked = !!parentId && byId.has(parentId);
    while (linked && subagentParentId(cursor)) {
      const nextId = subagentParentId(cursor);
      if (seen.has(nextId) || !byId.has(nextId)) { linked = false; break; }
      seen.add(nextId); cursor = byId.get(nextId);
    }
    if (!linked || cursor.relation === 'subagent') { detached.push(session); continue; }
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(session);
  }
  function matches(session) {
    return sessionMatches(session) || (children.get(session.id) || []).some(matches);
  }
  return { roots: roots, detached: detached, children: children, matches: matches };
}

export function visibleSessions(tree, archived) {
  return tree.roots.filter(function (session) {
    return !!session.archived === !!archived
      && (!state.activeProject || session.projectId === state.activeProject) && tree.matches(session);
  });
}

export function expandSessionAncestors(session) {
  const seen = new Set();
  while (session) {
    const parentId = subagentParentId(session);
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId); state.expandedSessions[parentId] = true; session = findSession(parentId);
  }
}
