'use strict';

// Focused regressions for cockpit-worktree-inspector.cjs. Almost every run is
// driven through the module's `runGit` seam, so the parsing, trust, membership,
// bound and abort behaviour is exercised without spawning anything. The final
// group builds one disposable temp repository and a linked worktree and runs the
// inspector read-only against it through a recording passthrough of the real
// `spawn`, so the process path itself is covered without touching a user repo.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const {
  worktreeSchema,
  validateWorktreeArgs,
  validateRef,
  runWorktreeInspection,
  resolveInspectedWorktree,
  parseWorktreeListZ,
  parseStatusPorcelainZ,
  parseNameStatus,
  summarizeStatus,
  hardenEnv,
  buildEnv,
  buildGitArgv,
  defaultRunGit,
  hardenResult,
  DEFAULT_REMOTE_BASELINE,
} = require('../src/workspace/cockpit-worktree-inspector.cjs');
const { filterInheritedGitConfig } = require('../src/workspace/cockpit-git-context.cjs');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-wti-'));
const real = fs.realpathSync.native || fs.realpathSync;
const gitPath = value => String(value).replace(/\\/g, '/');
const samePath = (left, right) => gitPath(left).toLowerCase() === gitPath(right).toLowerCase();

function mkdir(name) {
  const directory = path.join(ROOT, name);
  fs.mkdirSync(directory, { recursive: true });
  return real(directory);
}

const SELECTED = mkdir('selected');
const SIBLING = mkdir('sibling');
const FOREIGN = mkdir('foreign');
const ARBITRARY = mkdir('arbitrary');
const COMMON = mkdir('common');
const FOREIGN_COMMON = mkdir('foreign-common');
const MISSING = path.join(ROOT, 'missing');

const HEAD1 = 'a'.repeat(40);
const HEAD2 = 'b'.repeat(40);
const ORIGIN = 'c'.repeat(40);
const MERGE = 'd'.repeat(40);

const SUFFIX = '^{commit}';

// Every git subcommand that writes or can rewrite state; none of them may ever
// reach an argument vector produced by the inspector.
const WRITE_VERB = /^(add|am|apply|branch|checkout|cherry-pick|clean|clone|commit|config|fetch|filter-branch|gc|merge|mv|prune|pull|push|rebase|reset|restore|revert|rm|stash|switch|tag|update-index|update-ref)$/;

function record(row) {
  const parts = ['worktree ' + gitPath(row.path), 'HEAD ' + row.head];
  parts.push(row.branch ? 'branch ' + row.branch : 'detached');
  if (row.bare) parts.push('bare');
  if (row.locked) parts.push('locked' + (row.lockedReason ? ' ' + row.lockedReason : ''));
  if (row.prunable) parts.push('prunable' + (row.prunableReason ? ' ' + row.prunableReason : ''));
  return parts.concat(['']).join('\u0000');
}

function listing(rows) {
  return rows.map(record).join('');
}

function makeGit(spec, calls) {
  return function (args, options) {
    calls.push({ args, options });
    const index = args.indexOf('-C');
    const cwd = args[index + 1];
    const sub = args.slice(index + 2);
    const last = sub[sub.length - 1];
    let reply;
    if (sub[0] === 'rev-parse' && sub[1] === '--git-common-dir') reply = spec.commonDir(cwd);
    else if (sub[0] === 'worktree' && sub[1] === 'list') reply = spec.worktreeList(cwd);
    else if (sub[0] === 'status') reply = spec.status(cwd);
    else if (sub[0] === 'rev-parse' && last === 'HEAD' + SUFFIX) reply = spec.head(cwd);
    else if (sub[0] === 'rev-parse' && last.endsWith(SUFFIX)) reply = spec.ref(cwd, last.slice(0, -SUFFIX.length));
    else if (sub[0] === 'for-each-ref') reply = spec.refs ? spec.refs(cwd) : { stdout: '', code: 0 };
    else if (sub[0] === 'merge-base' && sub[1] === '--is-ancestor') reply = spec.ancestor(cwd);
    else if (sub[0] === 'merge-base') reply = spec.mergeBase(cwd);
    else if (sub[0] === 'rev-list') reply = spec.leftRight(cwd);
    else if (sub[0] === 'diff') reply = spec.diff(cwd);
    else reply = undefined;
    if (reply === undefined) return Promise.reject(new Error('unexpected git call: ' + sub.join(' ')));
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(typeof reply === 'string' ? { stdout: reply, code: 0 } : reply);
  };
}

