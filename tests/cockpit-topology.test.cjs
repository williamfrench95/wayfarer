'use strict';

// Focused regressions for the read-only cockpit topology provider: every
// filesystem seam is injected and every fixture lives under its own throwaway
// temp root, so this suite opens nothing the pass would open and reaches no
// network, no git and no child process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createTopologyScanner, parsePackageJson, parsePyproject, parseRequirements,
  requirementName, requirementSpec, DEFAULTS, LIMITS, TopologyTimeout,
} = require('../src/workspace/cockpit-topology.cjs');

const MODULE = path.join(path.resolve(__dirname, '..'), 'src', 'workspace', 'cockpit-topology.cjs');
const FIXTURES = [];

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-topology-' + label + '-'));
  FIXTURES.push(root);
  return root;
}

function worktree(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files || {})) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  return dir;
}

const listed = (dirs) => dirs.map((dir, index) => ({ path: dir, branch: 'branch-' + index, head: String(index).repeat(40) }));

// Every call the pass makes, so a test can assert both what was opened and what
// was never touched. The recorded surface is the module's whole read authority.
function recordingIO(extra) {
  const calls = { lstat: [], readFile: [], readdir: [], realpath: [] };
  const io = {
    calls,
    async lstat(file) { calls.lstat.push(file); return fs.promises.lstat(file); },
    async readFile(file, encoding) { calls.readFile.push(file); return fs.promises.readFile(file, encoding); },
    async readdir(dir) { calls.readdir.push(dir); return fs.promises.readdir(dir, { withFileTypes: true }); },
    async realpath(file) { calls.realpath.push(file); return fs.promises.realpath(file); },
  };
  return Object.assign(io, extra || {});
}

function raw(file) { return fs.readFileSync(file, 'utf8'); }
function serialized(value) { return JSON.stringify(value); }
function idsOf(graph) { return graph.nodes.map(node => node.id); }
function edgesOf(graph) { return graph.edges.map(edge => edge.from + ' -> ' + edge.to + ' (' + edge.kind + ')'); }

test.after(() => {
  for (const root of FIXTURES) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a temp root that is already gone */ }
  }
});

/* --------------------------------------------------------------- manifests */

