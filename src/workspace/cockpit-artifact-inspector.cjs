'use strict';
// Deterministic read-only artifact inspection. No recursion, shell, model or write operation.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const TOOL_NAME = 'artifact_inspect';
const LIMITS = Object.freeze({ resultBytes: 32768, directoryEntries: 2000, pageEntries: 100,
  readBytes: 2 * 1024 * 1024, hashBytes: 64 * 1024 * 1024, chunkBytes: 65536, deadlineMs: 5000, maxLines: 400 });
const artifactSchema = Object.freeze({ type: 'object', additionalProperties: false, required: ['operation', 'path'],
  properties: { operation: { type: 'string', enum: ['list', 'read', 'hash'] },
    path: { type: 'string', minLength: 1, maxLength: 512, description: 'Relative path; use . to list the worktree root. No recursion.' },
    worktree: { type: 'string', maxLength: 4096, description: 'Optional exact absolute registered sibling worktree of the same repository.' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'List page size; default 40.' },
    cursor: { type: 'string', maxLength: 512, description: 'List continuation from an unchanged directory snapshot.' },
    startLine: { type: 'integer', minimum: 1, maximum: 1000000, description: 'Read only, 1-based; default 1.' },
    maxLines: { type: 'integer', minimum: 1, maximum: 400, description: 'Read only; default 100.' } } });
const toolDefinition = Object.freeze({ type: 'function', function: { name: TOOL_NAME, parameters: artifactSchema,
  description: 'Read-only artifact verification in Plan: list one directory, read a report/source line slice, or SHA256 exact file bytes. Supports source/docs and narrowly allowed .dashboard-build reports/manifests and packages/cockpit-* review/runtime sources. Fonts (.ttf/.woff/.woff2) in bridge-ui/packaged runtime are hash-only. Excluded does not mean absent; check changed, truncated and exclusion counts.' } });
