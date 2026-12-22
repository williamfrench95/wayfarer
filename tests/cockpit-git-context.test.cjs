'use strict';

// Focused regressions for cockpit-git-context.cjs. Every git call in the unit
// tests is injected, so they spawn nothing and touch only their own throwaway
// temp-root fixtures. The final smoke is real but read-only: `rev-parse`,
// `worktree list` and `config --get-all` on this worktree (and, only when the
// owning account differs from the sandbox account, on one already-discovered
// registration). It writes no repository content, index, refs or config.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const {
  buildGitChildEnv,
  gitSafeDirectoryGuidance,
  parseWorktreeList,
  filterInheritedGitConfig,
  DEFAULTS,
  LIMITS,
} = require('../src/workspace/cockpit-git-context.cjs');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-git-context-'));
const real = fs.realpathSync.native || fs.realpathSync;
const mkdir = name => {
  const directory = path.join(ROOT, name);
  fs.mkdirSync(directory, { recursive: true });
  return real(directory);
};
const SELECTED = mkdir('selected');
const SIBLING = mkdir('sibling');
const FOREIGN = mkdir('foreign');
const COMMON = mkdir('common');
const OTHER_COMMON = mkdir('other-common');
// A main worktree whose own `rev-parse --git-common-dir` prints the relative
// `.git`, exactly what git reports for the main checkout (not a linked one).
const MAIN = mkdir('main');
const MAIN_GIT = mkdir('main/.git');
const MISSING = path.join(ROOT, 'missing');
const gitPath = value => String(value).replace(/\\/g, '/');
const samePath = (left, right) => gitPath(left).toLowerCase() === gitPath(right).toLowerCase();

// git subcommands that write; none of them may ever reach an argument vector.
const WRITE = /^(add|am|apply|checkout|cherry-pick|clean|clone|commit|fetch|gc|merge|mv|prune|pull|push|rebase|reset|restore|revert|rm|stash|switch|tag|update-index|update-ref)$/;

function worktrees(paths) {
  return paths
    .map(directory => ['worktree ' + gitPath(directory), 'HEAD 1111111111111111111111111111111111111111', 'detached', ''].join('\n'))
    .join('\n');
}

function scripted(frames, calls) {
  return function (args, options) {
    calls.push({ args, options });
    if (frames.length === 0) return Promise.reject(new Error('unexpected git call: ' + args.join(' ')));
    const frame = frames.shift();
    return frame instanceof Error ? Promise.reject(frame) : Promise.resolve(frame);
  };
}

function safeValues(calls) {
  const values = [];
  for (const call of calls) {
    for (let index = 0; index < call.args.length - 1; index += 1) {
      if (call.args[index] === '-c' && String(call.args[index + 1]).startsWith('safe.directory=')) {
        values.push(String(call.args[index + 1]).slice('safe.directory='.length));
      }
    }
  }
  return values;
}

function argv(directory, safeDirectory, subcommand) {
  const args = ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false'];
  if (safeDirectory) args.push('-c', 'safe.directory=' + gitPath(safeDirectory));
  args.push('-C', directory);
  return args.concat(subcommand);
}

function assertReadOnlyCalls(calls) {
  for (const call of calls) {
    assert.ok(call.args.includes('--no-optional-locks'), call.args.join(' '));
    assert.ok(call.args.includes('--no-pager'), call.args.join(' '));
    const subcommand = call.args[call.args.indexOf('-C') + 2];
    assert.ok(typeof subcommand === 'string' && subcommand.length > 0, call.args.join(' '));
    for (const argument of call.args) assert.ok(!WRITE.test(argument), argument);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(call.options.windowsHide, true);
    assert.equal(typeof call.options.timeoutMs, 'number');
    assert.equal(typeof call.options.maxBuffer, 'number');
  }
}

test('parseWorktreeList: porcelain and -z listings yield only worktree paths', () => {
  const porcelain = ['worktree C:/a', 'HEAD 111', 'branch refs/heads/main', '', 'worktree C:/b c', 'HEAD 222', 'detached', ''].join('\n');
  assert.deepEqual(parseWorktreeList(porcelain), ['C:/a', 'C:/b c']);
  assert.deepEqual(parseWorktreeList('worktree C:/a\u0000HEAD 111\u0000worktree C:/b\u0000'), ['C:/a', 'C:/b']);
  assert.deepEqual(parseWorktreeList('HEAD 111\u0000branch refs/heads/main\u0000'), []);
  assert.deepEqual(parseWorktreeList(''), []);
  assert.deepEqual(parseWorktreeList(null), []);
});

