'use strict';

const { ChatError } = require('../core/errors.cjs');
const { PREFIX } = require('../core/limits.cjs');
const { isUuid } = require('../core/values.cjs');

const READ = 'read';
const WRITE = 'write';

/**
 * Every dashboard route: method, path below PREFIX, authorization level, handler. A handler takes
 * `{ url, params, planningPort, json() }` and returns `{ status, body }`.
 */
function chatRoutes({ projects, sessions, turns, nativeSessions, memory }) {
  return [
    ['GET', 'projects', READ, () => projects.list()],
    ['POST', 'projects', WRITE, request => projects.create(request)],
    ['GET', 'projects/:projectId/access', READ, request => projects.readAccess(request)],
    ['POST', 'projects/:projectId/access', WRITE, request => projects.saveAccess(request)],
    ['GET', 'projects/:projectId/workspaces', READ, request => projects.readAccess(request)],
    ['POST', 'projects/:projectId/workspaces', WRITE, request => projects.provisionWorkspace(request)],

    ['GET', 'sessions', READ, () => sessions.list()],
    ['POST', 'sessions', WRITE, request => sessions.create(request)],
    ['GET', 'sessions/:sessionId', READ, request => sessions.detail(request)],
    ['PATCH', 'sessions/:sessionId', WRITE, request => sessions.patch(request)],
    ['POST', 'sessions/:sessionId/clear', WRITE, request => sessions.clear(request)],
    ['POST', 'sessions/:sessionId/branch', WRITE, request => sessions.branch(request)],
    ['GET', 'sessions/:sessionId/children', READ, request => sessions.children(request)],

    ['POST', 'sessions/:sessionId/children', WRITE, request => turns.startChild(request)],
    ['POST', 'sessions/:sessionId/turns', WRITE, request => turns.start(request)],
    ['POST', 'sessions/:sessionId/steer', WRITE, request => turns.steer(request)],
    ['POST', 'sessions/:sessionId/cancel', WRITE, request => turns.cancel(request)],
    ['POST', 'sessions/:sessionId/interactions/:interactionId', WRITE, request => turns.answerInteraction(request)],
    ['POST', 'sessions/:sessionId/handoff', WRITE, request => turns.handoff(request)],
    ['POST', 'sessions/:sessionId/reclaim', WRITE, request => turns.reclaim(request)],
    ['POST', 'sessions/:sessionId/relay', WRITE, request => turns.relay(request)],
    ['GET', 'sessions/:sessionId/inbox', READ, request => turns.inbox(request)],

    ['GET', 'native-sessions', READ, request => nativeSessions.list(request)],
    ['GET', 'native-sessions/:nativeProvider/:nativeId', READ, request => nativeSessions.read(request)],

    ['GET', 'memory', READ, () => memory.snapshot()],
    ['GET', 'memory/snapshot', READ, () => memory.snapshot()],
    ['GET', 'memory/list', READ, request => memory.list(request)],
    ['GET', 'memory/search', READ, request => memory.search(request)],
    ['GET', 'memory/proposals', READ, request => memory.proposals(request)],
    ['POST', 'memory/remember', WRITE, request => memory.remember(request)],
    ['POST', 'memory/propose', WRITE, request => memory.propose(request)],
    ['POST', 'memory/accept', WRITE, request => memory.accept(request)],
    ['POST', 'memory/reject', WRITE, request => memory.reject(request)],
    ['POST', 'memory/forget', WRITE, request => memory.forget(request)],
  ].map(([method, path, auth, handle]) => ({ method, segments: path.split('/'), auth, handle }));
}

/** A parameter only matches its own closed shape, so an arbitrary segment is never an id. */
const PARAMETERS = { projectId: isUuid, sessionId: isUuid, interactionId: isUuid, nativeId: isUuid,
  nativeProvider: value => value === 'codex' || value === 'claude' };

function matchPath(segments, parts) {
  if (segments.length !== parts.length) return null;
  const params = {};
  for (const [index, segment] of segments.entries()) {
    const part = parts[index];
    if (!segment.startsWith(':')) {
      if (segment !== part) return null;
      continue;
    }
    const name = segment.slice(1);
    if (!PARAMETERS[name](part)) return null;
    params[name] = part;
  }
  return params;
}

/** The one route for a request, or the coded refusal (404, 405) that says why there is none. */
function resolveRoute(routes, rawMethod, url) {
  if (typeof url?.pathname !== 'string' || !url.pathname.startsWith(`${PREFIX}/`)) {
    throw new ChatError(404, 'chat_not_found', 'Chat endpoint not found.');
  }
  const method = String(rawMethod || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PATCH'].includes(method)) {
    throw new ChatError(405, 'method_not_allowed', 'GET, POST or PATCH required.');
  }
  const parts = url.pathname.slice(PREFIX.length + 1).split('/').filter(Boolean);
  const matches = routes.flatMap(route => {
    const params = matchPath(route.segments, parts);
    return params ? [{ route, params }] : [];
  });
  if (!matches.length) throw new ChatError(404, 'chat_not_found', 'Chat endpoint not found.');
  const match = matches.find(({ route }) => route.method === method);
  if (!match) throw new ChatError(405, 'method_not_allowed', `${matches.map(({ route }) => route.method).join(' or ')} required.`);
  return match;
}

module.exports = { chatRoutes, resolveRoute };
