'use strict';
// NATIVE TOP-LEVEL OPT-IN. Only the trusted backend may supply executionPolicy
// {profile:'native', readRoots:string[], writeRoots:string[], protectedRoots?:string[]}. Never copy this
// option from HTTP/model input; the backend verifies isolation and ownership.
// Native Plan uses readOnly; Build uses workspaceWrite and native human approval
// responses. The installed SandboxPolicy has no readRoots field: readRoots are
// task context, not an enforced read allowlist. cwd alone is not a sandbox.
// Configured integrations and native tools are preserved for this profile;
// their own authorization controls still apply outside the shell sandbox.
// Without the option, the following LEGACY behavior is preserved.
const path = require('node:path');
const {
  canonicalScopeRoot, scopeContains, trustedPolicyFields, trustedWriteRoots,
} = require('../../shared/execution-scope.cjs');
const { isObject } = require('../../shared/validate.cjs');

// Pure shape validation: no filesystem discovery and no ambient config reads.
// The backend owns realpath/worktree verification (including symlinks). Copy the
// arrays so a caller cannot change the policy while a UI interaction is pending.

function validExecutionPolicy(value) {
  if (!isObject(value) || value.profile !== 'native') return null;
  const validRoot = root => typeof root === 'string' && root.length > 0
    && root.length <= 4096 && !/[\x00-\x1f]/.test(root)
    && (/^[A-Za-z]:[\\/]/.test(root) || path.posix.isAbsolute(root) || (value.trustedProject === true && /^\\\\[^\\]+\\[^\\]+/.test(root)));
  value = { ...value, protectedRoots: value.protectedRoots === undefined ? [] : value.protectedRoots };
  for (const key of ['readRoots', 'writeRoots', 'protectedRoots']) {
    if (!Array.isArray(value[key]) || value[key].length > 128 || !value[key].every(validRoot)) return null;
  }
  const trusted = trustedPolicyFields(value, { sandboxOptional: false });
  if (!trusted) return null;
  return Object.freeze({ ...trusted, profile: 'native', readRoots: Object.freeze([...value.readRoots]),
    writeRoots: Object.freeze([...value.writeRoots]), protectedRoots: Object.freeze([...value.protectedRoots]) });
}

function nativePolicyError(value, worktree, mode, planningTools) {
  const policy = validExecutionPolicy(value);
  if (!policy) return 'executionPolicy must be native with absolute readRoots, writeRoots and optional protectedRoots arrays';
  if (!validExecutionPolicy({ ...policy, readRoots: [worktree] })) {
    return 'executionPolicy requires an explicit absolute selected worktree';
  }
  if (planningTools?.mode === 'review') return 'executionPolicy native is only for top-level sessions';
  const paths = /^[A-Za-z]:[\\/]/.test(worktree) ? path.win32 : path.posix;
  const within = root => {
    const relative = paths.relative(worktree, root);
    return relative === '' || (!relative.startsWith('..' + paths.sep) && relative !== '..' && !paths.isAbsolute(relative));
  };
  if (policy.trustedProject && !canonicalScopeRoot(worktree)) return 'executionPolicy worktree must be canonical';
  if (!policy.trustedProject && policy.writeRoots.some(root => !within(root))) {
    return 'executionPolicy writeRoots must stay within the selected isolated worktree';
  }
  // workspaceWrite includes cwd implicitly. Do not pretend a subdirectory-only
  // list narrows that grant; require the backend to authorize the worktree itself.
  if (mode === 'build' && !(policy.trustedProject ? trustedWriteRoots(policy).some(root => scopeContains(root, worktree))
    : policy.writeRoots.some(root => paths.relative(worktree, root) === ''))) {
    return 'executionPolicy Build writeRoots must include the selected worktree';
  }
  return null;
}

module.exports = {
  validExecutionPolicy,
  nativePolicyError,
};