test('filterInheritedGitConfig: harmless entries survive, trust-expanding and malformed ones do not', () => {
  const mixed = {
    GIT_CONFIG_COUNT: '5',
    GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Keep Me',
    GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: '*',
    GIT_CONFIG_KEY_2: 'core.sshCommand', GIT_CONFIG_VALUE_2: 'evil',
    GIT_CONFIG_KEY_3: 'broken key', GIT_CONFIG_VALUE_3: 'x',
    GIT_CONFIG_KEY_4: 'core.autocrlf',
    GIT_CONFIG_KEY_5: 'user.email', GIT_CONFIG_VALUE_5: 'beyond-count@example.com',
  };
  assert.deepEqual(filterInheritedGitConfig(mixed), [{ key: 'user.name', value: 'Keep Me' }]);
  assert.deepEqual(filterInheritedGitConfig({}), []);
  assert.deepEqual(filterInheritedGitConfig({ GIT_CONFIG_COUNT: 'lots', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'x' }), []);
  assert.deepEqual(filterInheritedGitConfig({ GIT_CONFIG_COUNT: '0' }), []);
  assert.deepEqual(filterInheritedGitConfig({ GIT_CONFIG_COUNT: '-1' }), []);
  assert.deepEqual(filterInheritedGitConfig({ GIT_CONFIG_COUNT: '65' }), []);
  const dropped = {
    GIT_CONFIG_COUNT: '9',
    GIT_CONFIG_KEY_0: 'Include.path', GIT_CONFIG_VALUE_0: 'C:/evil',
    GIT_CONFIG_KEY_1: 'IncludeIf.gitdir:C:/**.path', GIT_CONFIG_VALUE_1: 'C:/evil',
    GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: 'evil',
    GIT_CONFIG_KEY_3: 'GPG.program', GIT_CONFIG_VALUE_3: 'evil',
    GIT_CONFIG_KEY_4: 'core.pager', GIT_CONFIG_VALUE_4: 'evil',
    GIT_CONFIG_KEY_5: 'core.fsmonitor', GIT_CONFIG_VALUE_5: 'evil',
    GIT_CONFIG_KEY_6: 'sequence.editor', GIT_CONFIG_VALUE_6: 'evil',
    GIT_CONFIG_KEY_7: 'diff.foo.textconv', GIT_CONFIG_VALUE_7: 'evil',
    GIT_CONFIG_KEY_8: 'core.hooksPath', GIT_CONFIG_VALUE_8: 'evil',
  };
  assert.deepEqual(filterInheritedGitConfig(dropped), []);
  assert.deepEqual(
    filterInheritedGitConfig({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'bad\u0000key', GIT_CONFIG_VALUE_1: 'x' }),
    [{ key: 'core.autocrlf', value: 'false' }],
  );
});

