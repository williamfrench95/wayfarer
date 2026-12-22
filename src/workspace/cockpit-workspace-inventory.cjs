'use strict';

const fs = require('node:fs').promises;
const path = require('node:path');

const EXCLUDED = new Set(['.git', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.selective-bridge-state']);
const identity = p => process.platform === 'win32' ? p.toLowerCase() : p;
const parts = p => p.split(path.sep).filter(Boolean);
const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const excluded = p => parts(p).some(part => EXCLUDED.has(part.toLowerCase()));
const absolute = p => typeof p === 'string' && p.length > 0 && !p.includes('\0') && path.isAbsolute(p)
  // Reject Windows device namespaces, alternate streams and ambiguous aliases.
  && (process.platform !== 'win32' || (!/^\\\\[?.]\\/.test(p)
    && parts(p.slice(path.parse(p).root.length)).every(s => !/[:]|[. ]$/.test(s) || s === '.' || s === '..')));

class InventoryError extends Error {
  constructor(status, reason) { super(reason); this.status = status; this.reason = reason; }
}
function fail(status, reason) { throw new InventoryError(status, reason); }
function failure(error) {
  if (error instanceof InventoryError) return { status: error.status, reason: error.reason };
  if (['EACCES', 'EPERM'].includes(error.code)) return { status: 'permission_denied', reason: 'permission_denied' };
  if (['ENOENT', 'ENOTDIR'].includes(error.code)) return { status: 'not_found', reason: 'not_found' };
  if (error.code === 'ELOOP') return { status: 'excluded', reason: 'link_excluded' };
  return { status: 'error', reason: 'filesystem_error' };
}
const stamp = s => `${s.dev}:${s.ino}`;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function compareRelative(a, b) {
  const aa = parts(a), bb = parts(b);
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    const order = compare(aa[i], bb[i]);
    if (order) return order;
  }
  return aa.length - bb.length;
}

// Conservative: refuse every symlink/junction, including ancestors and in-root
// aliases. Recheck identities around canonicalization and directory enumeration.
// Portable Node path APIs cannot provide an atomic sandbox against a hostile
// process replacing ancestors between system calls. No such guarantee is made.
async function checked(p) {
  if (excluded(p)) fail('excluded', 'excluded_directory');
  const base = path.parse(p).root;
  let current = base;
  const proof = [];
  for (const part of parts(p.slice(base.length))) {
    current = path.join(current, part);
    const s = await fs.lstat(current);
    if (s.isSymbolicLink()) fail('excluded', 'link_excluded');
    if (!s.isDirectory()) fail('invalid_request', 'not_directory');
    proof.push([current, stamp(s)]);
  }
  const real = await fs.realpath(p);
  if (excluded(real)) fail('excluded', 'excluded_directory');
  for (const [component, before] of proof) {
    const after = await fs.lstat(component);
    if (after.isSymbolicLink()) fail('excluded', 'link_excluded');
    if (stamp(after) !== before) fail('excluded', 'path_changed');
  }
  return { real, proof: JSON.stringify(proof) };
}

/**
 * Metadata-only inventory; no git commands or file-content reads.
 *
 * inspect requires an absolute path. Entries INCLUDE that directory at depth 0.
 * depth defaults to maxDepth and is clamped to it. maxEntries limits each page,
 * including excluded/unreadable entries. maxDepth must be 0..32.
 *
 * Result: {status,path,depth,entries,nextCursor,truncated,reason?}. Entries have
 * {path,name,depth,kind,git,status,truncated,reason?,repositoryType?,gitStatus?}.
 * git is 'directory', 'file', or null. A git-file marker is only an indicator of
 * a linked worktree/submodule/separate git dir, not verified repository validity.
 * .git itself is never traversed; other excluded directories get explicit rows.
 *
 * Opaque cursors bind the normalized path and effective depth, resuming after a
 * relative path in sorted depth-first order. Stable on an unchanged tree, with
 * no cached snapshot: concurrent removals disappear and insertions before the
 * cursor are omitted. Cursors confer no authority and do not bypass root checks.
 * A null nextCursor means no further page, NOT completeness when depth-limited.
 * 'ok' permits explicit excluded/permission/error rows: inspect row statuses.
 */
function createWorkspaceInventory({ readRoots, maxEntries = 200, maxDepth = 2 } = {}) {
  if (!Array.isArray(readRoots) || !readRoots.every(absolute)) throw new TypeError('readRoots must be absolute paths');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError('maxEntries must be a positive integer');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 32) throw new TypeError('maxDepth must be 0..32');
  const roots = [...new Set(readRoots.map(p => path.resolve(p)))].sort((a, b) => b.length - a.length);

  async function inspect(args = {}) {
    let requested = null, depth = maxDepth;
    const result = (extra = {}) => ({ status: 'ok', path: requested, depth, entries: [], nextCursor: null, truncated: false, ...extra });
    try {
      if (!args || typeof args !== 'object' || !absolute(args.path)) fail('invalid_request', 'absolute_path_required');
      requested = path.resolve(args.path);
      if (args.depth !== undefined && (!Number.isSafeInteger(args.depth) || args.depth < 0)) fail('invalid_request', 'invalid_depth');
      depth = Math.min(args.depth ?? maxDepth, maxDepth);
      const root = roots.find(r => inside(r, requested));
      if (!root) fail('excluded', 'outside_read_roots');
      if (excluded(requested)) fail('excluded', 'excluded_directory');
      let after = null;
      if (args.cursor !== undefined && args.cursor !== null) {
        try {
          if (typeof args.cursor !== 'string' || args.cursor.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(args.cursor)) throw new Error();
          const c = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8'));
          if (!c || c.version !== 1 || c.path !== requested || c.depth !== depth || typeof c.after !== 'string') throw new Error();
          if (c.after !== '' && (path.isAbsolute(c.after) || parts(c.after).some(s => s === '..' || s === '.')
            || c.after.includes('\0') || path.normalize(c.after) !== c.after || !inside(requested, path.resolve(requested, c.after)))) throw new Error();
          after = c.after;
        } catch { fail('invalid_request', 'invalid_cursor'); }
      }
      const rootProof = await checked(root);
      const canonicalRoot = rootProof.real;
      async function confined(p) {
        if (!inside(root, p)) fail('excluded', 'outside_read_roots');
        const anchor = await checked(root);
        if (anchor.proof !== rootProof.proof || identity(anchor.real) !== identity(canonicalRoot)) fail('excluded', 'path_changed');
        const proof = await checked(p);
        if (!inside(canonicalRoot, proof.real)) fail('excluded', 'outside_read_roots');
        return proof;
      }
      await confined(requested);

      async function* walk(p, level) {
        const entry = { path: p, name: path.basename(p) || p, depth: level, kind: 'folder', git: null, status: 'ok', truncated: false };
        let children = [];
        try {
          const before = await confined(p);
          // Only the marker's type; its contents/target are never opened.
          try {
            const marker = await fs.lstat(path.join(p, '.git'));
            if (marker.isSymbolicLink()) entry.gitStatus = 'excluded';
            else if (marker.isDirectory() || marker.isFile()) {
              entry.git = marker.isDirectory() ? 'directory' : 'file';
              entry.kind = 'repository';
              entry.repositoryType = entry.git === 'file' ? 'git-file' : 'git-directory';
            } else entry.gitStatus = 'excluded';
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          await confined(p);
          children = (await fs.readdir(p, { withFileTypes: true }))
            .filter(d => d.name.toLowerCase() !== '.git' && (d.isDirectory() || d.isSymbolicLink()))
            .sort((a, b) => compare(a.name, b.name));
          const afterProof = await confined(p);
          if (before.proof !== afterProof.proof) fail('excluded', 'path_changed');
          if (level >= depth && children.length) {
            entry.status = 'truncated'; entry.reason = 'depth_limit'; entry.truncated = true;
          }
        } catch (error) {
          Object.assign(entry, failure(error));
          children = [];
          // Discard marker observations when path identity could not be proved.
          if (entry.status === 'excluded') { entry.kind = 'unknown'; entry.git = null; delete entry.repositoryType; }
        }
        yield entry;
        if (level >= depth) return;
        for (const child of children) {
          const childPath = path.join(p, child.name);
          if (child.isSymbolicLink() || excluded(childPath)) {
            yield { path: childPath, name: child.name, depth: level + 1, kind: 'unknown', git: null,
              status: 'excluded', reason: child.isSymbolicLink() ? 'link_excluded' : 'excluded_directory', truncated: false };
          } else yield* walk(childPath, level + 1);
        }
      }

      const entries = [];
      let more = false;
      for await (const entry of walk(requested, 0)) {
        const relative = path.relative(requested, entry.path);
        // A cursor must not hide a newly unreadable root/ancestor of its position.
        if (!['ok', 'truncated'].includes(entry.status) && (entry.depth === 0
          || (after !== null && relative !== after && inside(entry.path, path.resolve(requested, after))))) {
          return result({ status: entry.status, reason: entry.reason, entries: [entry] });
        }
        if (after !== null && compareRelative(relative, after) <= 0) continue;
        if (entries.length === maxEntries) { more = true; break; }
        entries.push(entry);
      }
      const depthLimited = entries.some(e => e.truncated);
      const truncated = more || depthLimited;
      const nextCursor = more ? Buffer.from(JSON.stringify({ version: 1, path: requested, depth,
        after: path.relative(requested, entries.at(-1).path) })).toString('base64url') : null;
      return result({ entries, nextCursor, truncated, status: truncated ? 'truncated' : 'ok',
        ...(more ? { reason: 'page_limit' } : depthLimited ? { reason: 'depth_limit' } : {}) });
    } catch (error) { return result(failure(error)); }
  }
  return { inspect };
}

module.exports = { createWorkspaceInventory };