// Assert the read-only process contract on every recorded call: no write verb,
// `worktree` only ever as `list`, the exact `--no-optional-locks/--no-pager`
// prefix, exactly one exact-path safe.directory with no wildcard, and the
// hardened environment.
function assertReadOnly(calls) {
  assert.ok(calls.length > 0, 'expected at least one git call');
  for (const call of calls) {
    const args = call.args;
    assert.ok(args.includes('--no-optional-locks'), args.join(' '));
    assert.ok(args.includes('--no-pager'), args.join(' '));
    const index = args.indexOf('-C');
    assert.ok(index >= 0, 'every call uses -C');
    const cwd = args[index + 1];
    const sub = args.slice(index + 2);
    assert.ok(!WRITE_VERB.test(sub[0]), 'write verb reached argv: ' + sub.join(' '));
    if (sub[0] === 'worktree') assert.deepEqual(sub.slice(0, 2), ['worktree', 'list'], sub.join(' '));
    const safe = [];
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === '-c' && String(args[i + 1]).startsWith('safe.directory=')) {
        safe.push(String(args[i + 1]).slice('safe.directory='.length));
      }
    }
    assert.deepEqual(safe, [gitPath(cwd)], 'exact safe.directory for ' + cwd);
    for (const value of safe) assert.ok(!value.includes('*'), 'no wildcard trust');
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(call.options.env.GIT_PAGER, 'cat');
    assert.equal(call.options.env.GIT_DIR, undefined);
    assert.equal(call.options.env.GIT_WORK_TREE, undefined);
    assert.equal(call.options.env.GIT_INDEX_FILE, undefined);
    assert.equal(typeof call.options.timeoutMs, 'number');
    assert.equal(typeof call.options.maxBytes, 'number');
  }
}

const BASE_ENV = Object.freeze({ PATH: 'keep-me', GIT_DIR: 'C:/hostile/.git', GIT_CONFIG_PARAMETERS: "'safe.directory=*'" });

test('worktreeSchema is closed and validateWorktreeArgs defaults to inventory', () => {
  assert.equal(worktreeSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(worktreeSchema.properties).sort(), ['baseline', 'operation', 'worktree']);
  assert.deepEqual(worktreeSchema.properties.operation.enum, ['inventory', 'status', 'compare']);
  assert.deepEqual(worktreeSchema.required, []);

  const result = validateWorktreeArgs({});
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { operation: 'inventory', worktree: null, baseline: null });
  assert.ok(Object.isFrozen(result.value));
});

test('validateWorktreeArgs refuses unknown keys, bad operations and wrong-operation baselines', () => {
  assert.equal(validateWorktreeArgs(null).error.code, 'invalid_arguments');
  assert.equal(validateWorktreeArgs([]).error.code, 'invalid_arguments');
  assert.equal(validateWorktreeArgs({ nope: 1 }).error.code, 'unknown_field');
  assert.equal(validateWorktreeArgs({ operation: 'wat' }).error.code, 'invalid_operation');
  assert.equal(validateWorktreeArgs({ operation: 'inventory', baseline: 'main' }).error.code, 'baseline_not_allowed');
  assert.equal(validateWorktreeArgs({ operation: 'status', baseline: 'main' }).error.code, 'baseline_not_allowed');
  assert.equal(validateWorktreeArgs({ operation: 'compare', baseline: 'origin/main' }).ok, true);
});

test('validateWorktreeArgs only accepts a clean absolute worktree path', () => {
  assert.equal(validateWorktreeArgs({ worktree: 'relative/dir' }).error.code, 'invalid_worktree');
  assert.equal(validateWorktreeArgs({ worktree: 'C:/x\u0000y' }).error.code, 'invalid_worktree');
  assert.equal(validateWorktreeArgs({ worktree: '  C:/x' }).error.code, 'invalid_worktree');
  assert.equal(validateWorktreeArgs({ worktree: 42 }).error.code, 'invalid_worktree');
  assert.equal(validateWorktreeArgs({ worktree: 'C:/x\n' }).error.code, 'invalid_worktree');
  const accepted = validateWorktreeArgs({ operation: 'status', worktree: gitPath(SELECTED) });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.worktree, gitPath(SELECTED));
});

test('validateRef refuses flag, whitespace, control and over-long refs', () => {
  assert.equal(validateRef('-x').error.code, 'invalid_ref');
  assert.equal(validateRef('a b').error.code, 'invalid_ref');
  assert.equal(validateRef('a\tb').error.code, 'invalid_ref');
  assert.equal(validateRef('a\u0000b').error.code, 'invalid_ref');
  assert.equal(validateRef('a\nb').error.code, 'invalid_ref');
  assert.equal(validateRef('a'.repeat(201)).error.code, 'ref_too_long');
  assert.equal(validateRef(5).error.code, 'invalid_ref');
  assert.deepEqual(validateRef('origin/main'), { ok: true, value: 'origin/main' });
  assert.equal(validateWorktreeArgs({ operation: 'compare' }).value.baseline, DEFAULT_REMOTE_BASELINE);
  assert.equal(validateWorktreeArgs({ operation: 'compare', baseline: '-evil' }).error.code, 'invalid_ref');
});

test('parseWorktreeListZ keeps spaced paths, branches and locked/prunable flags', () => {
  const text = listing([
    { path: 'C:/a b', head: '1'.repeat(40), branch: 'refs/heads/main' },
    { path: 'C:/c d', head: '2'.repeat(40), locked: true, lockedReason: 'held' },
    { path: 'C:/e', head: '3'.repeat(40), branch: 'refs/heads/x', prunable: true, prunableReason: 'gone' },
  ]);
  const records = parseWorktreeListZ(text);
  assert.deepEqual(records.map(row => row.path), ['C:/a b', 'C:/c d', 'C:/e']);
  assert.equal(records[0].branch, 'refs/heads/main');
  assert.equal(records[1].locked, true);
  assert.equal(records[1].lockedReason, 'held');
  assert.equal(records[1].detached, true);
  assert.equal(records[2].prunable, true);
  assert.equal(records[2].prunableReason, 'gone');
  assert.deepEqual(parseWorktreeListZ(''), []);
  // A records-only body without a worktree line yields nothing.
  assert.deepEqual(parseWorktreeListZ('HEAD 111\u0000branch refs/heads/main\u0000'), []);
});

