'use strict';
// Trusted native execution policy: normalization of the backend-supplied
// policy object, canonical resolution of edit targets, scoped-edit checks and
// the cache environment that confines package-manager caches to cacheRoots.
// These are policy checks, not an OS sandbox: they do not confine processes or
// interpret arbitrary shell programs.

const path = require('node:path');
const { scopeContains, scopeOverlaps, scopePaths, trustedPolicyFields, trustedWriteRoots } = require('../../shared/execution-scope.cjs');
const { isPlainObject } = require('../../shared/validate.cjs');

// A seam URL or token may never carry a control character (including CR/LF/TAB),
// so a value can never inject a second env line or a hidden instruction.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function absoluteRoot(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && !CONTROL_CHAR_RE.test(value)
    && (path.posix.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value));
}

function normalizeExecutionPolicy(value) {
  if (!isPlainObject(value) || value.profile !== 'native') return null;
  const roots = {};
  for (const key of ['readRoots', 'writeRoots', 'protectedRoots']) {
    const list = key === 'protectedRoots' && value[key] === undefined ? [] : value[key];
    if (!Array.isArray(list) || list.length > 128 || !list.every(absoluteRoot)) return null;
    roots[key] = [...list];
  }
  const trusted = trustedPolicyFields({ ...value, ...roots }, { sandboxOptional: true });
  if (!trusted) return null;
  return Object.freeze({ profile: 'native', ...trusted, ...Object.fromEntries(Object.entries(roots).map(([key, list]) => [key, Object.freeze(list)])) });
}

// Only structured edits consume persistent scope automatically. Scripts named
// "test" are still opaque code: shell tools retain explicit native approval.
function resolvedNativeTarget(target) {
  const paths = scopePaths(target), fs = require('node:fs');
  let ancestor = target;
  const suffix = [];
  try {
    while (!fs.existsSync(ancestor)) {
      const parent = paths.dirname(ancestor);
      if (parent === ancestor) return null;
      suffix.unshift(paths.basename(ancestor)); ancestor = parent;
    }
    return paths.join(fs.realpathSync(ancestor), ...suffix);
  } catch { return null; }
}

function scopedNativeEdit(toolName, input, cwd, policy) {
  const field = ({ Edit: 'file_path', Write: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' })[toolName];
  if (!field || !isPlainObject(input) || typeof input[field] !== 'string' || !input[field]
    || /[\x00-\x1f\x7f]/.test(input[field])) return false;
  const actual = resolvedNativeTarget(scopePaths(cwd).resolve(cwd, input[field]));
  return actual !== null && trustedWriteRoots(policy).some(root => scopeContains(root, actual))
    && !policy.protectedRoots.some(root => scopeOverlaps(root, actual));
}

function trustedCacheEnvironment(policy, base) {
  const root = policy.cacheRoots[0];
  if (!root) return base;
  const actual = resolvedNativeTarget(root);
  if (!actual || !scopeContains(root, actual) || !scopeContains(actual, root)
    || policy.protectedRoots.some(protectedRoot => scopeOverlaps(protectedRoot, actual))) {
    throw new Error('The trusted cache root must resolve to its authorized location.');
  }
  const env = { ...(base || process.env) }, paths = scopePaths(root);
  const overrides = { npm_config_cache: paths.join(root, 'npm'),
    PIP_CACHE_DIR: paths.join(root, 'pip'), UV_CACHE_DIR: paths.join(root, 'uv'), XDG_CACHE_HOME: root };
  // Windows environment names are case-insensitive. Do not leave a differently
  // cased inherited cache variable pointing outside the approved root.
  const keys = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
  for (const key of Object.keys(env)) if (keys.has(key.toLowerCase())) delete env[key];
  return Object.assign(env, overrides);
}

module.exports = {
  absoluteRoot, normalizeExecutionPolicy, resolvedNativeTarget, scopedNativeEdit, trustedCacheEnvironment,
};
