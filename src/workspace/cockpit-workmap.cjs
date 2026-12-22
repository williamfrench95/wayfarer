'use strict';

/*
 * Cockpit workmap: bounded, cached, read-only git state for the worktrees
 * the Operations console already lists.
 *
 *   createWorkmapScanner(options) -> {
 *     decorate(worktrees)           sync: cache only, never spawns git
 *     refresh(worktrees, onUpdate)  async: one bounded pass, never rejects
 *     snapshot()                    sync: cache and bound diagnostics
 *   }
 *
 * decorate() keeps the topology fields the dashboard publishes ({path, head,
 * branch}) and adds one `git` object per worktree:
 *
 *   git: {
 *     state: 'clean' | 'dirty' | 'unknown',
 *     staged, unstaged, untracked, conflicts,  // counts, or null when unknown
 *     ahead, behind, upstream,                 // null without an upstream
 *     detached, unborn,                        // explicit, never inferred
 *     branch,                                  // '# branch.head', null when detached
 *     checkedAt,                               // epoch ms of the last completed check
 *     stale,                                   // true once older than the cache window
 *     error                                    // present exactly when unknown
 *   }
 *
 * Safety, each property covered by cockpit-workmap.test.cjs:
 *
 *   * The only child process is `git` running statusArgs(): a read-only
 *     porcelain query with no fetch, no index write, no repository mutation,
 *     no pager and no prompt. GIT_TERMINAL_PROMPT=0 and GIT_OPTIONAL_LOCKS=0
 *     are set on every spawn, --no-optional-locks removes the last optional
 *     lock, and GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / GIT_COMMON_DIR are
 *     cleared so the verified -C directory is the only thing that can choose
 *     the repository. Nothing is ever written to a worktree, not even a
 *     temporary probe; read-only access to the ecosystem root checkout is the
 *     whole requirement.
 *   * Paths are only ever the `worktree` field of the trusted listing the
 *     caller already read from the configured root, and each one must be an
 *     absolute, existing directory before it reaches the argument vector. No
 *     HTTP path, header, body or environment value can reach it, and no
 *     request can widen the bounds below.
 *   * Every pass is bounded: per-check timeout, `concurrency` checks at a time
 *     (2), at most `maxWorktrees` worktrees (32), a bounded output buffer and
 *     a `cacheMs` (60s) cache. A slow or wedged git delays nothing: decorate()
 *     serves the cache synchronously and refresh() applies fresh state once it
 *     arrives. decorate() is lexical only (an absolute normalized key): no
 *     stat, no probe and no spawn ever happens on the synchronous path.
 *   * refresh() never overlaps and never rejects, so background enrichment can
 *     never become an unhandled rejection inside the proxy.
 *   * Parsing is NUL-delimited porcelain v2, so a path with a space, a tab or
 *     a newline is never split, and a rename consumes its original-path field.
 *     Only counts survive: no status path and no file content leaves here. A
 *     record the parser cannot vouch for makes the whole pass unknown rather
 *     than being skipped and reported clean.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// The defaults are the shipped contract: two checks at a time, at most 32
// worktrees, a 60-second cache and a four-second per-check timeout.
const DEFAULTS = Object.freeze({
  timeoutMs: 4000,
  concurrency: 2,
  maxWorktrees: 32,
  cacheMs: 60000,
  maxBuffer: 262144,
});

// A caller may tune the scanner down or up inside these bounds and no further.
const LIMITS = Object.freeze({
  timeoutMs: [250, 30000],
  concurrency: [1, 8],
  maxWorktrees: [1, 64],
  cacheMs: [0, 900000],
  maxBuffer: [4096, 4194304],
});

const DELTA = /^[.MTADRCUX]{2}$/;
const HAS_CONTROL = /[\u0000-\u001f\u007f]/;
const REDIRECT = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i;

function bound(name, value, fallback) {
  const [min, max] = LIMITS[name];
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

/*
 * The one git argument vector this module can produce. `core.fsmonitor=false`
 * never starts or consults an fsmonitor daemon, `--no-optional-locks` plus
 * GIT_OPTIONAL_LOCKS=0 remove the index refresh write, `--no-pager` spawns no
 * pager and `-z` keeps every status path NUL-delimited. `status` is a read:
 * there is no checkout, fetch, add, commit, clean, prune or index write.
 */
