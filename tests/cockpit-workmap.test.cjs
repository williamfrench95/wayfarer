'use strict';

// Focused regressions for the read-only cockpit workmap scanner: every child process seam is injected, so this suite spawns no git and touches only its own throwaway temp-root fixtures.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkmapScanner, parseStatus, statusArgs, gitEnv, DEFAULTS, LIMITS } = require('../src/workspace/cockpit-workmap.cjs');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-workmap-'));
const DIRS = [0, 1, 2, 3, 4].map(index => { const dir = path.join(ROOT, 'wt' + index); fs.mkdirSync(dir); return dir; });
const OID = '1111111111111111111111111111111111111111';
const CLEAN = header(' branch.oid ' + OID, ' branch.head main');
// These git subcommands write; none of them may ever reach an argument vector.
const WRITE = /^(add|am|apply|checkout|cherry-pick|clean|clone|commit|config|fetch|gc|merge|mv|prune|pull|push|rebase|reset|restore|revert|rm|stash|switch|tag|update-index|update-ref|worktree)$/;
const REDIRECT = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i;

function header(...lines) { return lines.map(line => '#' + line).join('\0') + '\0'; }

function scripted(frames, calls) {
  return function (args, options) {
    calls.push({ args, options });
    const frame = frames.shift();
    return frame instanceof Error ? Promise.reject(frame) : Promise.resolve(frame);
  };
}

function unknownShape(git) {
  for (const key of ['staged', 'unstaged', 'untracked', 'conflicts', 'ahead', 'behind', 'upstream', 'branch']) assert.equal(git[key], null, key);
  assert.deepEqual([git.state, git.detached, git.unborn], ['unknown', false, false]);
  assert.equal(typeof git.error, 'string');
}

test('parseStatus: tracking, counts, rename, unmerged, unborn and detached', () => {
  const tracked = parseStatus(header(' branch.oid ' + OID, ' branch.head main', ' branch.upstream origin/main', ' branch.ab +2 -3'));
  assert.deepEqual(tracked.value, { state: 'clean', staged: 0, unstaged: 0, untracked: 0, conflicts: 0, ahead: 2, behind: 3, upstream: 'origin/main', detached: false, unborn: false, branch: 'main' });
  const raw = header(' branch.oid ' + OID, ' branch.head main', ' branch.upstream origin/main', ' branch.ab +1 -0') + [
    '1 M. N... staged.txt', '1 .M N... unstaged\twith\ttabs.txt', '2 R. N... R100 renamed.txt',
    'original\nname.txt',   // the rename field is one NUL record, not a second change
    'u UU N... conflict.txt', '? untracked\nwith newline.txt',
  ].join('\0') + '\0';
  const dirty = parseStatus(raw).value;
  assert.equal(dirty.state, 'dirty');
  assert.deepEqual([dirty.staged, dirty.unstaged, dirty.untracked, dirty.conflicts, dirty.ahead, dirty.behind], [2, 1, 1, 1, 1, 0]);
  const unborn = parseStatus(header(' branch.oid (initial)', ' branch.head main')).value;
  assert.deepEqual([unborn.unborn, unborn.detached, unborn.branch], [true, false, 'main']);
  const detached = parseStatus(header(' branch.oid ' + OID, ' branch.head (detached)')).value;
  assert.deepEqual([detached.detached, detached.branch, detached.upstream, detached.ahead, detached.behind], [true, null, null, null, null]);
});