test('parseStatusPorcelainZ reads NUL records, spaced paths, renames and ignored dirs', () => {
  const body = ['?? a b.txt', ' M tracked.txt', 'R  new name.txt', 'old name.txt', '!! build/', ''].join('\u0000');
  const entries = parseStatusPorcelainZ(body);
  assert.equal(entries.length, 4);
  assert.deepEqual(entries[0], { xy: '??', path: 'a b.txt', from: null });
  assert.deepEqual(entries[1], { xy: ' M', path: 'tracked.txt', from: null });
  assert.deepEqual(entries[2], { xy: 'R ', path: 'new name.txt', from: 'old name.txt' });
  assert.equal(entries[3].xy, '!!');
  assert.equal(entries[3].path, 'build/');
  assert.deepEqual(parseStatusPorcelainZ(''), []);
});

test('summarizeStatus separates the three categories and flags ignored directories', () => {
  const entries = parseStatusPorcelainZ(['?? u', '!! cache/', '!! x.log', ' M t', ''].join('\u0000'));
  const summary = summarizeStatus(entries, 1);
  assert.equal(summary.tracked.count, 1);
  assert.equal(summary.untracked.count, 1);
  assert.equal(summary.ignored.count, 2);
  assert.equal(summary.ignored.truncated, true);
  assert.equal(summary.ignored.names.length, 1);
  assert.equal(summary.ignoredDirectoriesNotInspected, true);
  assert.equal(summary.total, 4);
});

test('hardenEnv strips repository/config/executors but keeps runtime variables', () => {
  const env = hardenEnv({
    PATH: 'keep',
    HOME: 'keep-home',
    GIT_DIR: 'bad',
    GIT_WORK_TREE: 'bad',
    GIT_INDEX_FILE: 'bad',
    GIT_COMMON_DIR: 'bad',
    GIT_CONFIG_PARAMETERS: 'bad',
    GIT_CONFIG_GLOBAL: 'bad',
    GIT_SSH_COMMAND: 'evil',
    GIT_ASKPASS: 'evil',
    GIT_EXTERNAL_DIFF: 'evil',
    GIT_PAGER: 'less',
  });
  assert.equal(env.PATH, 'keep');
  assert.equal(env.HOME, 'keep-home');
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'GIT_EXTERNAL_DIFF']) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(env.GIT_PAGER, 'cat');
});

test('buildEnv carries one exact safe.directory and never a wildcard', () => {
  const base = {
    PATH: 'p',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'ok',
    GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: '*',
  };
  const env = buildEnv(base, filterInheritedGitConfig(base), SELECTED);
  const entries = [];
  for (let index = 0; index < Number(env.GIT_CONFIG_COUNT); index += 1) {
    entries.push([env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]);
  }
  assert.deepEqual(entries, [
    ['user.name', 'ok'],
    ['core.fsmonitor', 'false'],
    ['safe.directory', gitPath(SELECTED)],
  ]);
  assert.ok(!JSON.stringify(entries).includes('*'));
});

test('buildGitArgv is the exact read-only prefix', () => {
  assert.deepEqual(
    buildGitArgv('/tmp/wt', '/tmp/wt', ['status', '--porcelain=v1']),
    ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'safe.directory=/tmp/wt', '-C', '/tmp/wt', 'status', '--porcelain=v1'],
  );
});

/* ------------------------------------------------------- mocked runs ----- */

const DEFAULT_ROWS = Object.freeze([
  { path: SELECTED, head: HEAD1, branch: 'refs/heads/main' },
  { path: SIBLING, head: HEAD2 },
]);

function makeSpec(rows, overrides) {
  const table = rows || DEFAULT_ROWS;
  return Object.assign({
    commonDir: cwd => ({ stdout: gitPath(samePath(cwd, FOREIGN) ? FOREIGN_COMMON : COMMON) + '\n', code: 0 }),
    worktreeList: () => ({ stdout: listing(table), code: 0 }),
    head: cwd => ({ stdout: (samePath(cwd, SIBLING) ? HEAD2 : HEAD1) + '\n', code: 0 }),
    ref: (cwd, name) => {
      if (name === 'refs/heads/main') return { stdout: HEAD1 + '\n', code: 0 };
      if (name === 'origin/main' || name === 'refs/remotes/origin/main') return { stdout: ORIGIN + '\n', code: 0 };
      return { stdout: '', code: 1 };
    },
    refs: () => ({ stdout: 'refs/heads/main\nrefs/remotes/origin/main\n', code: 0 }),
    status: cwd => ({ stdout: samePath(cwd, SIBLING) ? ['?? sib.txt', '!! build/', ''].join('\u0000') : '', code: 0 }),
    mergeBase: () => ({ stdout: MERGE + '\n', code: 0 }),
    ancestor: () => ({ stdout: '', code: 0 }),
    leftRight: () => ({ stdout: '2\t3\n', code: 0 }),
    diff: () => ({ stdout: 'M\tfile one.txt\nA\tnew.txt\nR100\told.txt\trenamed.txt\n', code: 0 }),
  }, overrides || {});
}