test('parsePackageJson: one row per package and every unusable shape refused', () => {
  const parsed = parsePackageJson(JSON.stringify({
    name: 'cockpit', version: '1.2.3', dependencies: { '@scope/pkg': '^2.0.0' },
    devDependencies: { '@scope/pkg': '^2.1.0' }, optionalDependencies: { lone: '~1' },
    bundledDependencies: ['bundled'], peerDependencies: { peer: '>=1 <2' },
    scripts: { test: 'node --test' }, private: true,
  }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.partial, false);
  assert.equal(parsed.value.name, 'cockpit');
  assert.equal(parsed.value.version, '1.2.3');
  // One name declared in two sections is one row, with the first spec kept.
  assert.deepEqual(parsed.value.deps, [
    { name: '@scope/pkg', spec: '^2.0.0', evidence: 'dependencies, devDependencies' },
    { name: 'lone', spec: '~1', evidence: 'optionalDependencies' },
    { name: 'peer', spec: '>=1 <2', evidence: 'peerDependencies' },
    { name: 'bundled', spec: null, evidence: 'bundledDependencies' },
  ]);
  // A direct reference, a URL, an alias or a dist-tag carries no constraint, so
  // only the name is published and no credential-bearing text is mangled into
  // the map.
  const refs = parsePackageJson(JSON.stringify({ dependencies: {
    a: 'file:../a', b: 'git+https://user:pw@example/x.git', c: 'npm:inner@^2', d: 'latest', e: 'workspace:*', f: '^2.0.0',
  } }));
  assert.deepEqual([refs.ok, serialized(refs).includes('user:pw')], [true, false]);
  assert.deepEqual(refs.value.deps, [
    { name: 'a', spec: null, evidence: 'dependencies' }, { name: 'b', spec: null, evidence: 'dependencies' },
    { name: 'c', spec: null, evidence: 'dependencies' }, { name: 'd', spec: null, evidence: 'dependencies' },
    { name: 'e', spec: null, evidence: 'dependencies' }, { name: 'f', spec: '^2.0.0', evidence: 'dependencies' },
  ]);
  // A known shape that is wrong refuses the manifest instead of reading as empty.
  const broken = [
    ['not json', 'not json at all'], ['an array', '[]'], ['a string', '"pkg"'], ['a null table', '{"dependencies":null}'],
    ['a table that is a list', '{"dependencies":["a"]}'], ['a non-string version', '{"dependencies":{"a":1}}'],
    ['a name that is not a package name', '{"dependencies":{"a b":"1"}}'], ['a control character in a name', '{"dependencies":{"a\\u0000b":"1"}}'],
    ['a bundled list that is a table', '{"bundledDependencies":{"a":"1"}}'],
  ];
  for (const [name, body] of broken) {
    const refused = parsePackageJson(body);
    assert.deepEqual([refused.ok, typeof refused.error, refused.value], [false, 'string', undefined], name);
  }
});

test('parsePyproject: standard tables only, always partial, and never a guessed name', () => {
  const parsed = parsePyproject([
    '[project]',
    'name = "Repo_B"',
    'requires-python = ">=3.11"',
    'dependencies = [',
    '  "requests>=2.31; python_version >= \'3.11\'",',
    '  "httpx[http2]~=0.27",',
    '# "commented-out" is never a declaration',
    ']',
    '',
    '[project.optional-dependencies]',
    'test = ["pytest>=8", "pytest-cov"]',
    '',
    '[dependency-groups]',
    'lint = [{include-group = "test"}, "ruff==0.6.0"]',
    '',
    '[tool.poetry.dependencies]',
    'python = "^3.11"',
    'numpy = { version = "^2.1", optional = true }',
    'forked = { git = "https://user:pw@example/forked.git" }',
    '',
    '[tool.poetry.group.docs.dependencies]',
    'sphinx = "^7"',
    '',
    '[build-system]',
    'requires = ["setuptools>=69"]',
    '',
    '[tool.black]',
    'line-length = 120',
  ].join('\n'));
  assert.deepEqual([parsed.ok, parsed.partial, parsed.value.name], [true, true, 'Repo_B']);
  assert.deepEqual(parsed.value.deps, [
    { name: 'requests', spec: '>=2.31', evidence: 'project.dependencies' },
    { name: 'httpx', spec: '~=0.27', evidence: 'project.dependencies' },
    { name: 'pytest', spec: '>=8', evidence: 'project.optional-dependencies.test' },
    { name: 'pytest-cov', spec: null, evidence: 'project.optional-dependencies.test' },
    { name: 'ruff', spec: '==0.6.0', evidence: 'dependency-groups.lint' },
    { name: 'numpy', spec: '^2.1', evidence: 'tool.poetry.dependencies.numpy' },
    { name: 'forked', spec: null, evidence: 'tool.poetry.dependencies.forked' },
    { name: 'sphinx', spec: '^7', evidence: 'tool.poetry.group.docs.dependencies.sphinx' },
    { name: 'setuptools', spec: '>=69', evidence: 'build-system.requires' },
  ]);
  // python itself is the interpreter, a commented line is never a declaration,
  // an include-group names a group, and an unrelated tool table is not a
  // dependency list.
  const names = parsed.value.deps.map(dep => dep.name);
  for (const absent of ['python', 'commented-out', 'include-group', 'line-length', 'black']) assert.equal(names.includes(absent), false, absent);
});

test('parseRequirements: options and comments dropped, includes declared and never followed', () => {
  const parsed = parseRequirements([
    '# a comment', '', '--index-url https://user:pw@example/simple', '-e .', '-c constraints.txt',
    'requests[socks]>=2.31  # inline comment',
    'urllib3 ; python_version < "3.11"',
    'git+https://user:pw@example/project.git',
    '-r other.txt', '--requirement nested/requirements-dev.txt', 'not a package!',
  ].join('\n'));
  assert.deepEqual(parsed.deps, [
    { name: 'requests', spec: '>=2.31', line: 6 },
    { name: 'urllib3', spec: null, line: 7 },
  ]);
  // A direct URL reference keeps its name but never its constraint, so no
  // credential in a requirement can reach the map.
  assert.equal(serialized(parsed).includes('user:pw'), false);
  assert.deepEqual(parsed.includes, [
    { target: 'other.txt', line: 9 },
    { target: 'nested/requirements-dev.txt', line: 10 },
  ]);
  assert.deepEqual([requirementName('flask[async]>=3'), requirementName('-e .'), requirementName('; marker')], ['flask', null, null]);
  assert.deepEqual([requirementSpec('flask[async]>=3'), requirementSpec('git+https://example/x')], ['>=3', null]);
});

/* -------------------------------------------------------------- dependency */

test('refresh: the published dependency map comes from the top-level manifests alone', async () => {
  const root = tempRoot('deps');
  const a = worktree(root, 'repo-a', {
    'package.json': JSON.stringify({ name: 'repo-a', dependencies: { 'repo-b': '^1.0.0', lodash: '^4.17.0' } }),
  });
  const b = worktree(root, 'repo-b', {
    'package.json': JSON.stringify({ name: 'repo-b', dependencies: { lodash: '^4.17.0' } }),
    'pyproject.toml': '[project]\nname = "repo-b"\ndependencies = ["requests>=2"]\n',
    'requirements-dev.txt': 'pytest>=8\n-r requirements-extra.txt\n',
    'requirements-extra.txt': 'coverage\n',
    'src/index.js': 'const load = require; load("./never-read.js")',
    'package-lock.json': '{"lockfileVersion":3,"packages":{"node_modules/lodash":{}}}',
  });
  fs.mkdirSync(path.join(b, 'node_modules', 'lodash'), { recursive: true });
  fs.writeFileSync(path.join(b, 'node_modules', 'lodash', 'package.json'), JSON.stringify({ name: 'lodash' }));
  const io = recordingIO();
  const scanner = createTopologyScanner({ root, io });
  const snapshot = await scanner.refresh(listed([a, b]));

  assert.deepEqual([snapshot.dependencies.available, snapshot.dependencies.worktrees, snapshot.dependencies.errors], [true, 2, []]);
  assert.equal(snapshot.dependencies.truncated, false);
  const kinds = new Set(snapshot.dependencies.edges.map(edge => edge.kind));
  assert.deepEqual([...kinds].sort(), ['declared-dependency', 'declared-include', 'manifest', 'workspace-dependency']);

  // Only the four manifests at the two roots were opened.
  assert.deepEqual(io.calls.readFile.map(file => path.basename(file)).sort(),
    ['package.json', 'package.json', 'pyproject.toml', 'requirements-dev.txt', 'requirements-extra.txt'].sort());
  // Windows hands back the temp directory in more than one spelling (the long
  // `os.tmpdir()` form and an 8.3 short form) and realpath is not consistent
  // about which one it returns, so the compared key is the directory name.
  const rootNames = [a, b].map(name => path.basename(name));
  for (const file of io.calls.readFile) assert.equal(rootNames.includes(path.basename(path.dirname(file))), true, file);
  assert.equal(io.calls.readFile.some(file => file.includes('node_modules') || file.endsWith('package-lock.json') || file.endsWith('index.js')), false);
  assert.equal(io.calls.readdir.every(dir => rootNames.includes(path.basename(dir))), true, io.calls.readdir.join(', '));
  assert.equal(io.calls.readdir.length, 2, 'one bounded listing per inspected root, got ' + io.calls.readdir.join(', '));

  // Every edge states its provenance; only a manifest section is `declared`.
  for (const edge of snapshot.dependencies.edges) {
    if (edge.kind === 'manifest') assert.equal(edge.declared, false, edge.from);
    if (edge.kind === 'declared-dependency' || edge.kind === 'declared-include') assert.equal(edge.declared, true, edge.from);
    if (edge.kind === 'workspace-dependency') {
      assert.deepEqual([edge.declared, edge.ecosystem, edge.evidence], [false, 'npm', 'declared name matches a worktree package']);
    }
  }
  // repo-a declares repo-b, and that declaration is the one inferred edge.
  const workspace = snapshot.dependencies.edges.filter(edge => edge.kind === 'workspace-dependency');
  assert.equal(workspace.length, 1);
  assert.deepEqual(workspace[0], {
    from: 'worktree:' + fs.realpathSync(a), to: 'worktree:' + fs.realpathSync(b),
    kind: 'workspace-dependency', declared: false, ecosystem: 'npm', source: 'package.json',
    evidence: 'declared name matches a worktree package',
  });
  const internal = snapshot.dependencies.nodes.filter(node => node.kind === 'dependency' && node.internal);
  assert.deepEqual(internal.map(node => node.ecosystem + ':' + node.label), ['npm:repo-b']);
  // The manifest declarations keep the section that stated them.
  const declared = snapshot.dependencies.edges.filter(edge => edge.kind === 'declared-dependency');
  assert.equal(declared.find(edge => edge.to === 'dependency:npm:lodash').evidence, 'dependencies');
  assert.deepEqual(declared.find(edge => edge.to === 'dependency:npm:repo-b').spec, '^1.0.0');
  // No path below a worktree root is ever published.
  assert.equal(serialized(snapshot.dependencies).includes('node_modules'), false);
  assert.equal(serialized(snapshot.dependencies).includes('package-lock'), false);
});

test('refresh: a declaration resolves against the package of a later worktree too', async () => {
  const root = tempRoot('order');
  // The declaring worktree is listed first, its counterpart last: the naming
  // map is only complete after every inspected root has been read.
  const a = worktree(root, 'a-consumer', {
    'package.json': JSON.stringify({ name: 'a-consumer', dependencies: { 'z-lib': '^1' } }),
    'pyproject.toml': '[project]\nname = "consumer"\ndependencies = ["Z_Lib>=1"]\n',
  });
  const middle = worktree(root, 'middle', { 'requirements.txt': 'nothing-here\n' });
  const z = worktree(root, 'z-lib', {
    'package.json': JSON.stringify({ name: 'z-lib', version: '1.0.0' }),
    'pyproject.toml': '[project]\nname = "z.lib"\n',
  });
  const scanner = createTopologyScanner({ root });
  const snapshot = await scanner.refresh(listed([a, middle, z]));
  const workspace = snapshot.dependencies.edges.filter(edge => edge.kind === 'workspace-dependency');
  assert.deepEqual(workspace.map(edge => edge.ecosystem + ' ' + path.basename(edge.from) + ' -> ' + path.basename(edge.to)),
    ['npm a-consumer -> z-lib', 'python a-consumer -> z-lib']);
  // One node per normalised name, one edge per declaring manifest.
  assert.equal(snapshot.dependencies.nodes.filter(node => node.id === 'dependency:python:z-lib').length, 1);
  assert.equal(snapshot.dependencies.nodes.find(node => node.id === 'dependency:python:z-lib').internal, true);
  assert.equal(snapshot.dependencies.edges.filter(edge => edge.kind === 'workspace-dependency' && edge.ecosystem === 'python').length, 1);
});

test('refresh: a package.json whose shape is wrong is an error, never "no dependency"', async () => {
  const root = tempRoot('refused');
  const broken = worktree(root, 'broken', { 'package.json': '{"name":"broken","dependencies":{"a":1}}' });
  const fine = worktree(root, 'fine', { 'package.json': JSON.stringify({ name: 'fine', dependencies: { lodash: '^4' } }) });
  const scanner = createTopologyScanner({ root });
  const snapshot = await scanner.refresh(listed([broken, fine]));
  assert.equal(snapshot.dependencies.available, true);
  assert.deepEqual(snapshot.dependencies.errors, [
    { worktree: fs.realpathSync(broken), name: 'package.json', reason: 'package.json declares a non-string version for a' },
  ]);
  const manifest = snapshot.dependencies.manifests.find(row => row.worktree === fs.realpathSync(broken));
  assert.deepEqual([manifest.parsed, manifest.declarations, typeof manifest.error], [null, 0, 'string']);
  // The refused manifest contributes no node beyond the manifest itself, so no
  // dependency is claimed for a file that was not read.
  assert.equal(idsOf(snapshot.dependencies).some(id => id.startsWith('dependency:npm:') && id.includes('broken')), false);
});

test('refresh: a truncated manifest list is reported at the bound', async () => {
  const root = tempRoot('truncated');
  const files = {};
  for (let index = 0; index < 12; index += 1) files['requirements-' + index + '.txt'] = 'pkg' + index + '\n';
  const dir = worktree(root, 'many', files);
  const scanner = createTopologyScanner({ root, maxManifests: 4 });
  const snapshot = await scanner.refresh(listed([dir]));
  assert.deepEqual(snapshot.dependencies.manifests.map(row => row.name), ['requirements-0.txt', 'requirements-1.txt', 'requirements-10.txt', 'requirements-11.txt']);
  assert.deepEqual(snapshot.dependencies.errors, [
    { worktree: fs.realpathSync(dir), reason: 'manifest list truncated at the 4 manifest bound' },
  ]);
  assert.equal(scanner.bounds().maxManifests, 4);
});

/* ------------------------------------------------------------------ safety */

test('the pass has no write, no child process and no network path', () => {
  const source = raw(MODULE).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.deepEqual([...source.matchAll(/require\((['"])([^'"]+)\1\)/g)].map(match => match[2]).sort(), ['node:fs', 'node:path']);
  // The injected io seam is the whole read authority: fs is only ever reached
  // through the four read-only promises the seam wraps.
  assert.deepEqual([...source.matchAll(/fs\.[A-Za-z.]+/g)].map(match => match[0]).sort(),
    ['fs.promises.lstat', 'fs.promises.readFile', 'fs.promises.readdir', 'fs.promises.realpath']);
  const FORBIDDEN = /(writeFile|appendFile|createWriteStream|createReadStream|child_process|spawn\(|fork\(|execFile|net\.connect|createConnection|fetch\(|WebSocket)/;
  assert.equal(FORBIDDEN.test(source), false, 'the module must stay a read-only manifest reader');
  assert.deepEqual(Object.keys(require(MODULE)).sort(),
    ['DEFAULTS', 'LIMITS', 'TopologyTimeout', 'createTopologyScanner', 'parsePackageJson', 'parsePyproject', 'parseRequirements', 'requirementName', 'requirementSpec']);
});

test('refresh: an untrusted worktree path is refused and never read', async () => {
  const root = tempRoot('trust');
  const inside = worktree(root, 'inside', { 'package.json': JSON.stringify({ name: 'inside' }) });
  const outside = tempRoot('outside');
  const outsider = path.join(outside, 'elsewhere');
  fs.mkdirSync(outsider);
  fs.writeFileSync(path.join(outsider, 'package.json'), JSON.stringify({ name: 'elsewhere', dependencies: { secret: '^1' } }));
  const io = recordingIO();
  const scanner = createTopologyScanner({ root, io });
  const snapshot = await scanner.refresh([
    { path: 'relative/worktree' }, { path: '' }, { path: null }, { path: inside },
    { path: root }, { path: outsider }, { path: inside + path.sep + '.' }, { path: path.join(outside, 'missing') },
  ]);
  assert.deepEqual(snapshot.dependencies.errors, [
    { worktree: null, reason: 'worktree path is not an absolute directory path' },
    { worktree: null, reason: 'worktree path not reported' },
    { worktree: null, reason: 'worktree path not reported' },
    // A worktree that is the configured root itself is inside no root below it.
    { worktree: fs.realpathSync(root), reason: 'worktree path is outside the trusted root' },
    { worktree: path.normalize(outsider), reason: 'worktree path is outside the trusted root' },
    { worktree: path.normalize(path.join(outside, 'missing')), reason: 'worktree path is not an available directory' },
  ]);
  assert.equal(snapshot.dependencies.worktrees, 1);
  // The refused roots were never opened beyond the trust check itself.
  const insideName = path.basename(inside);
  assert.equal(io.calls.readdir.every(dir => path.basename(dir) === insideName), true, io.calls.readdir.join(', '));
  assert.equal(io.calls.readdir.length, 1, 'the one trusted root is listed once, got ' + io.calls.readdir.join(', '));
  assert.equal(serialized(snapshot.dependencies).includes('secret'), false);
  // A listing that spells the same directory differently still resolves to it.
  assert.equal(idsOf(snapshot.dependencies).includes('worktree:' + path.normalize(inside + path.sep + '.')), true);
});

/* ------------------------------------------------------------------ bounds */

test('bounds: a caller can narrow the pass and cannot widen it', () => {
  const scanner = createTopologyScanner({
    root: os.tmpdir(), timeoutMs: 1, concurrency: 0, maxWorktrees: 10000, cacheMs: -5,
    maxBytes: 10, maxManifests: 999, maxNodes: 0, maxEdges: 99999, maxSessions: 100000,
  });
  assert.deepEqual(scanner.bounds(), {
    timeoutMs: LIMITS.timeoutMs[0], concurrency: LIMITS.concurrency[0], maxWorktrees: LIMITS.maxWorktrees[1],
    cacheMs: LIMITS.cacheMs[0], maxBytes: LIMITS.maxBytes[0], maxManifests: LIMITS.maxManifests[1],
    maxNodes: LIMITS.maxNodes[0], maxEdges: LIMITS.maxEdges[1], maxSessions: LIMITS.maxSessions[1],
    root: path.resolve(os.tmpdir()),
  });
  const shipped = createTopologyScanner({});
  assert.deepEqual(shipped.bounds(), { ...DEFAULTS, root: null });
  // A root that is not an absolute path is dropped rather than guessed at.
  assert.equal(createTopologyScanner({ root: 'relative/root' }).bounds().root, null);
  assert.equal(createTopologyScanner({ root: 'C:\\one\u0000two' }).bounds().root, null);
});

test('refresh: one pass at a time, never a rejection, and an honest first read', async () => {
  const root = tempRoot('single');
  const dir = worktree(root, 'one', { 'package.json': JSON.stringify({ name: 'one' }) });
  const scanner = createTopologyScanner({ root });
  const first = scanner.snapshot();
  assert.deepEqual([first.dependencies.available, first.dependencies.reason, first.dependencies.nodes.length], [false, 'no pass has completed yet', 0]);
  assert.equal(first.dependencies.at, null);
  const a = scanner.refresh(listed([dir]));
  const b = scanner.refresh(listed([dir]));
  assert.equal(a, b, 'a second caller joins the pass already running');
  await a;
  assert.deepEqual([scanner.stats().passes, scanner.stats().inFlight], [1, false]);
  // A pass that cannot run still resolves with the last published maps.
  const broken = createTopologyScanner({ root, io: { lstat: () => { throw new Error('lstat refused'); } } });
  const snapshot = await broken.refresh(listed([dir]));
  assert.equal(snapshot.dependencies.available, false);
  assert.deepEqual(snapshot.dependencies.reason, 'the configured root is not an available directory');
  assert.equal(broken.stats().inFlight, false);
});

test('refresh: the cache is the read path, so an unchanged pass opens nothing twice', async () => {
  const root = tempRoot('cache');
  const dir = worktree(root, 'cached', { 'package.json': JSON.stringify({ name: 'cached', dependencies: { lodash: '^4' } }) });
  let clock = 1000;
  const io = recordingIO();
  const scanner = createTopologyScanner({ root, io, cacheMs: 5000, now: () => clock });
  const first = await scanner.refresh(listed([dir]));
  const reads = io.calls.readFile.length;
  assert.equal(reads, 1);
  const again = await scanner.refresh(listed([dir]));
  assert.equal(io.calls.readFile.length, reads, 'a cached root is not read again inside cacheMs');
  assert.equal(again.dependencies.worktrees, 1);
  assert.equal(again.dependencies.stale, false);
  clock += 6000;
  assert.equal(scanner.dependencies().stale, true);
  await scanner.refresh(listed([dir]));
  assert.equal(io.calls.readFile.length, reads + 1, 'a stale root is re-read by the next pass');
  assert.equal(fs.existsSync(io.calls.readFile[0]), true);
  assert.equal(io.calls.readFile[0].slice(-path.join('cached', 'package.json').length), path.join('cached', 'package.json'));
  assert.equal(first.dependencies.bounds.cacheMs, 5000);
});

test('refresh: a wedged read is abandoned at the deadline, not awaited', async () => {
  const root = tempRoot('timeout');
  const dir = worktree(root, 'wedged', { 'package.json': JSON.stringify({ name: 'wedged' }) });
  const scanner = createTopologyScanner({ root, timeoutMs: 250, io: { readFile: () => new Promise(() => {}) } });
  const started = Date.now();
  const snapshot = await scanner.refresh(listed([dir]));
  assert.equal(Date.now() - started < 5000, true, 'the pass resolves at its own bound');
  assert.equal(snapshot.dependencies.errors.length, 1);
  assert.match(snapshot.dependencies.errors[0].reason, /timed out after 250ms/);
  assert.equal(scanner.stats().inFlight, false);
  assert.equal(new TopologyTimeout(250).code, 'TOPOLOGY_TIMEOUT');
});

test('refresh: the node and edge caps truncate honestly and stay consistent', async () => {
  const root = tempRoot('caps');
  const a = worktree(root, 'cap-a', { 'package.json': JSON.stringify({ name: 'cap-a', dependencies: { x: '1', y: '1', z: '1' } }) });
  const b = worktree(root, 'cap-b', { 'package.json': JSON.stringify({ name: 'cap-b', dependencies: { x: '1' } }) });
  const scanner = createTopologyScanner({ root, maxNodes: 2, maxEdges: 1 });
  const snapshot = await scanner.refresh(listed([a, b]));
  assert.equal(snapshot.dependencies.truncated, true);
  assert.equal(snapshot.dependencies.nodes.length, 2);
  assert.equal(snapshot.dependencies.edges.length, 1);
  const published = new Set(idsOf(snapshot.dependencies));
  for (const edge of snapshot.dependencies.edges) {
    assert.equal(published.has(edge.from) && published.has(edge.to), true, edgesOf(snapshot.dependencies).join(', '));
  }
});

/* ----------------------------------------------------------------- context */

test('contextGraph: only allow-listed metadata is republished', async () => {
  const root = tempRoot('context');
  const dir = worktree(root, 'ctx', { 'package.json': JSON.stringify({ name: 'ctx' }) });
  const scanner = createTopologyScanner({
    root,
    catalog: () => ({
      codex: {
        sessions: [{ id: 'sess-1', model: 'gpt-6-astra', at: 1700, input: 120, output: 340, title: 'SECRET title', cwd: 'C:\\secret\\path' }],
        models: [{ model: 'gpt-6-astra', requests: 7, prompt: 'SECRET prompt' }],
      },
      claude: { sessions: [{ id: 'sess-2', model: 'claude-opus-5', at: 1800, secret: 'SECRET token' }] },
      deck: 'SECRET whole provider',
      agy: { sessions: [null, 'SECRET row', { id: 'sess-3', model: 'gemini-4-neon-medium', at: 1900 }] },
    }),
    sessions: () => ([
      { id: 'chat-1', provider: 'codex', model: 'gpt-6-astra', mode: 'plan', relation: 'branch', parentSessionId: 'chat-0',
        pinned: true, archived: false, updatedAt: 2000, messageCount: 4, turnCount: 3, content: 'SECRET message', prompt: 'SECRET prompt' },
      { id: 'chat-2', provider: 'deepseek', model: 'deepseek-flash', mode: 'edit', relation: 'root', pinned: false, archived: true,
        updatedAt: 2100, messageCount: 1, turnCount: 1 },
    ]),
  });
  const snapshot = await scanner.refresh(listed([dir]));
  const context = snapshot.contextGraph;
  assert.deepEqual([context.available, context.sources.catalog.available, context.sources.chatStore.available], [true, true, true]);
  assert.deepEqual(idsOf(context).sort(), [
    'chat-session:chat-1', 'chat-session:chat-2', 'model:codex:gpt-6-astra', 'model:claude:claude-opus-5',
    'model:deepseek:deepseek-flash', 'model:agy:gemini-4-neon-medium',
    'native-session:agy:sess-3', 'native-session:claude:sess-2', 'native-session:codex:sess-1',
    'provider:agy', 'provider:claude', 'provider:codex', 'provider:deepseek',
  ].sort());
  assert.equal(serialized(context).includes('SECRET'), false, 'free text an accessor hands in is dropped, not forwarded');
  assert.equal(serialized(context).includes('secret'), false, 'even a lowercase hostile key is not republished');
  const chat = context.nodes.find(node => node.id === 'chat-session:chat-1');
  assert.deepEqual([chat.kind, chat.provider, chat.model, chat.mode, chat.relation, chat.parentId, chat.pinned, chat.archived, chat.updatedAt, chat.messageCount, chat.turnCount],
    ['chat-session', 'codex', 'gpt-6-astra', 'plan', 'branch', 'chat-0', true, false, 2000, 4, 3]);
  const native = context.nodes.find(node => node.id === 'native-session:codex:sess-1');
  assert.deepEqual([native.input, native.output, native.updatedAt, 'title' in native], [120, 340, 1700, false]);
  assert.equal(context.edges.some(edge => edge.kind === 'observed-model' && edge.requests === 7), true);
  assert.equal(context.edges.every(edge => edge.declared === false), true);
  // A row that is not an object, a missing block and an unknown provider add
  // no node instead of a placeholder.
  assert.equal(idsOf(context).some(id => id.includes('deck')), false);
  assert.equal(idsOf(context).includes('native-session:agy:sess-3'), true);
  assert.equal(context.bounds.maxSessions, DEFAULTS.maxSessions);
  // A bounded context map says it is bounded instead of reading as a census.
  const bounded = await createTopologyScanner({ root, maxSessions: 1, sessions: () => ([
    { id: 'chat-1', provider: 'codex' }, { id: 'chat-2', provider: 'codex' },
  ]) }).refresh(listed([dir]));
  assert.deepEqual([bounded.contextGraph.bounds.maxSessions, bounded.contextGraph.truncated, idsOf(bounded.contextGraph)],
    [1, true, ['chat-session:chat-1', 'provider:codex']]);
});

test('contextGraph: a missing accessor reports its reason instead of an empty map', async () => {
  const root = tempRoot('noaccessor');
  const dir = worktree(root, 'none', { 'package.json': JSON.stringify({ name: 'none' }) });
  const bare = await createTopologyScanner({ root }).refresh(listed([dir]));
  assert.deepEqual([bare.contextGraph.available, bare.contextGraph.nodes.length, bare.contextGraph.edges.length], [false, 0, 0]);
  assert.equal(typeof bare.contextGraph.reason, 'string');
  assert.deepEqual(bare.contextGraph.sources.catalog, {
    available: false, reason: 'the in-process resource catalog was not provided',
    evidence: 'resources.codex.sessions, resources.<provider>.models',
  });
  assert.match(bare.contextGraph.sources.chatStore.reason, /no programmatic accessor|not an exposed read path/);
  assert.match(bare.contextGraph.sources.chatStore.evidence, /cockpit chat session summaries/);
  // A caller may name its own reason for the chat store it could not expose.
  const named = await createTopologyScanner({ root, chatStoreReason: 'the store is not wired in this build' }).refresh(listed([dir]));
  assert.equal(named.contextGraph.sources.chatStore.reason, 'the store is not wired in this build');
  // An accessor that throws is an error with a source, and the other source
  // still publishes.
  const throwing = await createTopologyScanner({
    root, catalog: () => { throw new Error('catalog exploded'); },
    sessions: () => [{ id: 'chat-9', provider: 'codex', model: 'gpt-6-astra' }],
  }).refresh(listed([dir]));
  assert.deepEqual([throwing.contextGraph.available, throwing.contextGraph.errors], [true, [{ source: 'catalog', reason: 'catalog exploded' }]]);
  assert.equal(idsOf(throwing.contextGraph).includes('chat-session:chat-9'), true);
  // An accessor that returns the wrong shape is not an empty graph either: the
  // source keeps its own reason and the pass records what it could not read.
  const wrongShape = await createTopologyScanner({ root, catalog: () => 'nope', sessions: () => ({ id: 'chat-1' }) }).refresh(listed([dir]));
  assert.deepEqual([wrongShape.contextGraph.available, wrongShape.contextGraph.nodes.length], [false, 0]);
  assert.deepEqual(wrongShape.contextGraph.errors, [{ source: 'catalog', reason: 'the resource catalog returned no snapshot' }]);
  assert.equal(wrongShape.contextGraph.sources.chatStore.reason, 'the chat store returned no session summaries');
});

test('refresh: a bounded pass reports what it could not read, never a silent empty map', async () => {
  const root = tempRoot('honest');
  const dir = worktree(root, 'sixteen', { 'package.json': JSON.stringify({ name: 'sixteen' }) });
  // No root at all: the map says so instead of claiming the machine is clean.
  const rootless = await createTopologyScanner({}).refresh(listed([dir]));
  assert.deepEqual([rootless.dependencies.available, rootless.dependencies.reason], [false, 'no trusted ecosystem root is configured']);
  assert.deepEqual(rootless.dependencies.errors, [{ worktree: null, reason: 'no trusted ecosystem root is configured' }]);
  // A root that is a file, and a root that does not exist.
  const asFile = path.join(root, 'sixteen', 'package.json');
  const fileRoot = await createTopologyScanner({ root: asFile }).refresh(listed([dir]));
  assert.equal(fileRoot.dependencies.reason, 'the configured root is not an available directory');
  const gone = await createTopologyScanner({ root: path.join(root, 'not-here') }).refresh(listed([dir]));
  assert.equal(gone.dependencies.reason, 'the configured root is not an available directory');
  assert.equal(gone.dependencies.nodes.length, 0);
});