function statusArgs(directory, safeDirectory) {
  const args = ['-c', 'core.fsmonitor=false'];
  if (typeof safeDirectory === 'string' && safeDirectory) args.push('-c', 'safe.directory=' + safeDirectory);
  args.push('--no-optional-locks', '--no-pager', '-C', directory,
    'status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z');
  return args;
}

/*
 * GIT_TERMINAL_PROMPT=0 keeps a credential helper from ever prompting (and
 * from being asked to store anything) and GIT_OPTIONAL_LOCKS=0 removes the
 * last optional write. The repository-redirection variables are dropped so
 * `-C <verified directory>` is the only thing that can select a repository.
 * The caller's environment object is never mutated.
 */
function gitEnv(base) {
  const source = base && typeof base === 'object' ? base : process.env;
  const env = { ...source, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of Object.keys(env)) if (REDIRECT.test(key)) delete env[key];
  return env;
}

/*
 * `git status --porcelain=v2 --branch --untracked-files=normal -z`.
 *
 * Every record is NUL-terminated, so a path with a space, a tab or a newline
 * stays in one piece; a rename/copy record ('2') is followed by one extra
 * field, its original path, which is consumed here instead of being counted as
 * a record of its own. Records are counted, never stored: no path from status
 * output and no file content leaves this function. An unborn branch is
 * `# branch.oid (initial)`, a detached HEAD is `# branch.head (detached)`, and
 * `# branch.ab` is only printed when an upstream exists.
 *
 * Anything the parser cannot fully account for - a known record with an
 * impossible status code or no path, a rename/copy without its original-path
 * field, `# branch.ab` without an upstream, or a record kind this module does
 * not know - makes the pass unknown instead of being skipped and reported
 * clean. Unknown is honest; a wrong 'clean' is not.
 */
function parseStatus(raw) {
  const records = String(raw == null ? '' : raw).split('\0');
  let oid = null;
  let head = null;
  let upstream = null;
  let ahead = null;
  let behind = null;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicts = 0;
  let incomplete = false;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    if (record[0] === '#') {
      const header = record.slice(1).trim();
      if (header.startsWith('branch.oid ')) oid = header.slice(11).trim();
      else if (header.startsWith('branch.head ')) head = header.slice(12).trim();
      else if (header.startsWith('branch.upstream ')) upstream = header.slice(16).trim();
      else if (header.startsWith('branch.ab ')) {
        const tracking = /^\+([0-9]+) -([0-9]+)$/.exec(header.slice(10).trim());
        // `ab` is an upstream-tracking pair and git prints it only alongside
        // branch.upstream. Without one - or in any other shape - nothing is
        // counted and the pass is not vouchable.
        if (tracking && upstream !== null) { ahead = Number(tracking[1]); behind = Number(tracking[2]); }
        else incomplete = true;
      }
      // The four branch headers above are the whole of porcelain v2 `--branch`:
      // any other header line is a pass this parser cannot account for.
      else incomplete = true;
      continue;
    }
    const kind = record[0];
    const delta = record.slice(2, 4);
    if (kind === '1' || kind === '2') {
      if (!DELTA.test(delta) || delta === '..' || !record.slice(4)) incomplete = true;
      else {
        if (delta[0] !== '.') staged += 1;
        if (delta[1] !== '.') unstaged += 1;
      }
      if (kind === '2') {
        // A rename/copy record always carries its original path as the next
        // NUL field; a pass without it cannot be counted.
        if (index + 1 >= records.length || !records[index + 1]) incomplete = true;
        index += 1;
      }
    } else if (kind === 'u') {
      if (!DELTA.test(delta) || !record.slice(4)) incomplete = true;
      conflicts += 1;
    } else if (kind === '?') {
      if (!record.slice(2)) incomplete = true;
      untracked += 1;
    } else {
      // '!' (ignored) is never requested and any other record kind is a
      // future git addition: this parser cannot vouch for the pass.
      incomplete = true;
    }
  }
  if (head === null || incomplete) return { ok: false, error: 'unrecognized git status output' };
  const detached = head === '(detached)';
  return {
    ok: true,
    value: {
      state: staged + unstaged + untracked + conflicts > 0 ? 'dirty' : 'clean',
      staged, unstaged, untracked, conflicts,
      ahead, behind, upstream: upstream || null,
      detached,
      unborn: oid === '(initial)',
      branch: detached ? null : head,
    },
  };
}