test('inventory lists registered worktrees, counts a missing tree and stays read-only', async () => {
  const rows = DEFAULT_ROWS.concat([{ path: MISSING, head: HEAD1, branch: 'refs/heads/gone', prunable: true, prunableReason: 'gone' }]);
  const calls = [];
  const run = await runWorktreeInspection({
    arguments: { operation: 'inventory' },
    worktree: SELECTED,
    runGit: makeGit(makeSpec(rows), calls),
    baseEnv: BASE_ENV,
    now: () => 0,
  });
  assert.equal(run.status, 'completed');
  assert.equal(run.kind, 'inventory');

  const out = JSON.parse(run.text);
  assert.equal(out.operation, 'inventory');
  assert.equal(out.root, gitPath(SELECTED));
  assert.equal(out.observedAt, new Date(0).toISOString());
  assert.equal(out.refs.main, HEAD1);
  assert.equal(out.refs.originMain, ORIGIN);
  assert.match(out.refs.label, /LOCAL refs only/);
  assert.equal(out.registered.length, 3);
  assert.equal(out.completeness.complete, false);
  assert.equal(out.completeness.missing.length, 1);
  assert.equal(out.completeness.inspectedCount, 2);

  const sibling = out.registered.find(row => row.path === gitPath(SIBLING));
  assert.ok(sibling.status, 'sibling status was inspected');
  assert.equal(sibling.status.untracked.count, 1);
  assert.equal(sibling.status.ignored.count, 1);
  assert.equal(sibling.status.ignoredDirectoriesNotInspected, true);

  const missing = out.registered.find(row => row.path === gitPath(MISSING));
  assert.equal(missing.missing, true);
  assert.equal(missing.prunable, true);
  assert.equal(missing.prunableReason, 'gone');

  assertReadOnly(calls);
});

test('status reports one registered sibling tree with bounded names', async () => {
  const calls = [];
  const run = await runWorktreeInspection({
    arguments: { operation: 'status', worktree: gitPath(SIBLING) },
    worktree: SELECTED,
    runGit: makeGit(makeSpec(), calls),
    baseEnv: BASE_ENV,
  });
  assert.equal(run.status, 'completed');
  const out = JSON.parse(run.text);
  assert.equal(out.operation, 'status');
  assert.equal(out.worktree, gitPath(SIBLING));
  assert.equal(out.head, HEAD2);
  assert.equal(out.detached, true);
  assert.equal(out.status.untracked.count, 1);
  assert.equal(out.status.ignored.count, 1);
  assert.equal(out.status.ignoredDirectoriesNotInspected, true);
  assertReadOnly(calls);
});

test('compare resolves the baseline locally and runs only fixed-arg commands', async () => {
  const calls = [];
  const run = await runWorktreeInspection({
    arguments: { operation: 'compare' },
    worktree: SELECTED,
    runGit: makeGit(makeSpec(), calls),
    baseEnv: BASE_ENV,
  });
  assert.equal(run.status, 'completed');
  const out = JSON.parse(run.text);
  assert.equal(out.baseline.ref, 'origin/main');
  assert.equal(out.baseline.fullSHA, ORIGIN);
  assert.match(out.baseline.label, /LOCAL ref/);
  assert.equal(out.head, HEAD1);
  assert.equal(out.mergeBase, MERGE);
  assert.equal(out.ancestor, true);
  assert.deepEqual(out.leftRight, { behind: 2, ahead: 3 });
  assert.deepEqual(out.files, [
    { status: 'M', path: 'file one.txt' },
    { status: 'A', path: 'new.txt' },
    { status: 'R100', path: 'renamed.txt', from: 'old.txt' },
  ]);
  const diff = calls.find(call => call.args.includes('diff'));
  assert.ok(diff.args.includes('--no-ext-diff'));
  assert.ok(diff.args.includes('--no-textconv'));
  assert.ok(diff.args.includes('--name-status'));
  assertReadOnly(calls);
});

test('parseNameStatus reads added, modified, renamed and deleted entries', () => {
  assert.deepEqual(parseNameStatus('M\ta\nA\tb\nR100\told\tnew\nD\tc\n'), [
    { status: 'M', path: 'a' },
    { status: 'A', path: 'b' },
    { status: 'R100', path: 'new', from: 'old' },
    { status: 'D', path: 'c' },
  ]);
  assert.deepEqual(parseNameStatus(''), []);
});