test('parseStatus: an incomplete pass is unknown, never labelled clean', () => {
  const head = header(' branch.head main');
  const cases = [
    ['empty output', ''], ['nul only', '\0'], ['null output', null], ['undefined output', undefined], ['junk records', 'junk\0junk\0'],
    ['oid without a head', header(' branch.oid ' + OID)], ['unknown header line', header(' branch.head main', ' future.header 1')],
    ['ab without an upstream', header(' branch.head main', ' branch.ab +1 -2')],
    ['ab before its upstream', header(' branch.head main', ' branch.ab +1 -2', ' branch.upstream origin/main')],
    ['impossible ab shape', header(' branch.head main', ' branch.upstream origin/main', ' branch.ab 1 2')],
    ['bad status code', '1 ZZ N... a.txt\0' + head], ['record without a path', '1 M.\0' + head],
    ['rename without its source path', head + '2 R. N... x\0'], ['rename with an empty source', head + '2 R. N... x\0\0'],
    ['unmerged with a bad code', 'u ?? conflict.txt\0' + head], ['untracked without a path', '?\0' + head],
    ['unknown record kind', 'z future\0' + head], ['ignored record never requested', '! ignored.txt\0' + head],
  ];
  for (const [name, raw] of cases) {
    const parsed = parseStatus(raw);
    assert.deepEqual([parsed.ok, parsed.error, parsed.value], [false, 'unrecognized git status output', undefined], name);
  }
  // The same records only become vouchable when nothing is missing.
  const complete = parseStatus('1 M. N... a.txt\0? untracked.txt\0' + head);
  assert.deepEqual([complete.ok, complete.value.staged, complete.value.untracked, complete.value.ahead], [true, 1, 1, null]);
});

test('refresh: injected porcelain, hardened argv/env and untouched topology', async () => {
  const calls = [];
  const href = 'http://evil.example/' + DIRS[1];
  const entry = { path: DIRS[0], head: 'HEAD-SHA', branch: 'main', href: href, dir: DIRS[1], query: { path: DIRS[1] } };
  const frame = header(' branch.oid ' + OID, ' branch.head main', ' branch.upstream origin/main', ' branch.ab +4 -0') + '1 M. N... staged.txt\0';
  const workmap = createWorkmapScanner({ run: scripted([frame], calls) });
  const updates = []; const fresh = await workmap.refresh([entry], list => updates.push(list));
  assert.equal(calls.length, 1); assert.equal(calls[0].args[calls[0].args.indexOf('-C') + 1], path.resolve(DIRS[0]));
  assert.deepEqual([calls[0].options.env.GIT_TERMINAL_PROMPT, calls[0].options.env.GIT_OPTIONAL_LOCKS], ['0', '0']);
  for (const key of Object.keys(calls[0].options.env)) assert.ok(!REDIRECT.test(key), key);
  assert.deepEqual(updates, [fresh]);
  assert.deepEqual([fresh[0].path, fresh[0].head, fresh[0].branch, fresh[0].href, fresh[0].dir], [DIRS[0], 'HEAD-SHA', 'main', href, DIRS[1]]);
  assert.deepEqual([fresh[0].git.state, fresh[0].git.staged, fresh[0].git.ahead, fresh[0].git.upstream, fresh[0].git.stale, fresh[0].git.error, typeof fresh[0].git.checkedAt],
    ['dirty', 1, 4, 'origin/main', false, undefined, 'number']);
  assert.deepEqual(workmap.snapshot(), { cacheSize: 1, passes: 1, checks: 1, inFlight: false, ...DEFAULTS, safeDirectory: null });
});

test('refresh: no upstream stays null, the cache suppresses checks, stale flips', async () => {
  const calls = []; let clock = 1000;
  const workmap = createWorkmapScanner({ cacheMs: 1000, now: () => clock, run: scripted([CLEAN, CLEAN], calls) });
  const first = await workmap.refresh([{ path: DIRS[0] }]);
  assert.deepEqual([first[0].git.state, first[0].git.ahead, first[0].git.behind, first[0].git.upstream], ['clean', null, null, null]);
  await workmap.refresh([{ path: DIRS[0] }]);
  assert.deepEqual([calls.length, workmap.snapshot().checks, workmap.snapshot().passes, workmap.decorate([{ path: DIRS[0] }])[0].git.stale], [1, 1, 2, false]);
  clock += 1000;
  assert.equal(workmap.decorate([{ path: DIRS[0] }])[0].git.stale, true);
  await workmap.refresh([{ path: DIRS[0] }]);
  assert.deepEqual([calls.length, workmap.snapshot().checks], [2, 2]);
});

