'use strict';

// Path containment and validation of the trusted execution policy both native adapters enforce.
// Everything here is lexical. The backend resolves symlinks and ownership before it issues a policy,
// so these functions preserve the exact spelling of each grant and never touch the filesystem.
const path = require('node:path');

const PATH_LIMIT = 4096;
const ROOTS_LIMIT = 128;
const LABEL_LIMIT = 256;
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;
const WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/;
const REVISION = /^[a-f0-9]{16}$/i;

/** The path flavour a grant was written in, so a policy is judged the same way on any host. */
function scopePaths(value) {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(value) ? path.win32 : path.posix;
}

function isNormalized(paths, text) {
  return paths.normalize(text) === text && (text === paths.parse(text).root || !text.endsWith(paths.sep));
}

/**
 * True for an absolute root in canonical form. Wildcards, `..`, trailing separators, alternate data
 * streams and the trailing dots or spaces Windows ignores would all let two spellings name one path.
 */
function canonicalScopeRoot(value) {
  if (typeof value !== 'string' || !value || value.length > PATH_LIMIT
    || CONTROL_CHARACTER.test(value) || /[*?]/.test(value)) return false;
  const paths = scopePaths(value);
  if (!paths.isAbsolute(value)) return false;
  if (paths === path.posix) return isNormalized(paths, value);
  const text = value.replace(/\//g, '\\');
  return WINDOWS_ROOT.test(value) && !text.slice(2).includes(':')
    && isNormalized(paths, text) && !/(?:^|\\)[^\\]*[. ](?:\\|$)/.test(text);
}

/** True when `target` is `root` or lies beneath it. */
function scopeContains(root, target) {
  const paths = scopePaths(root);
  if (paths !== scopePaths(target)) return false;
  const relative = paths.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative));
}

function scopeOverlaps(a, b) {
  return scopeContains(a, b) || scopeContains(b, a);
}

const isOptionalBoolean = value => value === undefined || typeof value === 'boolean';
const isLabel = value => typeof value === 'string' && value.trim() !== '' && value.length <= LABEL_LIMIT
  && !CONTROL_CHARACTER.test(value);
// Spread first: `every` skips the holes of a sparse array.
const areCanonicalRoots = value => [...value].every(canonicalScopeRoot);
const areOptionalRoots = value => value === undefined
  || (Array.isArray(value) && value.length <= ROOTS_LIMIT && areCanonicalRoots(value));

function isWellFormedTrust(value) {
  const trusted = value.trustedProject === true;
  return ['trustedProject', 'networkAccess', 'requireNativeSandbox'].every(key => isOptionalBoolean(value[key]))
    && ['workspaceId', 'revision'].every(key => (value[key] === undefined && !trusted) || isLabel(value[key]))
    && (!trusted || REVISION.test(value.revision))
    && areOptionalRoots(value.gitRoots) && areOptionalRoots(value.cacheRoots);
}

/**
 * Validate the trusted-project half of an execution policy whose root arrays the caller has checked.
 * Returns null for a malformed policy, {} when the policy does not opt in, and otherwise the
 * normalized grant.
 *
 * `sandboxOptional` states whether the calling adapter can run without a native sandbox. Claude's
 * can, so it receives `requireNativeSandbox` and must honour it. Codex always runs inside its own
 * sandbox, so the flag is validated but has nothing to switch and is left out of the grant.
 */
function trustedPolicyFields(value, { sandboxOptional }) {
  if (!isWellFormedTrust(value)) return null;
  if (value.trustedProject !== true) return {};
  const { readRoots = [], writeRoots, protectedRoots = [], gitRoots = [], cacheRoots = [] } = value;
  if (![readRoots, writeRoots, protectedRoots].every(areCanonicalRoots)) return null;
  const grants = [...writeRoots, ...gitRoots, ...cacheRoots];
  if (grants.some(grant => protectedRoots.some(root => scopeOverlaps(grant, root)))) return null;
  return {
    trustedProject: true,
    workspaceId: value.workspaceId,
    revision: value.revision,
    networkAccess: value.networkAccess === true,
    ...(sandboxOptional ? { requireNativeSandbox: value.requireNativeSandbox === true } : {}),
    gitRoots: Object.freeze([...gitRoots]),
    cacheRoots: Object.freeze([...cacheRoots]),
  };
}

/** Every root a normalized policy lets a Build turn write to, without duplicates. */
function trustedWriteRoots(policy) {
  return [...new Set([...policy.writeRoots, ...(policy.gitRoots || []), ...(policy.cacheRoots || [])])];
}

module.exports = {
  canonicalScopeRoot, scopeContains, scopeOverlaps, scopePaths, trustedPolicyFields, trustedWriteRoots,
};