test('resolveInspectedWorktree accepts a registered sibling and refuses the rest', async () => {
  const accepted = await resolveInspectedWorktree({
    worktree: SELECTED,
    requestedWorktree: SIBLING,
    runGit: makeGit(makeSpec(), []),
    baseEnv: BASE_ENV,
  });
  assert.deepEqual(accepted, { ok: true, worktree: SIBLING });

  const def = await resolveInspectedWorktree({ worktree: SELECTED, runGit: makeGit(makeSpec(), []), baseEnv: BASE_ENV });
  assert.deepEqual(def, { ok: true, worktree: SELECTED });

  const arbitrary = await resolveInspectedWorktree({
    worktree: SELECTED, requestedWorktree: ARBITRARY, runGit: makeGit(makeSpec(), []), baseEnv: BASE_ENV,
  });
  assert.equal(arbitrary.ok, false);
  assert.equal(arbitrary.error.code, 'worktree_not_registered');

  const absent = await resolveInspectedWorktree({
    worktree: SELECTED, requestedWorktree: MISSING, runGit: makeGit(makeSpec(), []), baseEnv: BASE_ENV,
  });
  assert.equal(absent.error.code, 'worktree_not_found');

  const rowsWithForeign = DEFAULT_ROWS.concat([{ path: FOREIGN, head: HEAD1 }]);
  const external = await resolveInspectedWorktree({
    worktree: SELECTED, requestedWorktree: FOREIGN, runGit: makeGit(makeSpec(rowsWithForeign), []), baseEnv: BASE_ENV,
  });
  assert.equal(external.error.code, 'repo_mismatch');

  const relative = await resolveInspectedWorktree({
    worktree: SELECTED, requestedWorktree: 'sibling', runGit: makeGit(makeSpec(), []), baseEnv: BASE_ENV,
  });
  assert.equal(relative.error.code, 'worktree_not_absolute');
});

const JUNCTION = path.join(ROOT, 'junction');
let junctionReady = false;
try {
  fs.symlinkSync(FOREIGN, JUNCTION, 'junction');
  junctionReady = true;
} catch {
  junctionReady = false;
}

test('a junction that resolves outside the registration set is refused', { skip: !junctionReady }, async () => {
  const refused = await resolveInspectedWorktree({
    worktree: SELECTED, requestedWorktree: JUNCTION, runGit: makeGit(makeSpec(), []), baseEnv: BASE_ENV,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'worktree_not_registered');
});

test('inventory marks itself incomplete when the status caps bite', async () => {
  const rows = [SELECTED, SIBLING, ARBITRARY].map((entry, index) => ({ path: entry, head: HEAD1, branch: 'refs/heads/b' + index }));
  const run = await runWorktreeInspection({
    arguments: { operation: 'inventory' },
    worktree: SELECTED,
    maxStatusTrees: 1,
    runGit: makeGit(makeSpec(rows), []),
    baseEnv: BASE_ENV,
  });
  const out = JSON.parse(run.text);
  assert.equal(out.completeness.complete, false);
  assert.equal(out.completeness.inspectedCount, 1);
  assert.equal(out.completeness.truncated, true);
});

test('inventory caps the number of registered trees it inspects', async () => {
  const rows = [SELECTED, SIBLING, ARBITRARY].map((entry, index) => ({ path: entry, head: HEAD1, branch: 'refs/heads/b' + index }));
  const run = await runWorktreeInspection({
    arguments: { operation: 'inventory' },
    worktree: SELECTED,
    maxTrees: 1,
    runGit: makeGit(makeSpec(rows), []),
    baseEnv: BASE_ENV,
  });
  const out = JSON.parse(run.text);
  assert.equal(out.completeness.truncated, true);
  assert.equal(out.completeness.complete, false);
});

test('a timed-out git command becomes a bounded timeout result', async () => {
  const runGit = () => Promise.resolve({ stdout: '', code: null, timedOut: true });
  const run = await runWorktreeInspection({ arguments: { operation: 'inventory' }, worktree: SELECTED, runGit, baseEnv: BASE_ENV });
  assert.equal(run.status, 'timeout');
  assert.equal(JSON.parse(run.text).error.code, 'timeout');
});

test('an aborted caller yields a cancelled result without spawning git', async () => {
  const controller = new AbortController();
  controller.abort();
  const calls = [];
  const run = await runWorktreeInspection({
    arguments: { operation: 'inventory' },
    worktree: SELECTED,
    signal: controller.signal,
    runGit: makeGit(makeSpec(), calls),
    baseEnv: BASE_ENV,
  });
  assert.equal(run.status, 'cancelled');
  assert.equal(calls.length, 0);
});

test('oversized git output becomes an explicit error', async () => {
  const runGit = () => Promise.resolve({ stdout: '', code: null, outputLimit: true });
  const run = await runWorktreeInspection({ arguments: { operation: 'inventory' }, worktree: SELECTED, runGit, baseEnv: BASE_ENV });
  assert.equal(run.status, 'error');
  assert.equal(JSON.parse(run.text).error.code, 'output_limit');
});

test('runWorktreeInspection returns an error run for invalid arguments without spawning', async () => {
  const run = await runWorktreeInspection({
    arguments: { operation: 'nope' },
    worktree: SELECTED,
    runGit: () => { throw new Error('must not spawn'); },
  });
  assert.equal(run.status, 'error');
  assert.equal(run.kind, null);
  assert.equal(JSON.parse(run.text).error.code, 'invalid_operation');
});

test('hardenResult keeps the text under the byte bound and valid JSON', () => {
  const big = {
    operation: 'inventory',
    registered: Array.from({ length: 400 }, (unused, index) => ({
      path: '/tmp/'.repeat(40) + index,
      status: { tracked: { names: ['a'.repeat(200), 'b'.repeat(200), 'c'.repeat(200)] } },
    })),
  };
  const text = hardenResult(big, 32768);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 32768);
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, true);
});