test('refresh: one pass at a time, and a failed git resolves unknown', async () => {
  const calls = [];
  let release;
  const run = args => { calls.push(args); return new Promise(resolve => { release = () => resolve(CLEAN); }); };
  const workmap = createWorkmapScanner({ run: run });
  const inflight = workmap.refresh([{ path: DIRS[0] }]);
  assert.equal(workmap.refresh([{ path: DIRS[0] }]), inflight);   // never overlaps
  assert.equal(workmap.snapshot().inFlight, true);
  release();
  assert.equal((await inflight)[0].git.state, 'clean');
  assert.deepEqual([calls.length, workmap.snapshot().inFlight], [1, false]);
  const failing = createWorkmapScanner({ run: scripted([new Error('git: command failed\u0000bad')], []) });
  const fresh = await failing.refresh([{ path: DIRS[1] }]);
  unknownShape(fresh[0].git);
  assert.deepEqual([fresh[0].git.error, typeof fresh[0].git.checkedAt], ['git: command failed bad', 'number']);
});

test('refresh: concurrency caps a pass and a wedged check is abandoned at the deadline', async () => {
  let active = 0;
  let peak = 0;
  const wide = createWorkmapScanner({ concurrency: 3, run: async () => { active += 1; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active -= 1; return CLEAN; } });
  const fresh = await wide.refresh(DIRS.map(dir => ({ path: dir })));
  assert.equal(peak, 3);
  assert.deepEqual(fresh.map(entry => entry.git.state), ['clean', 'clean', 'clean', 'clean', 'clean']);
  assert.deepEqual([wide.snapshot().checks, wide.snapshot().concurrency], [5, 3]);
  const wedged = createWorkmapScanner({ timeoutMs: 250, run: () => new Promise(() => {}) }); const started = Date.now();
  const stuck = await wedged.refresh([{ path: DIRS[0] }]);
  unknownShape(stuck[0].git);
  assert.equal(stuck[0].git.error, 'git worktree state timed out after 250ms');
  assert.ok(Date.now() - started < 5000);
  assert.equal(wedged.snapshot().inFlight, false);
});

test('bounds: maxWorktrees caps the pass and invalid paths are refused, not probed', async () => {
  const bounded = [];
  const capped = createWorkmapScanner({ maxWorktrees: 2, run: scripted([CLEAN, CLEAN], bounded) });
  const cold = capped.decorate(DIRS.slice(0, 3).map(dir => ({ path: dir })));
  assert.equal(bounded.length, 0);                    // decorate is cache-only: it never spawns
  assert.deepEqual([cold[0].git.error, cold[0].git.checkedAt], ['not checked yet', null]);
  unknownShape(cold[0].git);
  const fresh = await capped.refresh(DIRS.map(dir => ({ path: dir })));
  assert.equal(bounded.length, 2);
  assert.deepEqual([fresh[0].git.state, fresh[1].git.state], ['clean', 'clean']);
  assert.equal(fresh[2].git.error, 'beyond the 2 worktree scan bound');
  const calls = []; const plain = createWorkmapScanner({ run: scripted([CLEAN, CLEAN], calls) });
  const list = [{ path: DIRS[0] }, { path: 'relative/checkout' }, { path: path.join(ROOT, 'missing') }, { path: '' }, { path: 42 }, null, {}, { path: DIRS[3], statSync: 'not a path' }];
  const checked = await plain.refresh(list);
  assert.equal(calls.length, 2);                      // only the two real directories
  assert.deepEqual(checked.map(entry => entry.git.error), [undefined, 'worktree path is not an absolute directory path', 'worktree path is not an available directory', 'worktree path not reported', 'worktree path not reported', 'worktree path not reported', 'worktree path not reported', undefined]);
  assert.deepEqual([checked[7].git.state, checked.length], ['clean', list.length]);   // an extra field changes nothing
  unknownShape(checked[5].git);
});

test('decorate: the synchronous path is lexical only and never probes disk', () => {
  const workmap = createWorkmapScanner({ run: () => { throw new Error('decorate must not spawn git'); } });
  const probes = [];
  const restores = ['statSync', 'lstatSync', 'realpathSync', 'existsSync', 'accessSync'].map(name => {
    const original = fs[name];
    fs[name] = function (...args) { probes.push(name); return original.apply(fs, args); };
    return function () { fs[name] = original; };
  });
  try {
    const decorated = workmap.decorate([{ path: path.join(ROOT, 'missing') }, { path: 'relative/checkout' }, { path: DIRS[0], href: 'http://evil.example/' + DIRS[1] }]);
    assert.deepEqual(probes, []);
    assert.deepEqual(decorated.map(entry => entry.git.error), ['not checked yet', 'worktree path is not an absolute directory path', 'not checked yet']);
    for (const entry of decorated) unknownShape(entry.git);
  } finally {
    for (const restore of restores) restore();
  }
});