function describe(error) {
  if (!error) return 'git worktree state unavailable';
  const message = typeof error.message === 'string' ? error.message : String(error);
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || 'git worktree state unavailable';
}

/*
 * The lexical half of path trust: absolute, normalized, no control character
 * and nothing else. decorate() uses only this, so serving the dashboard never
 * stats, probes or resolves anything on disk; it is also the cache key, and
 * both paths derive it the same way, so a cached entry is always a hit.
 */
function lexicalKey(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.trim();
  if (!candidate || HAS_CONTROL.test(candidate) || !path.isAbsolute(candidate)) return null;
  try { return path.resolve(candidate); } catch { return null; }
}

/*
 * The filesystem half of path trust, reached only from a background pass: a
 * path is trusted only after it is absolute, free of control characters and an
 * existing directory. It is always a `worktree` value from the trusted
 * listing; nothing here writes to it, not even to prove it is writable.
 */
function resolveDirectory(value) {
  const resolved = lexicalKey(value);
  if (!resolved) return null;
  try { if (!fs.statSync(resolved).isDirectory()) return null; } catch { return null; }
  return resolved;
}

function defaultRun(args, options) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      timeout: options.timeoutMs, maxBuffer: options.maxBuffer, windowsHide: true, env: options.env,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

class WorkmapTimeout extends Error {
  constructor(timeoutMs) {
    super('git worktree state timed out after ' + timeoutMs + 'ms');
    this.name = 'WorkmapTimeout';
    this.code = 'WORKMAP_TIMEOUT';
  }
}

/*
 * The bound does not depend on the executor honouring its own timeout: a
 * wedged check is abandoned here and reported unknown. The abandoned promise
 * is still observed so it can never surface as an unhandled rejection.
 */
function withDeadline(promise, timeoutMs) {
  let timer = null;
  const observed = Promise.resolve(promise);
  observed.catch(() => {});
  return Promise.race([
    observed,
    new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new WorkmapTimeout(timeoutMs)), timeoutMs); }),
  ]).finally(() => { clearTimeout(timer); });
}