test('hardenResult reduction flips completeness and drops names before entries', () => {
  const names = Array.from({ length: 10 }, (unused, index) => 'n'.repeat(200) + index);
  const registered = Array.from({ length: 12 }, (unused, index) => ({
    path: 'C:/wt/' + index,
    canonical: 'C:/wt/' + index,
    head: 'a'.repeat(40),
    status: {
      tracked: { count: 10, names: names.slice(), truncated: false },
      untracked: { count: 10, names: names.slice(), truncated: false },
      ignored: { count: 10, names: names.slice(), truncated: false },
    },
  }));
  const value = {
    operation: 'inventory',
    registered,
    completeness: {
      complete: true,
      registeredCount: registered.length,
      inspectedCount: registered.length,
      inaccessible: [],
      missing: [],
      truncated: false,
      budgetExhausted: false,
      causes: ['nothing was truncated'],
    },
  };
  const text = hardenResult(value, 16384);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 16384);
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, true);
  assert.ok(typeof parsed.truncatedReason === 'string' && parsed.truncatedReason.length > 0);
  assert.equal(parsed.completeness.complete, false);
  assert.equal(parsed.completeness.truncated, true);
  // Counts and the explicit reason survive; only bounded name lists are gone.
  assert.equal(parsed.completeness.registeredCount, registered.length);
  assert.equal(parsed.completeness.inspectedCount, registered.length);
  assert.equal(parsed.registered.length, registered.length);
  assert.equal(parsed.registered[0].status.tracked.names.length, 0);
  assert.equal(parsed.registered[0].status.tracked.count, 10);
});

test('validation and a run never mutate the caller arguments', async () => {
  const raw = { operation: 'status', worktree: gitPath(SIBLING) };
  const snapshot = JSON.stringify(raw);
  const validation = validateWorktreeArgs(raw);
  assert.equal(validation.ok, true);
  assert.ok(Object.isFrozen(validation.value));
  const run = await runWorktreeInspection({ arguments: raw, worktree: SELECTED, runGit: makeGit(makeSpec(), []), baseEnv: BASE_ENV });
  assert.equal(run.status, 'completed');
  assert.equal(JSON.stringify(raw), snapshot);
});

/* --------------------------------------------------- real temp fixture ---- */

let gitAvailable = false;
try {
  const probe = spawnSync('git', ['--version'], { encoding: 'utf8' });
  gitAvailable = !probe.error && probe.status === 0;
} catch {
  gitAvailable = false;
}

function git(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (result.stderr || result.stdout || ''));
  return result.stdout;
}

let fixture = null;
function buildFixture() {
  if (fixture) return fixture;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-wti-real-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'wti@example.invalid'], repo);
  git(['config', 'user.name', 'WTI Fixture'], repo);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init'], repo);
  const sibling = path.join(root, 'sibling');
  git(['worktree', 'add', '-q', '-b', 'feature', sibling], repo);
  // `os.tmpdir()` can hand back an 8.3 short path; the inspector canonicalises
  // every path, so the fixture stores canonical paths to compare against.
  fixture = { root, repo: real(repo), sibling: real(sibling) };
  return fixture;
}

function snapshot(worktrees) {
  const state = {};
  for (const worktree of worktrees) {
    state[worktree] = {
      head: git(['rev-parse', 'HEAD'], worktree).trim(),
      status: git(['status', '--porcelain=v1', '-z'], worktree),
      refs: git(['for-each-ref', '--format=%(refname) %(objectname)'], worktree),
    };
  }
  return state;
}

function recordingSpawn(calls) {
  return (command, args, options) => {
    calls.push({ args, options });
    return spawn(command, args, options);
  };
}

