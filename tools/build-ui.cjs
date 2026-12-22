'use strict';
// Bundles the console: bridge-ui/src/main.js and its modules become bridge-ui/wayfarer.js, the one
// script wayfarer.html loads and the bridge serves. The bundle is committed so that a checkout or a
// package runs without esbuild; CI rebuilds it and refuses a difference.
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = 'bridge-ui/src/main.js';
const BUNDLE = 'bridge-ui/wayfarer.js';
const BANNER = `/* Generated from bridge-ui/src/ by tools/build-ui.cjs. Edit the modules, then run npm run build. */
'use strict';`;

/**
 * The bundle's text. It depends only on the sources and the pinned esbuild version: no minifying, no
 * source map, no timestamp, module comments relative to the repository, and LF line endings.
 */
function bundleConsole(root = ROOT) {
  const { outputFiles } = esbuild.buildSync({
    absWorkingDir: root,
    entryPoints: [ENTRY],
    outfile: BUNDLE,
    write: false,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    banner: { js: BANNER },
    logLevel: 'error',
    // Settings from a stray tsconfig.json must not change the output.
    tsconfigRaw: {},
  });
  return outputFiles[0].text.replace(/\r\n/g, '\n');
}

if (require.main === module) {
  const text = bundleConsole();
  fs.writeFileSync(path.join(ROOT, BUNDLE), text);
  console.log(`Bundled ${ENTRY} into ${BUNDLE} (${Buffer.byteLength(text)} bytes)`);
}

module.exports = { BUNDLE, bundleConsole };
