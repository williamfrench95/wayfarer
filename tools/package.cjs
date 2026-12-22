'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const manifestBytes = fs.readFileSync(path.join(root, '.dashboard-build', 'review-manifest.json'));
const manifest = JSON.parse(manifestBytes);
const verification = JSON.parse(fs.readFileSync(path.join(root, '.verification', 'result.json')));
if (verification.status !== 'passed' || verification.manifestSha256 !== hash(manifestBytes)) {
  throw Error('Run the complete fixture verification against this build before packaging.');
}
const entries = new Map();
for (const record of manifest.inputs) {
  const file = fs.realpathSync(path.resolve(root, record.path));
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Package path escapes installation');
  const bytes = fs.readFileSync(file);
  if (hash(bytes) !== record.sha256.toLowerCase()) throw Error('Reviewed input changed: ' + record.path);
  entries.set(record.path, bytes);
}
const pkg = JSON.parse(entries.get('package.json'));
if (!/^[a-z0-9.-]+$/.test(pkg.version)) throw Error('Invalid package version');
const destination = path.join(root, 'dist', 'wayfarer-' + pkg.version);
if (fs.existsSync(destination)) throw Error('Package already exists; preserve it and choose a new version.');
fs.mkdirSync(destination, { recursive: true });
for (const [name, bytes] of entries) {
  const target = path.join(destination, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes, { flag: 'wx' });
}
fs.writeFileSync(path.join(destination, 'build-manifest.json'), manifestBytes, { flag: 'wx' });
fs.writeFileSync(path.join(destination, 'verification.json'), JSON.stringify(verification, null, 2) + '\n', { flag: 'wx' });
console.log('Prepared ' + entries.size + ' reviewed files in ' + destination + '; no runtime was changed.');