test('real fixture: resolve, inventory, status and compare are read-only and correct', { skip: !gitAvailable }, async () => {
  const { repo, sibling } = buildFixture();
  // One commit on main after the sibling branch was created, so a real
  // baseline comparison exercises merge-base, is-ancestor, left-right and diff.
  fs.writeFileSync(path.join(repo, 'MAIN_ONLY.txt'), 'main only\n');
  git(['add', 'MAIN_ONLY.txt'], repo);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'main-only'], repo);
  const mainHead = git(['rev-parse', 'HEAD'], repo).trim();
  const before = snapshot([repo, sibling]);

  const resolved = await resolveInspectedWorktree({ worktree: repo, requestedWorktree: sibling, baseEnv: process.env });
  assert.equal(resolved.ok, true);
  assert.ok(samePath(resolved.worktree, sibling));

  const inventoryCalls = [];
  const inventory = await runWorktreeInspection({
    arguments: { operation: 'inventory' },
    worktree: repo,
    spawn: recordingSpawn(inventoryCalls),
    baseEnv: process.env,
  });
  assert.equal(inventory.status, 'completed');
  const inventoryOut = JSON.parse(inventory.text);
  assert.ok(inventoryOut.registered.length >= 2);
  assert.ok(inventoryOut.registered.some(row => row.canonical && samePath(row.canonical, sibling)));
  assert.equal(inventoryOut.completeness.complete, true);
  assert.equal(typeof inventoryOut.metadata.refCount, 'number');
  assertReadOnly(inventoryCalls);

  const statusCalls = [];
  const status = await runWorktreeInspection({
    arguments: { operation: 'status', worktree: sibling },
    worktree: repo,
    spawn: recordingSpawn(statusCalls),
    baseEnv: process.env,
  });
  assert.equal(status.status, 'completed');
  const statusOut = JSON.parse(status.text);
  assert.equal(statusOut.head, git(['rev-parse', 'HEAD'], sibling).trim());
  assert.equal(statusOut.complete, true);
  assertReadOnly(statusCalls);

  const compareCalls = [];
  const compare = await runWorktreeInspection({
    arguments: { operation: 'compare' },
    worktree: repo,
    spawn: recordingSpawn(compareCalls),
    baseEnv: process.env,
  });
  assert.equal(compare.status, 'completed');
  const compareOut = JSON.parse(compare.text);
  assert.equal(compareOut.head, git(['rev-parse', 'HEAD'], repo).trim());
  // No origin/main exists in a fresh temp fixture, so the baseline is unresolved
  // and compare says so honestly rather than inventing a sha.
  assert.equal(compareOut.baseline.fullSHA, null);
  assert.equal(compareOut.complete, false);
  assertReadOnly(compareCalls);

  const baselineCalls = [];
  const baseline = await runWorktreeInspection({
    arguments: { operation: 'compare', worktree: sibling, baseline: 'main' },
    worktree: repo,
    spawn: recordingSpawn(baselineCalls),
    baseEnv: process.env,
  });
  assert.equal(baseline.status, 'completed');
  const baselineOut = JSON.parse(baseline.text);
  assert.equal(baselineOut.baseline.fullSHA, mainHead);
  assert.equal(baselineOut.head, git(['rev-parse', 'HEAD'], sibling).trim());
  assert.equal(baselineOut.ancestor, false);
  assert.deepEqual(baselineOut.leftRight, { behind: 1, ahead: 0 });
  assert.equal(baselineOut.complete, true);
  assert.ok(baselineOut.files.some(entry => entry.status === 'D' && entry.path === 'MAIN_ONLY.txt'));
  assert.equal(baselineCalls.filter(call => call.args.includes('diff')).length, 1);
  assertReadOnly(baselineCalls);

  const after = snapshot([repo, sibling]);
  assert.deepEqual(after, before);
});

/* ------------------------------------------- owned-process teardown ------ */

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroyed = false;
  child.stderr.destroyed = false;
  child.stdout.destroy = () => { child.stdout.destroyed = true; };
  child.stderr.destroy = () => { child.stderr.destroyed = true; };
  return child;
}

function recordingKill(calls) {
  return (command, args, options) => {
    const killer = new EventEmitter();
    killer.kill = () => { killer.killed = true; return true; };
    killer.unref = () => { killer.unrefed = true; };
    calls.push({ command, args, options, killer });
    return killer;
  };
}

test('defaultRunGit timeout kills only the owned git PID tree and drains stdio', async () => {
  const child = fakeChild(4242);
  const kills = [];
  const result = await defaultRunGit(() => child, ['--no-pager', 'status'], {
    timeoutMs: 5, maxBytes: 1024, platform: 'win32', spawnKill: recordingKill(kills),
  });
  assert.equal(result.timedOut, true);
  assert.equal(kills.length, 1);
  assert.equal(kills[0].command, 'taskkill');
  assert.deepEqual(kills[0].args, ['/pid', '4242', '/T', '/F']);
  assert.equal(kills[0].options.shell, false);
  assert.equal(kills[0].options.windowsHide, true);
  assert.equal(kills[0].killer.unrefed, true, 'the bounded kill helper is unrefed');
  assert.ok(!/image|name/i.test(kills[0].args.join(' ')), 'never a name-based kill');
  assert.equal(child.stdout.destroyed, true, 'owned stdout is destroyed');
  assert.equal(child.stderr.destroyed, true, 'owned stderr is destroyed');
  // The direct kill waits for taskkill to finish walking the owned tree.
  assert.equal(child.killed, false, 'no direct kill before the helper settles');
  kills[0].killer.emit('close', 0);
  assert.equal(child.killed, true, 'the git child is signalled only after the helper finishes');
});

test('defaultRunGit orders the direct child kill strictly after the taskkill helper settles', async () => {
  const order = [];
  const child = fakeChild(4242);
  child.kill = () => { order.push('child-kill'); child.killed = true; return true; };
  const kills = [];
  const spawnKill = (command, args, options) => {
    order.push('helper-spawn');
    return recordingKill(kills)(command, args, options);
  };
  const result = await defaultRunGit(() => child, ['--no-pager', 'status'], {
    timeoutMs: 5, maxBytes: 1024, platform: 'win32', spawnKill,
  });
  assert.equal(result.timedOut, true);
  assert.deepEqual(order, ['helper-spawn'], 'the parent is not killed before the helper has its chance');
  kills[0].killer.emit('close', 0);
  assert.deepEqual(order, ['helper-spawn', 'child-kill']);
});

