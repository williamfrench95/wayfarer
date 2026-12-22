'use strict';

// bridge-ui/wayfarer.js is committed so that a checkout or a package runs
// without a bundler. It must therefore be exactly what bridge-ui/src/ builds: a
// hand edit, or a module changed without npm run build, fails here. So does an
// import cycle, which would leave a module's constants undefined while it loads.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const { BUNDLE, bundleConsole } = require('../tools/build-ui.cjs');

const ROOT = path.resolve(__dirname, '..');
const bundle = bundleConsole();

test('the committed console bundle is what bridge-ui/src builds', () => {
  const committed = fs.readFileSync(path.join(ROOT, BUNDLE), 'utf8');
  // Not assert.equal: its diff of two 300 KB strings would bury the reason.
  assert.ok(committed === bundle, `${BUNDLE} is stale: run npm run build`);
});

test('the bundle is reproducible and carries nothing from the machine that built it', () => {
  assert.ok(bundleConsole() === bundle, 'two builds of the same sources differ');
  assert.ok(!bundle.includes('\r'), 'the bundle must use LF line endings');
  assert.ok(!bundle.includes(ROOT) && !bundle.includes(ROOT.replaceAll('\\', '/')), 'the bundle names a local path');
  assert.ok(!bundle.includes('sourceMappingURL'), 'the bundle must not point at a source map the bridge refuses to serve');
});

test('no console module imports itself through another', () => {
  const { metafile } = esbuild.buildSync({
    absWorkingDir: ROOT, entryPoints: ['bridge-ui/src/main.js'], bundle: true, write: false, metafile: true, outfile: BUNDLE,
  });
  const settled = new Set();
  const visit = (file, trail) => {
    assert.ok(!trail.includes(file), `import cycle: ${[...trail, file].join(' -> ')}`);
    if (settled.has(file)) return;
    for (const { path: imported } of metafile.inputs[file].imports) visit(imported, [...trail, file]);
    settled.add(file);
  };
  visit('bridge-ui/src/main.js', []);
  const modules = fs.readdirSync(path.join(ROOT, 'bridge-ui', 'src'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile());
  assert.equal(settled.size, modules.length, 'every module in bridge-ui/src is part of the bundle');
});