test('buildGitChildEnv: mocked git, exact trust env, same-common-dir validation, no wildcard', async () => {
  const calls = [];
  const base = {
    PATH: 'keep-me',
    GIT_PAGER: 'cat',
    GIT_DIR: 'C:/hostile/.git',
    GIT_WORK_TREE: 'C:/hostile',
    GIT_INDEX_FILE: 'C:/hostile/index',
    GIT_COMMON_DIR: 'C:/hostile/common',
    GIT_OBJECT_DIRECTORY: 'C:/hostile/objects',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: 'C:/hostile/alt',
    GIT_CONFIG_PARAMETERS: "'safe.directory=*'",
    GIT_CONFIG_GLOBAL: 'C:/hostile/gitconfig',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Keep Me',
    GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: 'C:/dev/.audit-worktrees/feat-dashboard/*',
  };
  const runner = scripted([
    'true\n' + gitPath(SELECTED) + '\n' + gitPath(COMMON) + '\n',
    worktrees([SELECTED, SIBLING, FOREIGN, MISSING]),
    gitPath(COMMON),
    gitPath(OTHER_COMMON),
  ], calls);
  const context = await buildGitChildEnv({
    worktree: SELECTED,
    baseEnv: base,
    runGit: runner,
    timeoutMs: 99999,
    maxBuffer: 1,
    maxWorktrees: 99,
  });

  assert.deepEqual(context.safeDirectories, [SELECTED, SIBLING]);
  assert.equal(samePath(context.worktree, SELECTED), true);
  assert.deepEqual(
    [context.truncated, context.timeoutMs, context.maxBuffer, context.maxWorktrees],
    [false, LIMITS.timeoutMs[1], LIMITS.maxBuffer[0], LIMITS.maxWorktrees[1]],
  );
  assert.equal(context.env.GIT_CONFIG_COUNT, '4');
  assert.deepEqual(
    [context.env.GIT_CONFIG_KEY_0, context.env.GIT_CONFIG_VALUE_0, context.env.GIT_CONFIG_KEY_1, context.env.GIT_CONFIG_VALUE_1, context.env.GIT_CONFIG_KEY_2, context.env.GIT_CONFIG_VALUE_2, context.env.GIT_CONFIG_KEY_3, context.env.GIT_CONFIG_VALUE_3],
    ['user.name', 'Keep Me', 'core.fsmonitor', 'false', 'safe.directory', gitPath(SELECTED), 'safe.directory', gitPath(SIBLING)],
  );
  assert.deepEqual(context.inheritedConfigEntries, [{ key: 'user.name', value: 'Keep Me' }]);
  for (const key of Object.keys(context.env)) assert.ok(!String(context.env[key]).includes('*'), key);
  assert.deepEqual(
    [context.env.GIT_TERMINAL_PROMPT, context.env.GIT_OPTIONAL_LOCKS, context.env.PATH, context.env.GIT_PAGER],
    ['0', '0', 'keep-me', 'cat'],
  );
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    assert.equal(key in context.env, false, key);
  }
  // The caller's object is never mutated.
  assert.deepEqual(
    [base.GIT_CONFIG_COUNT, base.GIT_DIR, base.GIT_CONFIG_VALUE_1],
    ['2', 'C:/hostile/.git', 'C:/dev/.audit-worktrees/feat-dashboard/*'],
  );

  assert.deepEqual(calls.map(call => call.args), [
    argv(SELECTED, SELECTED, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir']),
    argv(SELECTED, SELECTED, ['worktree', 'list', '--porcelain']),
    argv(SIBLING, SIBLING, ['rev-parse', '--git-common-dir']),
    argv(FOREIGN, FOREIGN, ['rev-parse', '--git-common-dir']),
  ]);
  assert.deepEqual(safeValues(calls), [gitPath(SELECTED), gitPath(SELECTED), gitPath(SIBLING), gitPath(FOREIGN)]);
  assertReadOnlyCalls(calls);
  for (const call of calls) assert.equal('GIT_CONFIG_COUNT' in call.options.env, false); // probes use command-scoped trust only
});

test('buildGitChildEnv: registrations that fail or resolve elsewhere are not trusted', async () => {
  const calls = [];
  const runner = scripted([
    'true\n' + gitPath(SELECTED) + '\n' + gitPath(COMMON) + '\n',
    worktrees([SELECTED, SIBLING, FOREIGN]),
    new Error('fatal: detected dubious ownership in repository'),
    gitPath(OTHER_COMMON),
  ], calls);
  const context = await buildGitChildEnv({
    worktree: SELECTED,
    baseEnv: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' },
    runGit: runner,
  });
  assert.deepEqual(context.safeDirectories, [SELECTED]);
  assert.equal(context.env.GIT_CONFIG_COUNT, '3');
  assert.deepEqual(
    [context.env.GIT_CONFIG_KEY_1, context.env.GIT_CONFIG_VALUE_1, context.env.GIT_CONFIG_KEY_2, context.env.GIT_CONFIG_VALUE_2],
    ['core.fsmonitor', 'false', 'safe.directory', gitPath(SELECTED)],
  );
  assert.equal(context.truncated, false);
  assert.equal(calls.length, 4);
  assertReadOnlyCalls(calls);
});

