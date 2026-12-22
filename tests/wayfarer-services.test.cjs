'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { resolveInstallation } = require('../src/bridge/wayfarer-boundary.cjs');
const { runServiceWrite, runServiceRead } = require('../src/workspace/cockpit-services.cjs');

function fixture(t, project = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-services-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['install', 'state', 'home', 'Atlas']) fs.mkdirSync(path.join(root, name));
  return resolveInstallation({ installRoot: path.join(root, 'install'), stateRoot: path.join(root, 'state'),
    userHome: path.join(root, 'home'), ...(project ? { projectRoot: path.join(root, 'Atlas') } : {}),
    githubRepositories: ['owner/Atlas'], netlifySiteIds: ['approved-site'] });
}
const merge = { service: 'github', operation: 'pull_request_merge', repository: 'owner/Atlas',
  operationId: '12345678-1234-4123-8123-123456789abc', number: 1, sha: 'a'.repeat(40) };

test('backend service write refuses even with per-action approval before credentials/network', async t => {
  let external = 0;
  const forbidden = () => { external++; throw Error('external call'); };
  const result = await runServiceWrite({ arguments: merge, approved: true, installationContext: fixture(t, false),
    gitCredential: forbidden, httpWrite: forbidden });
  assert.equal(JSON.parse(result.text).error.code, 'service_scope_denied');
  assert.equal(external, 0);
});
test('selected project cannot write another repository or Netlify site', async t => {
  const context = fixture(t);
  let external = 0;
  const forbidden = () => { external++; throw Error('external call'); };
  for (const args of [{ ...merge, repository: 'owner/other' },
    { service: 'netlify', operation: 'build_create', operationId: merge.operationId, siteId: 'other-site' }]) {
    const result = await runServiceWrite({ arguments: args, approved: true, installationContext: context,
      gitCredential: forbidden, readNetlifyToken: forbidden, httpWrite: forbidden });
    assert.equal(JSON.parse(result.text).error.code, 'service_scope_denied');
  }
  assert.equal(external, 0);
});
test('explicitly authorized Atlas repository works and still requires action approval', async t => {
  const context = fixture(t);
  const calls = [];
  const options = { arguments: merge, installationContext: context,
    gitCredential: async () => { calls.push('credential'); return { password: 'fixture-only' }; },
    httpWrite: async request => { calls.push(request.path); return { status: 200, body: JSON.stringify({ merged: true, sha: merge.sha }) }; } };
  assert.equal(JSON.parse((await runServiceWrite(options)).text).error.code, 'approval_required');
  assert.deepEqual(calls, []);
  const result = await runServiceWrite({ ...options, approved: true });
  assert.notEqual(result.isError, true, result.text);
  assert.equal(result.status, 200);
  assert.deepEqual(calls, ['credential', '/repos/owner/Atlas/pulls/1/merge']);
});
test('scoped read refuses another repository before network', async t => {
  let external = 0;
  const forbidden = () => { external++; throw Error('external call'); };
  const result = await runServiceRead({ installationContext: fixture(t),
    arguments: { service: 'github', operation: 'repo', repository: 'owner/other' },
    gitCredential: forbidden, httpGet: forbidden });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'service_scope_denied');
  assert.equal(external, 0);
});
