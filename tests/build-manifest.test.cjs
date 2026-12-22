'use strict';

// These tests run the real builder against a disposable copy of the reviewed
// files. A new module must be picked up without editing a list, a broken static
// contract must stop the build before it writes, and the same inputs must always
// produce the same manifest.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BUILDER = path.join('.dashboard-build', 'build.py');
const MANIFEST = path.join('.dashboard-build', 'review-manifest.json');
const EXECUTOR = 'src/workers/cockpit-agy-task-executor.cjs';

const manifestOf = root => JSON.parse(fs.readFileSync(path.join(root, MANIFEST), 'utf8'));
const pathsOf = manifest => manifest.inputs.map(entry => entry.path);

function checkout(t) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfarer-build-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  for (const name of pathsOf(manifestOf(ROOT))) {
    fs.mkdirSync(path.dirname(path.join(copy, name)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, name), path.join(copy, name));
  }
  return copy;
}

function build(root) {
  return spawnSync(process.env.WAYFARER_PYTHON || 'python', ['-B', BUILDER],
    { cwd: root, encoding: 'utf8', windowsHide: true });
}

test('the manifest covers every runtime module and console asset in the repository', () => {
  const reviewed = new Set(pathsOf(manifestOf(ROOT)));
  const shipped = ['src', 'bridge-ui'].flatMap(tree =>
    fs.readdirSync(path.join(ROOT, tree), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.parentPath.includes('__pycache__'))
      .map(entry => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')));
  assert.deepEqual(shipped.filter(name => !reviewed.has(name)), []);
  assert.ok(reviewed.has(EXECUTOR), 'both write-capable workers require the task executor');
});

test('the same inputs always produce the same manifest and nothing else', t => {
  const copy = checkout(t);
  const before = fs.readdirSync(copy, { recursive: true }).sort();
  const outputs = [0, 1].map(() => {
    const result = build(copy);
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(path.join(copy, MANIFEST), 'utf8');
  });
  assert.equal(outputs[0], outputs[1]);
  assert.equal(outputs[0], fs.readFileSync(path.join(ROOT, MANIFEST), 'utf8'), 'the committed manifest is current');
  assert.deepEqual(fs.readdirSync(copy, { recursive: true }).sort(), [...before, MANIFEST].sort());
});

test('the manifest carries the version the bridge reports', () => {
  assert.equal(manifestOf(ROOT).targetVersion, require('../src/bridge/version.cjs').VERSION);
});

test('a new module is reviewed without being listed; sandbox debris is not', t => {
  const copy = checkout(t);
  fs.writeFileSync(path.join(copy, 'src', 'chat', 'brand-new.cjs'), "'use strict';\n");
  fs.mkdirSync(path.join(copy, 'tests', '.dsh-tests-abc'));
  fs.writeFileSync(path.join(copy, 'tests', '.dsh-tests-abc', 'left-over.cjs'), '');
  const result = build(copy);
  assert.equal(result.status, 0, result.stderr);
  const reviewed = pathsOf(manifestOf(copy));
  assert.ok(reviewed.includes('src/chat/brand-new.cjs'));
  assert.deepEqual(reviewed.filter(name => name.includes('left-over')), []);
});

test('a module missing anywhere in the require graph stops the build before it writes', t => {
  const copy = checkout(t);
  fs.rmSync(path.join(copy, EXECUTOR));
  const result = build(copy);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/workers\/cockpit-dsh\.cjs -> \.\/cockpit-agy-task-executor\.cjs/);
  assert.match(result.stderr, /src\/workers\/cockpit-agy-worker\.cjs -> \.\/cockpit-agy-task-executor\.cjs/);
  assert.equal(fs.existsSync(path.join(copy, MANIFEST)), false);
});

test('a console tag without the nonce stops the build', t => {
  const copy = checkout(t);
  const page = path.join(copy, 'bridge-ui', 'wayfarer.html');
  fs.writeFileSync(page, fs.readFileSync(page, 'utf8')
    .replace('/dashboard/assets/wayfarer-map.js" nonce="__NONCE__"', '/dashboard/assets/wayfarer-map.js"'));
  const result = build(copy);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must put nonce="__NONCE__" on .*wayfarer-map\.js/);
});

test('a relaxed content-security policy stops the build', t => {
  const routes = path.join(checkout(t), 'src', 'bridge', 'dashboard', 'routes.cjs');
  const root = path.resolve(path.dirname(routes), '..', '..', '..');
  const source = fs.readFileSync(routes, 'utf8');
  for (const [from, to, message] of [
    ["script-src 'nonce-${nonce}'", "script-src 'self'", /must declare script-src 'nonce-/],
    ["style-src 'nonce-${nonce}'", "style-src 'nonce-${nonce}' 'unsafe-inline'", /declares unsafe-inline/],
    ["\"frame-ancestors 'none'\", ", '', /must declare frame-ancestors 'none'/],
  ]) {
    assert.ok(source.includes(from), from);
    fs.writeFileSync(routes, source.replace(from, () => to));
    const result = build(root);
    assert.notEqual(result.status, 0, from);
    assert.match(result.stderr, message);
  }
});

test('the asset allowlist must match the files the console ships', t => {
  const copy = checkout(t);
  const extra = path.join(copy, 'bridge-ui', 'extra.js');
  fs.writeFileSync(extra, '');
  assert.match(build(copy).stderr, /does not list bridge-ui\/extra\.js/);

  fs.renameSync(path.join(copy, 'bridge-ui', 'wayfarer-map.css'), path.join(copy, 'wayfarer-map.css'));
  fs.rmSync(extra);
  assert.match(build(copy).stderr, /lists an asset that is not in bridge-ui: wayfarer-map\.css/);
});