test('buildGitChildEnv: probe count is bounded by maxWorktrees and truncation is reported', async () => {
  const calls = [];
  const runner = scripted([
    'true\n' + gitPath(SELECTED) + '\n' + gitPath(COMMON) + '\n',
    worktrees([SELECTED, SIBLING, FOREIGN]),
    gitPath(COMMON),
  ], calls);
  const context = await buildGitChildEnv({
    worktree: SELECTED,
    baseEnv: { PATH: 'keep' },
    runGit: runner,
    timeoutMs: 'slow',
    maxBuffer: undefined,
    maxWorktrees: 1,
  });
  assert.deepEqual(context.safeDirectories, [SELECTED, SIBLING]);
  assert.equal(context.truncated, true);
  assert.deepEqual([context.timeoutMs, context.maxBuffer, context.maxWorktrees], [DEFAULTS.timeoutMs, DEFAULTS.maxBuffer, 1]);
  assert.equal(calls.length, 3);
});

test('buildGitChildEnv: absolute existing directory required and discovery failures stay bounded', async () => {
  assert.deepEqual(DEFAULTS, { timeoutMs: 4000, maxBuffer: 262144, maxWorktrees: 32, totalBudgetMs: 5000 });
  await assert.rejects(buildGitChildEnv({ worktree: 'relative/checkout', runGit: () => Promise.resolve('') }), /absolute worktree path/);
  await assert.rejects(buildGitChildEnv({ worktree: MISSING, runGit: () => Promise.resolve('') }), /not a readable directory/);
  await assert.rejects(
    buildGitChildEnv({ worktree: SELECTED, baseEnv: {}, runGit: () => Promise.reject(new Error('fatal: nope')) }),
    /git rev-parse failed .*fatal: nope/,
  );
  await assert.rejects(
    buildGitChildEnv({ worktree: SELECTED, baseEnv: {}, runGit: () => Promise.resolve('nope\n') }),
    /not inside a git working tree/,
  );
});

test('buildGitChildEnv: a relative --git-common-dir resolves against the invocation directory, not this process cwd', async () => {
  // The main worktree's own `rev-parse --git-common-dir` prints `.git`, and a
  // relative toplevel is legal too. Both are relative to the directory the git
  // command ran in (`-C <directory>`); resolving against this process's cwd
  // would trust or reject the wrong tree when the cockpit runs from elsewhere.
  const calls = [];
  const runner = scripted(['true\n.\n.git\n', 'worktree .\n'], calls);
  const context = await buildGitChildEnv({ worktree: MAIN, baseEnv: {}, runGit: runner });
  assert.deepEqual(context.safeDirectories, [MAIN]);
  assert.equal(samePath(context.worktree, MAIN), true);
  assert.equal(samePath(context.commonDir, MAIN_GIT), true);
  // Neither relative value was joined to this process's working directory.
  assert.notEqual(samePath(context.commonDir, path.resolve(process.cwd(), '.git')), true);
  assert.notEqual(samePath(context.worktree, path.resolve(process.cwd(), '.')), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, argv(MAIN, MAIN, ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-common-dir']));
  assertReadOnlyCalls(calls);
});

test('buildGitChildEnv: a git child that never settles is bounded by the total discovery budget, not 32 timeouts', async () => {
  // A wedged git (or an injected runner that never resolves) must not stretch
  // discovery to maxWorktrees x timeoutMs: the whole pass races totalBudgetMs.
  const calls = [];
  const hang = (args, options) => { calls.push({ args, options }); return new Promise(() => {}); };
  const context = await buildGitChildEnv({
    worktree: SELECTED,
    baseEnv: {},
    runGit: hang,
    timeoutMs: 30000,
    totalBudgetMs: 1000,
  });
  assert.deepEqual(context.safeDirectories, [SELECTED]);
  assert.equal(context.truncated, true);
  assert.equal(context.totalBudgetMs, 1000);
  assert.equal(context.commonDir, null);
  assert.match(String(context.discoveryError), /budget/i);
  assert.equal(calls.length, 1); // the first call, not one probe per registration
  assert.ok(calls[0].options.timeoutMs <= 1000);
  assertReadOnlyCalls(calls);
});

for (const phase of ['discovery', 'listing']) {
  test(`buildGitChildEnv: ${phase} budget expiration tolerates wall-clock drift`, async t => {
    // A timer can expire while Date.now still reports time remaining (clock
    // adjustment or timer granularity). The timeout itself is authoritative.
    t.mock.method(Date, 'now', () => 10000);
    let calls = 0;
    const context = await buildGitChildEnv({
      worktree: SELECTED, baseEnv: {}, totalBudgetMs: 1000,
      runGit: () => {
        calls += 1;
        if (phase === 'listing' && calls === 1) return Promise.resolve(`true\n${SELECTED}\n${COMMON}\n`);
        return new Promise(() => {});
      },
    });
    assert.equal(context.truncated, true);
    assert.deepEqual(context.safeDirectories, [SELECTED]);
    assert.match(context.discoveryError, /budget/);
    assert.equal(calls, phase === 'listing' ? 2 : 1);
  });
}

test('gitSafeDirectoryGuidance: exact paths, command-scoped only, persistent config forbidden', () => {
  const text = gitSafeDirectoryGuidance({ safeDirectories: [SELECTED, SIBLING] });
  assert.ok(text.includes(gitPath(SELECTED)));
  assert.ok(text.includes(gitPath(SIBLING)));
  assert.ok(/git -c safe\.directory=<exact path>/.test(text));
  assert.ok(/Never use safe\.directory=\*/.test(text));
  assert.ok(/read-only/.test(text));
  assert.ok(!text.includes('\\'));
  assert.throws(() => gitSafeDirectoryGuidance([]), /buildGitChildEnv/);
  assert.throws(() => gitSafeDirectoryGuidance(null), /buildGitChildEnv/);
});

function runReal(env, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 1048576,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(String((typeof stderr === 'string' && stderr) || (error && error.message) || 'git failed').trim().slice(0, 300)));
        return;
      }
      resolve(String(stdout == null ? '' : stdout));
    });
  });
}