test('defaultRunGit falls back to the direct kill when the helper errors or hits its bound', async () => {
  // Helper errors (e.g. taskkill is unavailable): fall back once, after the error.
  const errChild = fakeChild(11);
  const errKills = [];
  await defaultRunGit(() => errChild, ['--no-pager', 'status'], {
    timeoutMs: 5, maxBytes: 1024, platform: 'win32', spawnKill: recordingKill(errKills),
  });
  assert.equal(errChild.killed, false);
  errKills[0].killer.emit('error', new Error('taskkill missing'));
  assert.equal(errChild.killed, true, 'fallback fires after a helper error');

  // Helper never settles: the short bound still yields a direct fallback kill.
  const slowChild = fakeChild(12);
  const slowKills = [];
  await defaultRunGit(() => slowChild, ['--no-pager', 'status'], {
    timeoutMs: 5, maxBytes: 1024, platform: 'win32', killHelperMs: 20, spawnKill: recordingKill(slowKills),
  });
  assert.equal(slowChild.killed, false);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(slowChild.killed, true, 'fallback fires after the bounded helper timeout');
});

test('defaultRunGit abort tears down the owned tree promptly', async () => {
  const child = fakeChild(99);
  const kills = [];
  const controller = new AbortController();
  const pending = defaultRunGit(() => child, ['--no-pager', 'status'], {
    timeoutMs: 60000, maxBytes: 1024, platform: 'win32', spawnKill: recordingKill(kills), signal: controller.signal,
  });
  controller.abort();
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.deepEqual(kills[0].args, ['/pid', '99', '/T', '/F']);
  assert.equal(child.stdout.destroyed, true);
});

test('defaultRunGit absorbs late child errors and closes after teardown', async () => {
  const child = fakeChild(7);
  const result = await defaultRunGit(() => child, ['--no-pager', 'status'], {
    timeoutMs: 5, maxBytes: 1024, platform: 'linux',
  });
  assert.equal(result.timedOut, true);
  // The promise already settled; a late error/close must not throw or re-settle.
  assert.doesNotThrow(() => child.emit('error', new Error('late EPIPE')));
  assert.doesNotThrow(() => child.emit('close', 0));
});

/* ------------------------------------------- inventory continuation ------ */

test('inventory keeps inspecting after a per-command timeout instead of blaming the aggregate', async () => {
  const rows = [SELECTED, SIBLING, ARBITRARY].map((entry, index) => ({ path: entry, head: HEAD1, branch: 'refs/heads/b' + index }));
  const calls = [];
  const baseGit = makeGit(makeSpec(rows), calls);
  let injected = false;
  const runGit = (args, options) => {
    const index = args.indexOf('-C');
    const cwd = args[index + 1];
    const sub = args.slice(index + 2);
    if (sub[0] === 'status' && !injected && samePath(cwd, SIBLING)) {
      injected = true;
      return Promise.resolve({ stdout: '', code: null, timedOut: true });
    }
    return baseGit(args, options);
  };
  const run = await runWorktreeInspection({ arguments: { operation: 'inventory' }, worktree: SELECTED, runGit, baseEnv: BASE_ENV });
  assert.equal(run.status, 'completed');
  const out = JSON.parse(run.text);
  const sibling = out.registered.find(row => row.path === gitPath(SIBLING));
  assert.equal(sibling.inaccessible, true);
  assert.match(sibling.error, /^timeout:/);
  // The next entry was still inspected, and the aggregate budget is not blamed.
  const arbitrary = out.registered.find(row => row.path === gitPath(ARBITRARY));
  assert.ok(arbitrary.status, 'kept inspecting entries after the slow one');
  assert.ok(arbitrary.status.untracked, 'the later entry carries a real status summary');
  assert.equal(out.completeness.budgetExhausted, false);
  assert.equal(out.completeness.truncated, false);
  assert.equal(out.completeness.perCommandTimeouts, 1);
  assert.equal(out.completeness.cancelled, false);
  assert.equal(out.completeness.complete, false);
  assert.ok(out.completeness.causes.some(cause => /per-command time budget/.test(cause)));
});

test('an abort during inventory stops promptly and reports cancelled', async () => {
  const rows = [SELECTED, SIBLING, ARBITRARY].map((entry, index) => ({ path: entry, head: HEAD1, branch: 'refs/heads/b' + index }));
  const calls = [];
  const baseGit = makeGit(makeSpec(rows), calls);
  const controller = new AbortController();
  let statusCalls = 0;
  const runGit = (args, options) => {
    const index = args.indexOf('-C');
    const sub = args.slice(index + 2);
    if (sub[0] === 'status') {
      statusCalls += 1;
      if (controller.signal.aborted) return baseGit(args, options);
      controller.abort();
      return Promise.resolve({ stdout: '', code: null, aborted: true });
    }
    return baseGit(args, options);
  };
  const run = await runWorktreeInspection({
    arguments: { operation: 'inventory' }, worktree: SELECTED, signal: controller.signal, runGit, baseEnv: BASE_ENV,
  });
  assert.equal(run.status, 'cancelled');
  const out = JSON.parse(run.text);
  assert.equal(out.completeness.cancelled, true);
  assert.equal(out.completeness.complete, false);
  assert.equal(statusCalls, 1, 'stopped after the aborted command');
  assert.equal(out.completeness.budgetExhausted, false);
});
