'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalScopeRoot, scopeContains, scopeOverlaps, trustedPolicyFields, trustedWriteRoots,
} = require('../src/shared/execution-scope.cjs');

const CLAUDE = { sandboxOptional: true };
const CODEX = { sandboxOptional: false };
const policy = overrides => ({
  trustedProject: true, workspaceId: 'ws-1', revision: '0123456789abcdef',
  readRoots: ['C:\\work'], writeRoots: ['C:\\work\\app'], protectedRoots: ['C:\\live'], ...overrides,
});

test('a root has one canonical spelling', () => {
  for (const root of ['C:\\', 'C:\\work', 'C:/work', '\\\\server\\share\\work', '/', '/srv/work']) {
    assert.equal(canonicalScopeRoot(root), true, root);
  }
  for (const root of [undefined, '', 'work', 'C:work', '\\\\server', 'C:\\work\\', 'C:\\work\\..\\live', 'C:\\work\\*',
    'C:\\work:stream', 'C:\\work.', 'C:\\work \\app', '/srv/../etc', '/srv/', '/srv/\u0000', '/' + 'x'.repeat(5000)]) {
    assert.equal(canonicalScopeRoot(root), false, String(root).slice(0, 40));
  }
});

test('containment follows path segments, not string prefixes', () => {
  assert.equal(scopeContains('C:\\work', 'C:\\work'), true);
  assert.equal(scopeContains('C:\\work', 'c:\\WORK\\app'), true);
  assert.equal(scopeContains('C:\\work', 'C:\\workspace'), false);
  assert.equal(scopeContains('C:\\work', 'D:\\work'), false);
  assert.equal(scopeContains('/srv', '/srv/..data'), true);
  assert.equal(scopeContains('/srv', '/etc'), false);
  assert.equal(scopeContains('/srv', 'C:\\srv'), false);
  assert.equal(scopeOverlaps('C:\\work\\app', 'C:\\work'), true);
});

test('the native sandbox flag reaches only the adapter that can act on it', () => {
  assert.equal(trustedPolicyFields(policy({ requireNativeSandbox: true }), CLAUDE).requireNativeSandbox, true);
  assert.equal(trustedPolicyFields(policy(), CLAUDE).requireNativeSandbox, false);
  assert.equal('requireNativeSandbox' in trustedPolicyFields(policy({ requireNativeSandbox: true }), CODEX), false);
  for (const adapter of [CLAUDE, CODEX]) {
    assert.equal(trustedPolicyFields(policy({ requireNativeSandbox: 'yes' }), adapter), null);
  }
});

test('a policy that does not opt in grants nothing, and a malformed one is refused', () => {
  assert.deepEqual(trustedPolicyFields(policy({ trustedProject: undefined }), CLAUDE), {});
  for (const bad of [{ trustedProject: 'yes' }, { workspaceId: ' ' }, { workspaceId: undefined }, { revision: 'short' },
    { networkAccess: 1 }, { gitRoots: 'C:\\git' }, { gitRoots: new Array(1) }, { cacheRoots: new Array(129).fill('C:\\c') },
    { writeRoots: ['C:\\work\\..'] }]) {
    assert.equal(trustedPolicyFields(policy(bad), CLAUDE), null, JSON.stringify(bad));
  }
});

test('no grant may overlap a protected root in either direction', () => {
  for (const key of ['writeRoots', 'gitRoots', 'cacheRoots']) {
    assert.equal(trustedPolicyFields(policy({ [key]: ['C:\\live\\inner'] }), CODEX), null, key);
    assert.equal(trustedPolicyFields(policy({ [key]: ['C:\\'] }), CODEX), null, key);
  }
});

test('write roots are merged without duplicates', () => {
  assert.deepEqual(trustedWriteRoots({ writeRoots: ['/a'], gitRoots: ['/g', '/a'], cacheRoots: ['/c'] }), ['/a', '/g', '/c']);
  assert.deepEqual(trustedWriteRoots({ writeRoots: ['/a'] }), ['/a']);
});