test('smoke: read-only git metadata on this worktree with the propagated env', async t => {
  const worktree = path.resolve(__dirname, '..');
  // The cockpit sandbox may itself inject a wildcard safe.directory through
  // GIT_CONFIG_*; removing those overrides reproduces the untrusted child.
  const cleanEnv = {};
  for (const key of Object.keys(process.env)) if (!/^GIT_CONFIG/i.test(key)) cleanEnv[key] = process.env[key];
  try {
    await runReal(cleanEnv, ['--version'], worktree);
  } catch {
    t.skip('git is not available on this machine');
    return;
  }

  let context;
  try {
    context = await buildGitChildEnv({ worktree, timeoutMs: 30000 });
  } catch (error) {
    t.skip('this checkout has no readable git metadata: ' + error.message);
    return;
  }

  assert.ok(context.safeDirectories.some(directory => samePath(directory, worktree)), 'the selected worktree is trusted');
  assert.ok(Number(context.env.GIT_CONFIG_COUNT) >= 1);
  for (const key of Object.keys(context.env)) {
    if (key.startsWith('GIT_CONFIG_VALUE_')) assert.ok(!String(context.env[key]).includes('*'), key);
  }

  // The env alone (no command-scoped -c) must be enough for the child.
  const top = (await runReal(context.env, ['-C', context.worktree, 'rev-parse', '--show-toplevel'], context.worktree)).trim();
  assert.ok(samePath(top, worktree));
  const entries = (await runReal(context.env, ['-C', context.worktree, 'config', '--get-all', 'safe.directory'], context.worktree))
    .split(/\r?\n/).filter(Boolean);
  assert.ok(entries.some(entry => samePath(entry, worktree)), 'the env-provided exact safe.directory is visible to git');

  // Cross-account proof, only where the machine really has the mismatch: an
  // already-discovered registration fails without the env and succeeds with it.
  let mismatch = null;
  for (const candidate of context.safeDirectories.slice(0, 8)) {
    try {
      await runReal(cleanEnv, ['-C', candidate, 'rev-parse', '--show-toplevel'], candidate);
    } catch (error) {
      if (/dubious ownership/i.test(error.message)) {
        mismatch = candidate;
        break;
      }
    }
  }
  if (!mismatch) {
    t.diagnostic('file ownership matches the running account here; the cross-account path was not exercised');
    return;
  }
  const trustedTop = (await runReal(context.env, ['-C', mismatch, 'rev-parse', '--show-toplevel'], mismatch)).trim();
  assert.ok(samePath(trustedTop, mismatch), mismatch);
});
