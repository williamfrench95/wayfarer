'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { buildChildEnvironment } = require('../src/bridge/wayfarer-environment.cjs');
const { defaultGitCredential } = require('../src/workspace/cockpit-services.cjs');

test('native child keeps credentials in memory but cannot inherit repository redirects', () => {
  const base = { PATH: 'fixture-path', DEEPSEEK_API_KEY: 'fixture-only', GIT_DIR: '/other/.git',
    git_work_tree: '/other', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
    CODEX_HOME: '/wrong', CLAUDE_CONFIG_DIR: '/wrong', USERPROFILE: '/wrong' };
  const snapshot = { ...base };
  const userHome = path.join(os.tmpdir(), 'native-fixture-home');
  const env = buildChildEnvironment({ userHome }, base);
  for (const key of Object.keys(base).filter(key => /^GIT_/i.test(key))) assert.equal(env[key], undefined);
  assert.equal(env.DEEPSEEK_API_KEY, 'fixture-only');
  assert.equal(env.PATH, 'fixture-path');
  assert.equal(env.HOME, userHome);
  assert.equal(env.CODEX_HOME, path.join(userHome, '.codex'));
  assert.equal(env.CLAUDE_CONFIG_DIR, path.join(userHome, '.claude'));
  assert.deepEqual(base, snapshot);
});
test('credential lookup has an explicit cwd and strips Git overrides at the spawn boundary', async () => {
  let observed;
  const cwd = path.join(os.tmpdir(), 'credential-fixture');
  const result = defaultGitCredential({ cwd, env: { GIT_DIR: '/wrong', GIT_CONFIG_GLOBAL: '/wrong', PATH: 'fixture' },
    spawn: (command, args, options) => {
      observed = { command, args, options };
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      setImmediate(() => child.emit('error', new Error('fixture refusal')));
      return child;
    } });
  await assert.rejects(result, /credential/i);
  assert.equal(observed.options.cwd, cwd);
  assert.equal(observed.options.env.GIT_DIR, undefined);
  assert.equal(observed.options.env.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(observed.options.env.GIT_TERMINAL_PROMPT, '0');
});
