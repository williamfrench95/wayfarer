'use strict';
// Local fixture suites only. Release canaries and provider scripts are never
// discovered by this runner. No live configuration is loaded here.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const manifestPath = path.join(root, '.dashboard-build', 'review-manifest.json');
const manifestBytes = fs.readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function checkInputs() {
  if (hash(fs.readFileSync(manifestPath)) !== hash(manifestBytes)) throw Error('Build manifest changed during verification');
  for (const record of manifest.inputs) {
    const file = path.resolve(root, record.path);
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative) || hash(fs.readFileSync(file)) !== record.sha256.toLowerCase()) {
      throw Error('Rebuild required: reviewed input changed: ' + record.path);
    }
  }
}
checkInputs();
const nodeTests = fs.readdirSync(path.join(root, 'tests')).filter(name => /\.test\.(cjs|js)$/.test(name)).sort().map(name => 'tests/' + name);
const browserTests = fs.readdirSync(path.join(root, 'tests', 'ui'))
  .filter(name => /\.test\.cjs$/.test(name)).sort().map(name => 'tests/ui/' + name);
for (const [command, args] of [
  [process.execPath, ['--test', '--test-concurrency=4', '--test-timeout=30000', ...nodeTests, ...browserTests, 'tools/adopt-legacy-state.test.cjs']],
  [process.env.WAYFARER_PYTHON || 'python', ['-B', '-m', 'unittest', 'wayfarer_dsh.test_core', '-v']],
  [process.env.WAYFARER_PYTHON || 'python', ['-B', 'tests/cockpit-dsh-runner.test.py']],
]) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  if (result.error) { console.error(result.error.message); process.exit(1); }
  if (result.status !== 0) process.exit(result.status || 1);
}
checkInputs();
fs.mkdirSync(path.join(root, '.verification'), { recursive: true });
fs.writeFileSync(path.join(root, '.verification', 'result.json'), JSON.stringify({
  status: 'passed', manifestSha256: hash(manifestBytes), completedAt: new Date().toISOString(),
  nodeTestFiles: [...nodeTests, ...browserTests, 'tools/adopt-legacy-state.test.cjs'], pythonSuites: ['wayfarer_dsh.test_core', 'tests/cockpit-dsh-runner.test.py'],
  scope: 'Local fixtures and mocked browsers; no live provider or cutover verification.'
}, null, 2) + '\n');