const fail = code => { const e = new Error(code); e.code = code; throw e; };
function relativePath(value, allowRoot = false) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\x00-\x1f\x7f:*?"<>|]/.test(value)
    || /^[\\/]/.test(value)) return null;
  if (value === '.' && allowRoot) return '.';
  const parts = value.replace(/\\/g, '/').split('/');
  if (parts.length > 16 || parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p)
    || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) return null;
  return parts.join('/');
}
function validateArtifactArgs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(k => !Object.hasOwn(artifactSchema.properties, k))
    || !['list', 'read', 'hash'].includes(raw.operation)) return { ok: false, error: { code: 'invalid_arguments' } };
  const rel = relativePath(raw.path, raw.operation === 'list');
  if (!rel) return { ok: false, error: { code: 'path_rejected' } };
  for (const [key, max, operation] of [['limit', 100, 'list'], ['startLine', 1000000, 'read'], ['maxLines', 400, 'read']])
    if (raw[key] !== undefined && (raw.operation !== operation || !Number.isSafeInteger(raw[key]) || raw[key] < 1 || raw[key] > max))
      return { ok: false, error: { code: 'invalid_arguments' } };
  if (raw.cursor !== undefined && (raw.operation !== 'list' || typeof raw.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(raw.cursor)))
    return { ok: false, error: { code: 'invalid_cursor' } };
  if (raw.worktree !== undefined && (typeof raw.worktree !== 'string' || raw.worktree.length > 4096
    || /[\x00-\x1f\x7f]/.test(raw.worktree) || !(path.isAbsolute(raw.worktree) || path.win32.isAbsolute(raw.worktree))))
    return { ok: false, error: { code: 'invalid_worktree' } };
  return { ok: true, value: { ...raw, path: rel } };
}
// Stronger restrictions on the new surface only; the established source tools are unchanged.
const PRIVATE = /(^|[._-])(env|credentials?|secrets?|tokens?|passwords?|passwd|auth|sessions?|transcripts?|history|telemetry|userconfigs?|licenses?|captures?|backups?|private)([._-]|$)/i;
const PRIVATE_OUTPUT = /(^|[._-])(prompts?|responses?|recovery|stdout|stderr)([._-]|$)/i;
const PRIVATE_FILES = new Set(['agent_config.json', 'agent_config.jsonc', 'cockpit-chat.json', 'account-observations.json', 'usage-state.json']);
const REPORT = /(^|[._-])(report|manifest|review|verdict|audit|readme|inventory|preservation|checksums?)([._-]|$)/i;
const REPORT_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.sha256']);
const RUNTIME_EXACT = new Set(['package.json', 'package-lock.json', 'cockpit-dsh.patch.yml']);
const FONT_EXT = new Set(['.ttf', '.woff', '.woff2']);
const RUNTIME_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.html', '.css', '.svg', '.ps1']);
function policyReason(rel, directory, root, policy, operation) {
  if (rel === '.') return directory ? null : 'not_file';
  const parts = rel.split('/'), lower = parts.map(p => p.toLowerCase()), name = lower.at(-1);
  const knownHistorySource = !directory && (rel.toLowerCase() === 'cockpit-native-history.cjs'
    || /^\.dashboard-build\/packages\/cockpit-[a-z0-9][a-z0-9._-]{0,100}\/runtime\/cockpit-native-history\.cjs$/i.test(rel));
  if (parts.some((p, i) => (!(knownHistorySource && i === parts.length - 1) && PRIVATE.test(p)) || PRIVATE_OUTPUT.test(p) || policy.bannedName(p)) || PRIVATE_FILES.has(name)
    || lower.some(p => ['data', 'userconfig', 'userconfigs'].includes(p)) || /\.(bak|backup|old|tmp|jsonl|sqlite3?|db|log)$/i.test(name)) return 'protected_state';
  const dashboard = lower[0] === '.dashboard-build';
  if (!dashboard) {
    if (lower.some(p => policy.excludedDirs.has(p))) return 'excluded_directory';
    if (!directory && lower[0] === 'bridge-ui' && FONT_EXT.has(path.extname(name)))
      return operation === 'hash' || operation === 'list' ? null : 'binary_excluded';
    return directory ? null : policy.fileReason(root, path.join(root, ...parts));
  }
  if (parts.length === 1) return directory ? null : 'not_file';
  if (parts.length === 2 && !directory && policy.fileReason(root, path.join(root, ...parts)) === null) return null;
  const report = (REPORT.test(name) || /^cockpit-\d+\.\d+\.\d+(?:[-.][a-z0-9]+)*-coordinator-notes\.md$/i.test(name)) && REPORT_EXT.has(path.extname(name));
  if (parts.length === 2) return directory && name === 'packages' || !directory && report ? null : 'artifact_scope_excluded';
  if (lower[1] !== 'packages' || !/^cockpit-[a-z0-9][a-z0-9._-]{0,100}$/i.test(parts[2])) return 'artifact_scope_excluded';
  if (parts.length === 3) return directory ? null : 'artifact_scope_excluded';
  const tail = lower.slice(3);
  if (tail.some((p, i) => policy.excludedDirs.has(p) && !(i === 0 && p === 'runtime'))) return 'excluded_directory';
  if (parts.length === 4 && directory) return ['review', 'runtime', 'bridge-ui'].includes(name) ? null : 'artifact_scope_excluded';
  if (parts.length === 4 && !directory) return report || RUNTIME_EXT.has(path.extname(name)) || RUNTIME_EXACT.has(name) ? null : 'artifact_scope_excluded';
  if (lower[3] === 'review') return parts.length === 5 && !directory && report ? null : 'artifact_scope_excluded';
  if (['runtime', 'bridge-ui'].includes(lower[3])) {
    if (!directory && FONT_EXT.has(path.extname(name))) return operation === 'hash' || operation === 'list' ? null : 'binary_excluded';
    return directory || RUNTIME_EXT.has(path.extname(name)) || RUNTIME_EXACT.has(name) || report ? null : 'artifact_scope_excluded';
  }
  return 'artifact_scope_excluded';
}
const stamp = s => [s.dev, s.ino, s.size, s.mtimeNs ?? s.mtimeMs, s.ctimeNs ?? s.ctimeMs].map(String).join(':');
const metadata = s => ({ sizeBytes: Number(s.size), modifiedAtMs: Number(s.mtimeMs) });
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const identity = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
function finish(value) {
  while (Buffer.byteLength(JSON.stringify(value)) > LIMITS.resultBytes) {
    value.truncated = true;
    if (value.entries?.length) { value.entries.pop(); value.nextCursor = null; value.reason = 'output_limit'; }
    else if (value.lines?.length) {
      if (value.lines.length > 1) value.lines.pop();
      else { const line = value.lines[0]; line.text = line.text.slice(0, Math.floor(line.text.length / 2)); line.truncated = true; }
      value.endLine = value.lines.at(-1)?.line ?? null;
    }
    else return { operation: value.operation, status: 'error', reason: 'output_limit', truncated: true };
  }
  return value;
}
async function runArtifactInspection(options = {}) {
  const validated = validateArtifactArgs(options.arguments);
  if (!validated.ok) return { status: 'error', reason: validated.error.code, truncated: false };
  const args = validated.value;
  const io = options.io || fs.promises, now = options.now || (() => performance.now());
  const policy = options.sourcePolicy || require('../workers/cockpit-plan-workers.cjs').artifactSourcePolicy;
  const deadline = now() + LIMITS.deadlineMs;
  let expired = false, timer, abortListener;
  const controller = new AbortController();
  if (options.signal?.aborted) controller.abort();
  const check = () => { if (options.signal?.aborted) fail('cancelled'); if (expired || now() >= deadline) fail('timeout'); };
  const operation = async () => {
    let handle, root;
    const checked = async full => {
      check();
      // Check the root's ancestors too: even an in-tree link/junction is not followed.
      const absolute = path.resolve(full), base = path.parse(absolute).root;
      let current = base; const proof = [];
      for (const part of absolute.slice(base.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part); check(); const stat = await io.lstat(current, { bigint: true });
        if (stat.isSymbolicLink()) fail('link_excluded');
        proof.push([current, `${stat.dev}:${stat.ino}`]);
      }
      const real = await io.realpath(absolute); check();
      // Windows 8.3 aliases canonicalize to long names without traversing a link. Prove
      // component identity again instead of mistaking lexical inequality for a junction.
      for (const [component, id] of proof) {
        check(); const after = await io.lstat(component, { bigint: true });
        if (after.isSymbolicLink()) fail('link_excluded');
        if (`${after.dev}:${after.ino}` !== id) fail('changed');
      }
      return { full: absolute, real, proof, stat: await io.lstat(absolute, { bigint: true }) };
    };
    try {
      check(); if (!policy) fail('source_policy_unavailable');
      root = path.resolve(options.worktree);
      root = (await checked(root)).real;
      if (args.worktree !== undefined) {
        await checked(args.worktree);
        const module = options.worktreeModule === undefined ? require('./cockpit-worktree-inspector.cjs') : options.worktreeModule;
        if (!module || typeof module.resolveInspectedWorktree !== 'function') fail('worktree_inspector_unavailable');
        const resolved = await module.resolveInspectedWorktree({ worktree: root, requestedWorktree: args.worktree, signal: controller.signal });
        check(); if (!resolved?.ok || typeof resolved.worktree !== 'string') fail('worktree_unresolved');
        root = (await checked(resolved.worktree)).real;
      }
      const full = path.join(root, args.path === '.' ? '' : args.path);
      // Refuse protected names before stat, so excluded does not disclose existence or metadata.
      const requestedReason = policyReason(args.path, args.operation === 'list', root, policy, args.operation);
      if (requestedReason) return { operation: args.operation, status: 'excluded', reason: requestedReason, truncated: false };
      // An 8.3 alias may hide a protected filename/directory. Check the canonical target
      // against the canonical root and re-run the full policy before opening or surfacing it.
      const canonical = (found, directory) => {
        const relative = path.relative(root, found.real);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
          return { reason: 'outside_worktree' };
        const rel = relative ? relative.split(path.sep).join('/') : '.';
        if (!relativePath(rel, directory)) return { reason: 'path_rejected' };
        return { rel, reason: policyReason(rel, directory, root, policy, args.operation) };
      };
      const before = await checked(full), stat = before.stat;
      const target = canonical(before, args.operation === 'list');
      if (target.reason) return { operation: args.operation, status: 'excluded', reason: target.reason, truncated: false };
      const base = { operation: args.operation, worktree: root, path: target.rel, status: 'completed', truncated: false, changed: false };
      const unchanged = async () => {
        const after = await checked(full);
        return identity(before.real) === identity(after.real) && !canonical(after, args.operation === 'list').reason
          && JSON.stringify(before.proof) === JSON.stringify(after.proof) && stamp(stat) === stamp(after.stat);
      };
      if (args.operation === 'list') {
        if (!stat.isDirectory()) fail('not_directory');
        const entries = [], excluded = {}, unreadable = {};
        let scanned = 0, scanTruncated = false;
        const dir = await io.opendir(full);
        try {
          while (true) {
            check(); const item = await dir.read(); if (!item) break;
            if (scanned >= LIMITS.directoryEntries) { scanTruncated = true; break; }
            scanned++;
            const rel = args.path === '.' ? item.name : `${args.path}/${item.name}`;
            const reason = !relativePath(rel) ? 'path_rejected' : policyReason(rel, item.isDirectory(), root, policy, 'list');
            if (reason) { excluded[reason] = (excluded[reason] || 0) + 1; continue; }
            try {
              const found = await checked(path.join(full, item.name));
              const target = canonical(found, found.stat.isDirectory());
              if (target.reason) { excluded[target.reason] = (excluded[target.reason] || 0) + 1; continue; }
              if (!found.stat.isDirectory() && !found.stat.isFile()) fail('special_file_excluded');
              if (found.stat.isFile() && found.stat.nlink > 1n) fail('link_excluded');
              entries.push({ name: path.posix.basename(target.rel), path: target.rel, type: found.stat.isDirectory() ? 'directory' : 'file',
                ...(found.stat.isFile() ? metadata(found.stat) : {}),
                ...(FONT_EXT.has(path.posix.extname(target.rel).toLowerCase()) ? { operations: ['hash'] } : {}) });
            } catch (e) {
              if (['timeout', 'cancelled'].includes(e.code)) throw e;
              const reason = ['link_excluded', 'special_file_excluded'].includes(e.code) ? e.code : null;
              if (reason) excluded[reason] = (excluded[reason] || 0) + 1;
              else unreadable[e.code === 'ENOENT' ? 'entry_changed' : 'unreadable'] = (unreadable[e.code === 'ENOENT' ? 'entry_changed' : 'unreadable'] || 0) + 1;
            }
          }
        } finally { await dir.close(); }
        check(); entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        const snapshot = digest(JSON.stringify([identity(full), before.proof, entries, excluded, unreadable, scanned, scanTruncated]));
        let offset = 0;
        if (args.cursor) {
          let cursor; try { cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8')); } catch { fail('invalid_cursor'); }
          if (!cursor || Object.keys(cursor).sort().join(',') !== 'offset,snapshot' || !Number.isSafeInteger(cursor.offset)
            || cursor.offset < 0 || cursor.offset > LIMITS.directoryEntries || !/^[0-9a-f]{64}$/.test(cursor.snapshot)) fail('invalid_cursor');
          if (cursor.snapshot !== snapshot) return { ...base, status: 'changed', changed: true, reason: 'directory_changed', entries: [], nextCursor: null, truncated: true };
          offset = cursor.offset;
        }
        const page = entries.slice(offset, offset + (args.limit || 40));
        while (Buffer.byteLength(JSON.stringify(page)) > 24000) page.pop();
        const more = offset + page.length < entries.length;
        const changed = !(await unchanged()) || !!unreadable.entry_changed;
        return finish({ ...base, status: changed ? 'changed' : 'completed', changed, entries: page,
          scanned, excluded, unreadable, scanTruncated, truncated: more || scanTruncated || changed || Object.keys(unreadable).length > 0,
          nextCursor: more && !changed ? Buffer.from(JSON.stringify({ offset: offset + page.length, snapshot })).toString('base64url') : null });
      }
      if (!stat.isFile()) fail('not_file');
      if (stat.nlink > 1n) fail('link_excluded');
      const max = args.operation === 'hash' ? LIMITS.hashBytes : LIMITS.readBytes;
      if (stat.size > BigInt(max)) return { ...base, ...metadata(stat), status: 'too_large', reason: 'size_limit', truncated: true };
      handle = await io.open(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      check(); const opened = await handle.stat({ bigint: true });
      if (stamp(opened) !== stamp(stat) || opened.nlink > 1n || !opened.isFile()) fail('changed');
      const hash = args.operation === 'hash' ? crypto.createHash('sha256') : null, buffers = [];
      let total = 0; const buffer = Buffer.alloc(LIMITS.chunkBytes);
      while (true) {
        check(); const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, max + 1 - total), null); check();
        if (!bytesRead) break;
        total += bytesRead; if (total > max) fail('changed');
        if (hash) hash.update(buffer.subarray(0, bytesRead)); else buffers.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
      const after = await handle.stat({ bigint: true });
      if (total !== Number(stat.size) || stamp(after) !== stamp(stat) || !(await unchanged())) fail('changed');
      check();
      if (hash) return { ...base, ...metadata(stat), bytesHashed: total, algorithm: 'sha256', sha256: hash.digest('hex') };
      let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)); } catch { fail('not_utf8_text'); }
      if (text.includes('\0')) fail('binary_excluded');
      const all = text.split(/\r\n|\n|\r/), start = args.startLine || 1, count = args.maxLines || 100;
      const lines = all.slice(start - 1, start - 1 + count).map((text, i) => ({ line: start + i, text }));
      return finish({ ...base, ...metadata(stat), startLine: start, endLine: lines.at(-1)?.line ?? null,
        totalLines: all.length, lines, truncated: start > 1 || start - 1 + lines.length < all.length });
    } catch (e) {
      const status = e.code === 'ENOENT' ? 'missing' : e.code === 'changed' ? 'changed'
        : e.code === 'timeout' ? 'timeout' : e.code === 'cancelled' ? 'cancelled'
          : ['link_excluded', 'binary_excluded', 'not_utf8_text', 'special_file_excluded'].includes(e.code) ? 'excluded' : 'unreadable';
      const reason = ['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes(e.code) ? status
        : ['changed', 'timeout', 'cancelled', 'link_excluded', 'binary_excluded', 'not_utf8_text', 'not_file', 'not_directory', 'invalid_cursor', 'source_policy_unavailable', 'worktree_inspector_unavailable', 'worktree_unresolved'].includes(e.code) ? e.code : 'inspection_failed';
      return { operation: args.operation, status, reason, changed: status === 'changed', truncated: true };
    } finally { if (handle) await handle.close().catch(() => {}); }
  };
  // A deadline also bounds a stalled filesystem/proof call. Pending IO owns its handle and closes
  // it in finally; checks prevent any further reads or publication after this deadline wins.
  const stop = new Promise(resolve => {
    timer = setTimeout(() => { expired = true; controller.abort(); resolve({ operation: args.operation, status: 'timeout', reason: 'timeout', truncated: true }); }, LIMITS.deadlineMs);
    abortListener = () => { controller.abort(); resolve({ operation: args.operation, status: 'cancelled', reason: 'cancelled', truncated: true }); };
    options.signal?.addEventListener('abort', abortListener, { once: true });
  });
  try { return finish(await Promise.race([operation(), stop])); }
  finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abortListener); }
}
module.exports = { TOOL_NAME, LIMITS, artifactSchema, toolDefinition, validateArtifactArgs, runArtifactInspection };
