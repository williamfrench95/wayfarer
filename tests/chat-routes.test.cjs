'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chatRoutes, resolveRoute } = require('../src/chat/http/routes.cjs');

const ID = '11111111-1111-4111-8111-111111111111';
const routes = chatRoutes({});
const at = path => ({ pathname: `/dashboard/api/chat/${path}` });
const refusal = (method, path) => {
  try { resolveRoute(routes, method, at(path)); return null; }
  catch (error) { return [error.status, error.message]; }
};

test('only GET routes are authorized as reads', () => {
  for (const route of routes) assert.equal(route.auth, route.method === 'GET' ? 'read' : 'write', route.segments.join('/'));
});

test('a path is matched whole and its ids by shape', () => {
  assert.deepEqual(resolveRoute(routes, 'GET', at(`sessions/${ID}`)).params, { sessionId: ID });
  assert.equal(refusal('GET', 'sessions/not-an-id')[0], 404);
  assert.equal(refusal('GET', `sessions/${ID}/turns/extra`)[0], 404);
  assert.equal(refusal('GET', `native-sessions/other/${ID}`)[0], 404);
});

test('a known path with the wrong verb names the verbs it takes', () => {
  assert.deepEqual(refusal('POST', `sessions/${ID}`), [405, 'GET or PATCH required.']);
  assert.deepEqual(refusal('DELETE', 'sessions'), [405, 'GET, POST or PATCH required.']);
});