test('bounds: unchecked options use the shipped defaults and every option is clamped', () => {
  assert.deepEqual(DEFAULTS, { timeoutMs: 4000, concurrency: 2, maxWorktrees: 32, cacheMs: 60000, maxBuffer: 262144 });
  assert.deepEqual(createWorkmapScanner().snapshot(), { cacheSize: 0, passes: 0, checks: 0, inFlight: false, ...DEFAULTS, safeDirectory: null });
  const nonNumeric = createWorkmapScanner({ timeoutMs: 'slow', concurrency: 'two', maxWorktrees: {}, cacheMs: NaN, maxBuffer: undefined }).snapshot();
  assert.deepEqual([nonNumeric.timeoutMs, nonNumeric.concurrency, nonNumeric.maxWorktrees, nonNumeric.cacheMs, nonNumeric.maxBuffer], [DEFAULTS.timeoutMs, DEFAULTS.concurrency, DEFAULTS.maxWorktrees, DEFAULTS.cacheMs, DEFAULTS.maxBuffer]);
  const clamped = createWorkmapScanner({ timeoutMs: 1, concurrency: 99, maxWorktrees: 0, cacheMs: -5, maxBuffer: 1e9, safeDirectory: '  C:/trusted  ' }).snapshot();
  assert.deepEqual([clamped.timeoutMs, clamped.concurrency, clamped.maxWorktrees, clamped.cacheMs, clamped.maxBuffer, clamped.safeDirectory], [LIMITS.timeoutMs[0], LIMITS.concurrency[1], LIMITS.maxWorktrees[0], LIMITS.cacheMs[0], LIMITS.maxBuffer[1], 'C:/trusted']);
});

test('statusArgs/gitEnv: the only invocation is a read-only status with no redirection', () => {
  const args = statusArgs(DIRS[0], 'C:/trusted');
  for (const flag of ['core.fsmonitor=false', '--no-optional-locks', '--no-pager', 'safe.directory=C:/trusted', 'status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z']) assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(args.indexOf('-C'), args.indexOf('-C') + 3), ['-C', path.resolve(DIRS[0]), 'status']);
  const bare = args.filter(arg => !arg.startsWith('-') && arg !== path.resolve(DIRS[0]) && !/^(core|safe)\./.test(arg));
  assert.deepEqual(bare, ['status']);                 // exactly one git subcommand, and it is a read
  for (const arg of args) assert.ok(!WRITE.test(arg), arg);
  for (const safe of ['', null]) assert.equal(statusArgs(DIRS[0], safe).some(arg => arg.startsWith('safe.directory')), false);
  const base = { PATH: 'keep', GIT_AUTHOR_NAME: 'keep', GIT_TERMINAL_PROMPT: '1', GIT_OPTIONAL_LOCKS: '1', GIT_DIR: 'C:/other/.git', git_work_tree: 'C:/other', GIT_INDEX_FILE: 'i', GIT_COMMON_DIR: 'c', GIT_OBJECT_DIRECTORY: 'o', GIT_ALTERNATE_OBJECT_DIRECTORIES: 'a' };
  const env = gitEnv(base);
  assert.deepEqual([env.GIT_TERMINAL_PROMPT, env.GIT_OPTIONAL_LOCKS, env.PATH, env.GIT_AUTHOR_NAME], ['0', '0', 'keep', 'keep']);
  for (const key of Object.keys(base)) if (REDIRECT.test(key)) assert.equal(key in env, false, key);
  assert.deepEqual([base.GIT_DIR, base.GIT_TERMINAL_PROMPT], ['C:/other/.git', '1']);   // the caller's object is untouched
  assert.equal(gitEnv().GIT_TERMINAL_PROMPT, '0');                                      // the module's own env is hardened
});