function createWorkmapScanner(options) {
  const settings = options && typeof options === 'object' ? options : {};
  const timeoutMs = bound('timeoutMs', settings.timeoutMs, DEFAULTS.timeoutMs);
  const concurrency = bound('concurrency', settings.concurrency, DEFAULTS.concurrency);
  const maxWorktrees = bound('maxWorktrees', settings.maxWorktrees, DEFAULTS.maxWorktrees);
  const cacheMs = bound('cacheMs', settings.cacheMs, DEFAULTS.cacheMs);
  const maxBuffer = bound('maxBuffer', settings.maxBuffer, DEFAULTS.maxBuffer);
  const safeDirectory = typeof settings.safeDirectory === 'string' && settings.safeDirectory.trim()
    ? settings.safeDirectory.trim() : null;
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now();
  const run = typeof settings.run === 'function' ? settings.run : defaultRun;
  const cache = new Map();
  // Paths the last pass refused to check, keyed by the raw listing text, so
  // decorate() can report the reason without touching the filesystem itself.
  const refusals = new Map();
  let inflight = null;
  let passes = 0;
  let checks = 0;

  function unknown(reason, checkedAt) {
    return {
      state: 'unknown', staged: null, unstaged: null, untracked: null, conflicts: null,
      ahead: null, behind: null, upstream: null, detached: false, unborn: false, branch: null,
      checkedAt: checkedAt == null ? null : checkedAt, stale: false,
      error: reason || (checkedAt == null ? 'not checked yet' : 'git worktree state unavailable'),
    };
  }

  function cached(key, at) {
    const record = cache.get(key);
    if (!record) return null;
    return { ...record.git, stale: record.at != null && at - record.at >= cacheMs };
  }

  function decorate(worktrees) {
    const at = now();
    const list = Array.isArray(worktrees) ? worktrees : [];
    const out = [];
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index] && typeof list[index] === 'object' ? list[index] : {};
      const next = { ...entry };
      let key = null;
      let reason = null;
      if (index >= maxWorktrees) reason = 'beyond the ' + maxWorktrees + ' worktree scan bound';
      else if (typeof entry.path !== 'string' || !entry.path.trim()) reason = 'worktree path not reported';
      else {
        key = lexicalKey(entry.path);
        if (!key) reason = 'worktree path is not an absolute directory path';
        else if (refusals.has(entry.path)) reason = refusals.get(entry.path);
      }
      next.git = (key && reason === null && cached(key, at)) || unknown(reason, null);
      out.push(next);
    }
    return out;
  }

  async function check(directory) {
    const args = statusArgs(directory, safeDirectory);
    const startedAt = now();
    let raw;
    try {
      raw = await withDeadline(run(args, { timeoutMs, maxBuffer, env: gitEnv() }), timeoutMs);
    } catch (error) {
      return { git: unknown(describe(error), startedAt), at: startedAt };
    }
    const parsed = parseStatus(raw);
    if (!parsed.ok) return { git: unknown(parsed.error, startedAt), at: startedAt };
    return { at: startedAt, git: { ...parsed.value, checkedAt: startedAt, stale: false } };
  }

  /*
   * The only filesystem validation in the module, and it lives in the
   * background pass: each raw path is resolved and re-checked before it can
   * reach an argument vector. A refusal is remembered for decorate() to
   * report, and the map is bounded by the listing slice below.
   */
  function plan(worktrees, at) {
    const list = (Array.isArray(worktrees) ? worktrees : []).slice(0, maxWorktrees);
    const pending = [];
    const refused = new Map();
    for (const entry of list) {
      const raw = entry && typeof entry === 'object' ? entry.path : null;
      const key = typeof raw === 'string' ? resolveDirectory(raw) : null;
      if (!key) {
        if (typeof raw === 'string') refused.set(raw, 'worktree path is not an available directory');
        continue;
      }
      if (pending.includes(key)) continue;
      const record = cache.get(key);
      if (!record || at - record.at >= cacheMs) pending.push(key);
    }
    return { pending, refused };
  }

  async function pass(worktrees, onUpdate) {
    const at = now();
    const { pending, refused } = plan(worktrees, at);
    refusals.clear();
    for (const [raw, why] of refused) refusals.set(raw, why);
    let cursor = 0;
    const lane = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= pending.length) return;
        const directory = pending[index];
        const result = await check(directory);
        checks += 1;
        cache.set(directory, { git: result.git, at: result.at });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, lane));
    passes += 1;
    const fresh = decorate(worktrees);
    if (typeof onUpdate === 'function') {
      try { onUpdate(fresh); } catch { /* a caller hook never breaks the pass */ }
    }
    return fresh;
  }

  // One pass at a time and nothing queued: a caller asking again while a pass
  // is in flight receives that pass's promise. It resolves (decorated from the
  // cache) even after a failure, so a background caller never sees a rejection.
  function refresh(worktrees, onUpdate) {
    if (inflight) return inflight;
    inflight = pass(worktrees, onUpdate).then(
      value => { inflight = null; return value; },
      () => { inflight = null; return decorate(worktrees); },
    );
    return inflight;
  }

  function snapshot() {
    return { cacheSize: cache.size, passes, checks, inFlight: !!inflight,
      timeoutMs, concurrency, maxWorktrees, cacheMs, maxBuffer, safeDirectory };
  }

  return { decorate, refresh, snapshot };
}

module.exports = { createWorkmapScanner, parseStatus, statusArgs, gitEnv, DEFAULTS, LIMITS, WorkmapTimeout };
