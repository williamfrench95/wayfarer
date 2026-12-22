'use strict';

/*
 * Cockpit topology: bounded, cached, read-only dependency and context maps
 * for the worktrees the Operations console already lists.
 *
 *   createTopologyScanner(options) -> {
 *     refresh(worktrees, onUpdate)  async: one bounded pass, never rejects
 *     snapshot()                    sync: { dependencies, contextGraph }
 *     dependencies()                sync: the dependency map only
 *     contextGraph()                sync: the context map only
 *   }
 *
 * Both maps are published from the last completed background pass, so the read
 * path is a cache read: no dashboard request waits on a disk, a manifest parse
 * or the resource catalog, and a slow or wedged pass delays nothing.
 *
 * dependencies
 *   Inspected roots are exactly the `worktree` paths of the caller's trusted
 *   `git worktree list` listing (at most maxWorktrees, the default 32), and
 *   each one must resolve to a real directory inside the configured root
 *   before a single byte is read. Per root only the top-level dependency
 *   manifests are opened - package.json, pyproject.toml and requirements*.txt,
 *   by name from a bounded non-recursive listing; no source file is scanned,
 *   no lockfile, no node_modules, no install and no network access. The module
 *   has no write path, spawns no child process and never calls git.
 *
 *   {
 *     at, stale, available, reason, root, bounds,
 *     truncated, worktrees, manifests, nodes, edges, errors
 *   }
 *
 *   nodes  { id, kind, ... }
 *     worktree    { label, branch, head }
 *     manifest    { name, worktree, bytes, parsed, declarations }
 *     dependency  { ecosystem: 'npm'|'python', label, internal }
 *   edges  { from, to, kind, declared, source, evidence, spec? }
 *     manifest              worktree -> manifest      declared: false
 *     declared-dependency   manifest -> dependency    declared: true
 *     declared-include      manifest -> manifest      declared: true
 *     workspace-dependency  worktree -> worktree      declared: false
 *
 *   `declared` states the provenance of an edge: true only when a manifest
 *   under the inspected root literally declares it, false when it is inferred
 *   from a name match or from the worktree listing. Every edge carries the
 *   manifest name it came from (`source`) and the section or line it was read
 *   at (`evidence`), and no path below a worktree root - which the snapshot
 *   already exposes - is ever published.
 *
 *   The one inferred dependency edge is a declared name that matches another
 *   inspected worktree's own package name (`workspace-dependency`), at most
 *   once per worktree pair and ecosystem.
 *
 * contextGraph
 *   Metadata only, from accessors the caller injects:
 *
 *     catalog()   -> the in-process resource snapshot ({codex:{sessions:[]}})
 *     sessions()  -> cockpit chat session summaries
 *
 *   Only an allow-listed set of fields is republished (ids, provider, model,
 *   mode, relation, parent id, counters and timestamps). A title, a prompt, a
 *   message, a credential or any other free text an accessor hands in is
 *   dropped instead of forwarded. When an accessor is missing, that source
 *   reports `available: false` with its reason rather than an empty graph that
 *   would read as "there is nothing here".
 *
 * Safety, each property covered by cockpit-topology.test.cjs:
 *   * No child process, no network, no write, no git index or worktree read
 *     other than the manifest files themselves.
 *   * Every read is bounded: one pass at a time, per-root deadline,
 *     `concurrency` roots at a time (2), at most `maxWorktrees` roots (32),
 *     `maxManifests` manifests per root (8), `maxBytes` per manifest (256 KiB),
 *     `maxNodes`/`maxEdges` on the published graph and a `cacheMs` (60s) read
 *     cache. A first listing is all-unread until the background pass lands.
 *   * A package.json whose known shape is wrong is refused with an error
 *     instead of being read as "no dependencies"; a pyproject.toml is read by
 *     a bounded line scanner and stays `parsed: 'partial'`, so the map never
 *     claims a completeness it does not have. A requirement line the scanner
 *     cannot read - prose, an option, an include, a direct reference - keeps no
 *     name and no constraint, so nothing is published that was not declared.
 *   * refresh() never overlaps and never rejects, so background enrichment can
 *     never become an unhandled rejection inside the proxy.
 */

const fs = require('node:fs');
const path = require('node:path');

// The defaults are the shipped contract: two roots at a time, at most 32
// roots, a 60-second read cache, a four-second per-root deadline, 256 KiB per
// manifest and eight manifests per root.
const DEFAULTS = Object.freeze({
  timeoutMs: 4000,
  concurrency: 2,
  maxWorktrees: 32,
  cacheMs: 60000,
  maxBytes: 262144,
  maxManifests: 8,
  maxNodes: 500,
  maxEdges: 1000,
  maxSessions: 32,
});

// A caller may tune the scanner down or up inside these bounds and no further.
const LIMITS = Object.freeze({
  timeoutMs: [250, 30000],
  concurrency: [1, 8],
  maxWorktrees: [1, 64],
  cacheMs: [0, 900000],
  maxBytes: [4096, 4194304],
  maxManifests: [1, 32],
  maxNodes: [1, 5000],
  maxEdges: [1, 5000],
  maxSessions: [1, 256],
});

// The only manifest names this module can open, plus the one glob it resolves
// by name from a bounded listing of the worktree root.
const PACKAGE_MANIFESTS = Object.freeze(['package.json', 'pyproject.toml']);
const REQUIREMENTS_MANIFEST = /^requirements[a-z0-9._-]*\.txt$/i;
const ENTRIES_SCANNED = 64;
const CATALOG_PROVIDERS = Object.freeze(['codex', 'claude', 'deepseek', 'agy']);
const NPM_SECTIONS = Object.freeze(['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']);
const BUNDLE_SECTIONS = Object.freeze(['bundledDependencies', 'bundleDependencies']);
const HAS_CONTROL = /[\u0000-\u001f\u007f]/;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SCOPED_NAME = /^@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SPEC_CHARS = /[^A-Za-z0-9.+_*<>=!~,^ -]/g;
// A readable constraint starts with a comparison operator, a version or a
// wildcard. Anything else is a direct reference (`file:`, `git+`, `npm:`, a
// path or a dist-tag), which this module refuses to publish as a spec.
const SPEC_LEAD = /^(?:[<>=!~^]|v?[0-9]|\*)/;
const QUOTED = /["']([^"']*)["']/g;
// An inline table inside a requirement array is a group include or a poetry
// table, never a distribution: the table is dropped, the rest of the line is
// still read.
const INLINE_TABLE = /\{[^}]*\}/g;
const PY_TABLE = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
const PY_ASSIGN = /^\s*([A-Za-z0-9_.'"]+)\s*=\s*(.*)$/;
const PY_GROUP_DEPENDENCIES = /^tool\.poetry\.group\.[^.]+\.dependencies$/;
const PY_GROUP = /^tool\.poetry\.group\.[^.]+$/;
// The text after a distribution name must be a constraint, extras, a direct
// reference, a marker or nothing at all; a line that carries prose instead is
// not a requirement this module can read, so no name is published for it.
const REQUIREMENT_TAIL = /^\s*(?:\[|\(|@|;|[<>=!~]|$)/;
const REQUIREMENT_NAME = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/;

const DEFAULT_CATALOG_REASON = 'the in-process resource catalog was not provided';
const DEFAULT_CHAT_REASON = 'the cockpit chat store publishes session summaries only over its authenticated HTTP route; no programmatic accessor exists and its state file is not an exposed read path';
const DEFAULT_CONTEXT_REASON = 'no context accessor was provided: the chat store has no programmatic session accessor and the resource catalog was not injected';

function bound(name, value, fallback) {
  const [min, max] = LIMITS[name];
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function cleanText(value, max) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

// A package name is only ever published after it matches the npm/PEP 508
// charset, so a manifest key can never smuggle control characters or prose
// into the graph.
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 214 || HAS_CONTROL.test(text)) return null;
  return PLAIN_NAME.test(text) || SCOPED_NAME.test(text) ? text : null;
}

// Version specs are secondary evidence: they are reduced to a safe constraint
// charset and dropped entirely for a direct URL reference (which could carry a
// credential) and for anything that is not a string.
function cleanSpec(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const cleaned = text.replace(SPEC_CHARS, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || !SPEC_LEAD.test(cleaned)) return null;
  return cleaned.slice(0, 64);
}

// The identity a declared dependency is matched by: an npm name is taken as
// written, a python name is PEP 503 normalised. Two spellings of one package
// therefore resolve to one node and one owner, never to two.
function nameKey(ecosystem, name) {
  const text = String(name == null ? '' : name);
  return ecosystem === 'python' ? text.replace(/[-_.]+/g, '-').toLowerCase() : text;
}

function counter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function stamp(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

// One dependency name keeps its first spec and up to three evidence labels, so
// the same package declared in two sections is one honest row, not two.
function remember(map, name, spec, evidence) {
  if (!name) return;
  const row = map.get(name);
  if (!row) { map.set(name, { name, spec: spec || null, evidence: evidence || null }); return; }
  if (!row.spec && spec) row.spec = spec;
  const parts = typeof row.evidence === 'string' && row.evidence ? row.evidence.split(', ') : [];
  if (evidence && !parts.includes(evidence) && parts.length < 3) row.evidence = [...parts, evidence].join(', ');
}

/*
 * package.json. Only the declared dependency tables are read. A table that is
 * present but not shaped like a dependency table - or a name that is not a
 * package name, or a version that is not a string - refuses the whole
 * manifest: an unreadable declaration is never reported as "no dependency".
 */
function parsePackageJson(text) {
  let value;
  try {
    value = JSON.parse(String(text == null ? '' : text));
  } catch {
    return { ok: false, error: 'package.json is not valid JSON' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'package.json is not a JSON object' };
  const deps = new Map();
  for (const section of NPM_SECTIONS) {
    if (!(section in value)) continue;
    const table = value[section];
    if (!table || typeof table !== 'object' || Array.isArray(table)) return { ok: false, error: 'package.json declares an unusable ' + section + ' section' };
    for (const [rawName, rawSpec] of Object.entries(table)) {
      const name = cleanName(rawName);
      if (!name) return { ok: false, error: 'package.json declares an unusable dependency name' };
      if (typeof rawSpec !== 'string') return { ok: false, error: 'package.json declares a non-string version for ' + name };
      remember(deps, name, cleanSpec(rawSpec), section);
    }
  }
  for (const section of BUNDLE_SECTIONS) {
    if (!(section in value)) continue;
    const list = value[section];
    if (!Array.isArray(list)) return { ok: false, error: 'package.json declares an unusable ' + section + ' section' };
    for (const rawName of list) {
      const name = cleanName(rawName);
      if (!name) return { ok: false, error: 'package.json declares an unusable dependency name' };
      remember(deps, name, null, section);
    }
  }
  return { ok: true, partial: false, value: {
    name: cleanName(value.name), version: cleanText(value.version, 40), deps: [...deps.values()] } };
}

function pyDeclares(section, key) {
  if (section === 'project') return key === 'dependencies';
  if (section === 'project.optional-dependencies') return true;
  if (section === 'dependency-groups') return true;
  if (section === 'tool.poetry.dependencies' || section === 'tool.poetry.dev-dependencies') return key !== 'python';
  if (PY_GROUP_DEPENDENCIES.test(section)) return key !== 'python';
  if (PY_GROUP.test(section)) return key === 'dependencies';
  return section === 'build-system' && key === 'requires';
}

// A PEP 508 requirement string reduced to its distribution name, then its
// constraint. Extras, environment markers and direct URLs never reach the map.
function requirementName(raw) {
  const text = String(raw == null ? '' : raw).split(';')[0].trim();
  return cleanName(text.split(/[\[<>=!~@\s]/, 1)[0]);
}

function requirementSpec(raw) {
  const text = String(raw == null ? '' : raw).split(';')[0].trim();
  const match = /^[A-Za-z0-9][A-Za-z0-9._-]*\s*(\[[^\]]*\])?\s*(.*)$/.exec(text);
  return match ? cleanSpec(match[2]) : null;
}

// A requirement this module can actually read: a distribution name followed by
// nothing, a constraint, extras, a direct reference or a marker.
function requirementLike(raw) {
  const text = String(raw == null ? '' : raw).split(';')[0];
  const match = REQUIREMENT_NAME.exec(text);
  if (!match || !cleanName(match[1])) return false;
  return REQUIREMENT_TAIL.test(text.slice(match[0].length));
}

function collectQuoted(line, deps, evidence) {
  const text = String(line == null ? '' : line).replace(INLINE_TABLE, ' ');
  QUOTED.lastIndex = 0;
  let match;
  while ((match = QUOTED.exec(text))) {
    if (!requirementLike(match[1])) continue;
    remember(deps, requirementName(match[1]), requirementSpec(match[1]), evidence);
  }
}

/*
 * pyproject.toml, read by a bounded line scanner instead of a TOML parser: the
 * module ships no dependencies and must never claim more than it read, so the
 * result is always `partial`. Only the standard declaration tables are
 * consulted; a key that is not a distribution name in one of them is ignored,
 * never guessed at.
 */
function parsePyproject(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  const deps = new Map();
  let section = '';
  let open = null;
  let name = null;
  for (const line of lines) {
    if (open) {
      collectQuoted(line, deps, open);
      if (line.includes(']')) open = null;
      continue;
    }
    const table = PY_TABLE.exec(line);
    if (table) { section = table[1].trim(); continue; }
    const assign = PY_ASSIGN.exec(line);
    if (!assign) continue;
    const key = assign[1].trim().replace(/^['"]|['"]$/g, '');
    if (section === 'project' && key === 'name') {
      name = cleanName(assign[2].trim().replace(/^['"]|['"]$/g, '')) || name;
      continue;
    }
    if (!pyDeclares(section, key)) continue;
    const evidence = section + '.' + key;
    const rest = assign[2].trim();
    if (rest.startsWith('[')) {
      collectQuoted(rest, deps, evidence);
      if (!rest.includes(']')) open = evidence;
      continue;
    }
    if (rest.startsWith('{')) {
      // A poetry inline table: the key is the package, `version` is the only
      // spec read, and a git/path/url source stays a declaration without one.
      const version = /version\s*=\s*["']([^"']*)["']/.exec(rest);
      if (!/include-group/.test(rest)) remember(deps, cleanName(key), version ? version[1] : null, evidence);
      continue;
    }
    remember(deps, cleanName(key), rest.replace(/^['"]|['"]$/g, ''), evidence);
  }
  return { ok: true, partial: true, value: { name, deps: [...deps.values()] } };
}

/*
 * requirements*.txt: comments, index options and include directives are not
 * dependencies. An include is published as a declaration of its own (a
 * manifest -> manifest edge) but is never followed, so the pass stays bounded
 * by the listing it was given.
 */
function parseRequirements(text) {
  const deps = [];
  const includes = [];
  const rows = String(text == null ? '' : text).split(/\r?\n/);
  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index].replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('-')) {
      const include = /^(?:-r|--requirement)\s+(.+)$/.exec(line);
      if (include) includes.push({ target: include[1].trim(), line: index + 1 });
      continue;
    }
    if (!requirementLike(line)) continue;
    const name = requirementName(line);
    if (!name) continue;
    deps.push({ name, spec: requirementSpec(line), line: index + 1 });
  }
  return { deps, includes };
}

function defaultIO() {
  return {
    lstat: file => fs.promises.lstat(file),
    readFile: (file, encoding) => fs.promises.readFile(file, encoding),
    readdir: dir => fs.promises.readdir(dir, { withFileTypes: true }),
    realpath: file => fs.promises.realpath(file),
  };
}

/*
 * The lexical half of path trust: absolute, normalized, free of control
 * characters and nothing else. It is the cache key both halves derive the same
 * way, so a cached entry is always a hit.
 */
function lexicalKey(value) {
  if (typeof value !== 'string') return null;
  const candidate = value.trim();
  if (!candidate || HAS_CONTROL.test(candidate) || !path.isAbsolute(candidate)) return null;
  try { return path.resolve(candidate); } catch { return null; }
}

function describe(error) {
  if (!error) return 'dependency manifests unavailable';
  const message = typeof error.message === 'string' ? error.message : String(error);
  return message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || 'dependency manifests unavailable';
}

class TopologyTimeout extends Error {
  constructor(timeoutMs) {
    super('dependency manifests timed out after ' + timeoutMs + 'ms');
    this.name = 'TopologyTimeout';
    this.code = 'TOPOLOGY_TIMEOUT';
  }
}

// The bound does not depend on the read honouring its own timeout: a wedged
// pass is abandoned here and reported as an error. The abandoned promise is
// still observed so it can never surface as an unhandled rejection.
function withDeadline(promise, timeoutMs) {
  let timer = null;
  const observed = Promise.resolve(promise);
  observed.catch(() => {});
  return Promise.race([
    observed,
    new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new TopologyTimeout(timeoutMs)), timeoutMs); }),
  ]).finally(() => { clearTimeout(timer); });
}

// Nodes and edges share one cap each, and a node that was refused is never the
// endpoint of an edge: a truncated graph stays consistent.
function graphBuilder(maxNodes, maxEdges) {
  const nodes = [];
  const edges = [];
  const index = new Map();
  let truncated = false;
  return {
    nodes,
    edges,
    isTruncated: () => truncated,
    node(id, shape) {
      if (typeof id !== 'string' || !id) return null;
      const existing = index.get(id);
      if (existing) return existing;
      if (nodes.length >= maxNodes) { truncated = true; return null; }
      const created = { id, ...shape };
      index.set(id, created);
      nodes.push(created);
      return created;
    },
    edge(from, to, shape) {
      if (typeof from !== 'string' || !from || typeof to !== 'string' || !to) return false;
      if (edges.length >= maxEdges) { truncated = true; return false; }
      edges.push({ from, to, ...shape });
      return true;
    },
  };
}

function createTopologyScanner(options) {
  const settings = options && typeof options === 'object' ? options : {};
  const bounds = {
    timeoutMs: bound('timeoutMs', settings.timeoutMs, DEFAULTS.timeoutMs),
    concurrency: bound('concurrency', settings.concurrency, DEFAULTS.concurrency),
    maxWorktrees: bound('maxWorktrees', settings.maxWorktrees, DEFAULTS.maxWorktrees),
    cacheMs: bound('cacheMs', settings.cacheMs, DEFAULTS.cacheMs),
    maxBytes: bound('maxBytes', settings.maxBytes, DEFAULTS.maxBytes),
    maxManifests: bound('maxManifests', settings.maxManifests, DEFAULTS.maxManifests),
    maxNodes: bound('maxNodes', settings.maxNodes, DEFAULTS.maxNodes),
    maxEdges: bound('maxEdges', settings.maxEdges, DEFAULTS.maxEdges),
    maxSessions: bound('maxSessions', settings.maxSessions, DEFAULTS.maxSessions),
  };
  const rootValue = typeof settings.root === 'string' ? settings.root.trim() : '';
  const root = rootValue && !HAS_CONTROL.test(rootValue) && path.isAbsolute(rootValue) ? path.resolve(rootValue) : null;
  const published = { ...bounds, root };
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now();
  const io = { ...defaultIO(), ...(settings.io && typeof settings.io === 'object' ? settings.io : {}) };
  const catalog = typeof settings.catalog === 'function' ? settings.catalog : null;
  const sessions = typeof settings.sessions === 'function' ? settings.sessions : null;
  const chatReason = cleanText(settings.chatStoreReason, 200) || DEFAULT_CHAT_REASON;
  const cache = new Map();
  const refusals = new Map();
  let inflight = null;
  let passes = 0;
  let checks = 0;
  let rootReal = null;
  let rootChecked = false;
  let dependencies = {
    at: null, available: false, reason: root ? 'no pass has completed yet' : 'no trusted ecosystem root is configured',
    root, bounds: published, truncated: false, worktrees: 0, manifests: [], nodes: [], edges: [], errors: [],
  };
  let contextGraph = {
    at: null, available: false, reason: 'no pass has completed yet',
    bounds: { maxSessions: bounds.maxSessions, cacheMs: bounds.cacheMs },
    sources: {
      catalog: { available: false, reason: catalog ? 'no pass has completed yet' : DEFAULT_CATALOG_REASON, evidence: 'resources.codex.sessions, resources.<provider>.models' },
      chatStore: { available: false, reason: sessions ? 'no pass has completed yet' : chatReason, evidence: 'cockpit chat session summaries' },
    },
    nodes: [], edges: [], errors: [],
  };

  /*
   * Every published view is detached from the cache. The scanner itself never
   * mutates a published map, and a dashboard caller reading `stale` or
   * filtering `nodes` must not be able to reach back into the record the next
   * pass reuses, so the two arrays and their rows are copied on the way out.
   */
  function view(graph) {
    return { ...graph, nodes: graph.nodes.map(node => ({ ...node })),
      edges: graph.edges.map(edge => ({ ...edge })),
      stale: graph.at != null && now() - graph.at >= bounds.cacheMs };
  }

  async function safeLstat(file) {
    // The stat carries the pass deadline like the manifest read does: a wedged
    // lstat is abandoned here and reported as a missing path rather than
    // holding the pass - and with it every later refresh - open forever.
    try { return await withDeadline(io.lstat(file), bounds.timeoutMs); } catch { return null; }
  }

  async function safeRealpath(file) {
    try { return await withDeadline(io.realpath(file), bounds.timeoutMs); } catch { return null; }
  }

  /*
   * The filesystem half of path trust, reached only from a background pass: a
   * path is trusted only after it is absolute, free of control characters, a
   * real (not symlinked) directory and inside the configured root. Nothing here
   * writes to a candidate, not even to prove it is writable.
   */
  async function resolveTrusted(raw) {
    const key = lexicalKey(raw);
    if (!key) return { ok: false, reason: 'worktree path is not an absolute directory path' };
    const stat = await safeLstat(key);
    if (!stat) return { ok: false, reason: 'worktree path is not an available directory' };
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) return { ok: false, reason: 'worktree path is a symbolic link' };
    if (typeof stat.isDirectory === 'function' && !stat.isDirectory()) return { ok: false, reason: 'worktree path is not an available directory' };
    if (!rootReal) return { ok: true, dir: key };
    const real = await safeRealpath(key);
    if (!real) return { ok: false, reason: 'worktree path is not an available directory' };
    if (!real || !real.toLowerCase().startsWith(rootReal.toLowerCase() + path.sep)) {
      return { ok: false, reason: 'worktree path is outside the trusted root' };
    }
    return { ok: true, dir: real };
  }

  async function ensureRoot() {
    if (rootChecked) return rootReal;
    rootChecked = true;
    rootReal = null;
    if (!root) return null;
    const stat = await safeLstat(root);
    if (!stat || (typeof stat.isDirectory === 'function' && !stat.isDirectory())) return null;
    rootReal = await safeRealpath(root);
    // The configured root may be spelled with a short (8.3) or differently
    // cased path, so the trust boundary is compared canonical-to-canonical:
    // a worktree resolved under the same directory is inside it, while a
    // sibling whose name merely shares a prefix still is not.
    if (!rootReal) rootReal = root;
    return rootReal;
  }

  // A single non-recursive listing of one worktree root, capped at
  // ENTRIES_SCANNED entries: it discovers the top-level requirements*.txt
  // names and nothing else. No recursion, no source file, no lockfile.
  async function discoverManifests(dir) {
    const names = [];
    for (const fixed of PACKAGE_MANIFESTS) {
      const stat = await safeLstat(path.join(dir, fixed));
      if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) continue;
      if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) continue;
      names.push(fixed);
    }
    let entries = [];
    try { entries = await io.readdir(dir); } catch { entries = []; }
    const all = Array.isArray(entries) ? entries : [];
    const requirements = [];
    for (const entry of all.slice(0, ENTRIES_SCANNED)) {
      if (!entry || !REQUIREMENTS_MANIFEST.test(String(entry.name || ''))) continue;
      if (typeof entry.isFile === 'function' && !entry.isFile()) continue;
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      requirements.push(String(entry.name));
    }
    requirements.sort();
    names.push(...requirements);
    return { names, truncated: all.length > ENTRIES_SCANNED || names.length > bounds.maxManifests };
  }

  // Read one manifest by name, bounded by maxBytes before and after the read.
  // The parse result is returned raw: the caller decides what a refusal means.
  async function readManifest(dir, name) {
    const file = path.join(dir, name);
    const stat = await safeLstat(file);
    if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) return { name, error: 'manifest is not a readable file' };
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) return { name, error: 'manifest is a symbolic link' };
    const size = Number(stat.size);
    if (Number.isFinite(size) && size > bounds.maxBytes) return { name, bytes: Math.floor(size), error: 'manifest exceeds the ' + bounds.maxBytes + '-byte read bound' };
    let text;
    try { text = await io.readFile(file, 'utf8'); } catch (error) { return { name, error: describe(error) }; }
    if (Buffer.isBuffer(text)) text = text.toString('utf8');
    else if (typeof text !== 'string') text = String(text);
    const bytes = Buffer.byteLength(text);
    if (bytes > bounds.maxBytes) return { name, bytes, error: 'manifest exceeds the ' + bounds.maxBytes + '-byte read bound' };
    return { name, bytes, source: text };
  }

  function declarationsOf(manifest) {
    if (manifest.name === 'package.json') {
      const parsed = parsePackageJson(manifest.source);
      if (!parsed.ok) return { error: parsed.error };
      return { packageName: parsed.value.name, parsed: 'json', declarations: parsed.value.deps.map(dep => ({
        ecosystem: 'npm', name: dep.name, spec: dep.spec, source: 'package.json', evidence: dep.evidence })) };
    }
    if (manifest.name === 'pyproject.toml') {
      const parsed = parsePyproject(manifest.source);
      return { packageName: parsed.value.name, parsed: 'partial', declarations: parsed.value.deps.map(dep => ({
        ecosystem: 'python', name: dep.name, spec: dep.spec, source: 'pyproject.toml', evidence: dep.evidence })) };
    }
    const parsed = parseRequirements(manifest.source);
    return { parsed: 'text', declarations: parsed.deps.map(dep => ({
      ecosystem: 'python', name: dep.name, spec: dep.spec, source: manifest.name, evidence: 'line ' + dep.line })),
      includes: parsed.includes.map(include => ({ target: path.basename(include.target), raw: include.target, evidence: 'line ' + include.line })) };
  }

  // One worktree root, bounded by its own byte caps and never by the caller's
  // patience: the whole read is what the deadline in check() wraps.
  async function inspect(dir) {
    const record = { at: now(), manifests: [], declarations: [], includes: [], packageName: null, pythonName: null, errors: [] };
    const discovered = await discoverManifests(dir);
    const chosen = discovered.names.slice(0, bounds.maxManifests);
    if (discovered.names.length > chosen.length || discovered.truncated) record.truncated = true;
    const read = new Set();
    for (const name of chosen) {
      const manifest = await readManifest(dir, name);
      if (manifest.error) {
        record.errors.push({ name, reason: manifest.error });
        record.manifests.push({ name, bytes: manifest.bytes == null ? null : manifest.bytes, parsed: null, declarations: 0, error: manifest.error });
        continue;
      }
      const outcome = declarationsOf(manifest);
      read.add(name);
      if (outcome.error) {
        record.errors.push({ name, reason: outcome.error });
        record.manifests.push({ name, bytes: manifest.bytes, parsed: null, declarations: 0, error: outcome.error });
        continue;
      }
      if (outcome.packageName) {
        if (name === 'package.json') record.packageName = outcome.packageName;
        else record.pythonName = outcome.packageName;
      }
      for (const declaration of outcome.declarations) record.declarations.push(declaration);
      for (const include of outcome.includes || []) record.includes.push({ ...include, from: name });
      record.manifests.push({ name, bytes: manifest.bytes, parsed: outcome.parsed, declarations: outcome.declarations.length });
    }
    // An include is only published when its target is a manifest this same
    // worktree actually read, so a directive can never invent a node for a
    // path outside the inspected set.
    record.includes = record.includes.filter(include => include.raw &&
      !include.raw.includes('/') && !include.raw.includes('\\') && !include.raw.startsWith('.') && read.has(include.target));
    return record;
  }

  async function check(dir) {
    const startedAt = now();
    try {
      return await withDeadline(inspect(dir), bounds.timeoutMs);
    } catch (error) {
      return { at: startedAt, manifests: [], declarations: [], includes: [], packageName: null, pythonName: null, errors: [{ name: null, reason: describe(error) }] };
    }
  }

  /*
   * The published dependency map: assembled from the read cache for whichever
   * worktree list is current when the pass finishes. An entry with no cache
   * record is reported as an error rather than silently dropped, so a first
   * listing is honestly "not read yet" instead of "no dependencies".
   */
  function assemble(list) {
    const graph = graphBuilder(bounds.maxNodes, bounds.maxEdges);
    const manifests = [];
    const errors = [];
    const npmNames = new Map();
    const pythonNames = new Map();
    const manifestOwners = new Map();
    const workspaceEdges = new Set();
    // Two spellings of one root share one cache record, so the published count
    // is the number of distinct roots actually inspected, not listing entries.
    const inspected = new Set();
    const listed = Array.isArray(list) ? list : [];

    for (let position = 0; position < listed.length; position += 1) {
      const entry = listed[position] && typeof listed[position] === 'object' ? listed[position] : {};
      const raw = entry.path;
      const key = lexicalKey(raw);
      if (!key) {
        errors.push({ worktree: null, reason: typeof raw === 'string' && raw.trim() ? 'worktree path is not an absolute directory path' : 'worktree path not reported' });
        continue;
      }
      const worktreeId = 'worktree:' + key;
      graph.node(worktreeId, { kind: 'worktree', label: path.basename(key), branch: cleanText(entry.branch, 120), head: cleanText(entry.head, 64) });
      const record = cache.get(key);
      if (!record) {
        errors.push({ worktree: key, reason: refusals.get(raw) || (position >= bounds.maxWorktrees ? 'beyond the ' + bounds.maxWorktrees + ' worktree scan bound' : 'dependency manifests not read yet') });
        continue;
      }
      inspected.add(record);
      if (record.packageName) npmNames.set(record.packageName, worktreeId);
      if (record.pythonName) pythonNames.set(nameKey('python', record.pythonName), worktreeId);
      if (record.truncated) errors.push({ worktree: key, reason: 'manifest list truncated at the ' + bounds.maxManifests + ' manifest bound' });
      for (const failure of record.errors) {
        errors.push({ worktree: key, name: failure.name, reason: failure.reason });
      }
      const readNames = new Set(record.manifests.filter(manifest => !manifest.error).map(manifest => manifest.name));
      for (const manifest of record.manifests) {
        manifests.push({ worktree: key, ...manifest });
        const manifestId = 'manifest:' + key + '|' + manifest.name;
        if (graph.node(manifestId, { kind: 'manifest', name: manifest.name, worktree: key, bytes: manifest.bytes,
          parsed: manifest.parsed, declarations: manifest.declarations }) == null) continue;
        manifestOwners.set(manifestId, worktreeId);
        graph.edge(worktreeId, manifestId, { kind: 'manifest', declared: false, source: manifest.name, evidence: 'worktree listing' });
      }
      for (const declaration of record.declarations) {
        const manifestId = 'manifest:' + key + '|' + declaration.source;
        const ecosystem = declaration.ecosystem;
        const id = 'dependency:' + ecosystem + ':' + nameKey(ecosystem, declaration.name);
        const node = graph.node(id, { kind: 'dependency', ecosystem, label: declaration.name, internal: false });
        if (!node) continue;
        graph.edge(manifestId, id, { kind: 'declared-dependency', declared: true, ecosystem,
          source: declaration.source, evidence: declaration.evidence || declaration.source, spec: declaration.spec || null });
      }
      for (const include of record.includes) {
        const targetId = 'manifest:' + key + '|' + include.target;
        if (!readNames.has(include.target)) continue;
        graph.edge('manifest:' + key + '|' + include.from, targetId, { kind: 'declared-include', declared: true,
          source: include.from, evidence: include.evidence });
      }
    }

    // A declared dependency that names another inspected worktree package is
    // the one inferred edge this module adds; it is never `declared`, so the
    // two provenances stay distinguishable in the published map. The naming
    // map is only complete once every inspected root has been read, so this
    // runs after the listing loop: a dependency on a package that appears
    // later in the worktree list resolves exactly like an earlier one.
    const owners = new Map();
    for (const [name, owner] of npmNames) owners.set('npm|' + name, owner);
    for (const [name, owner] of pythonNames) owners.set('python|' + name, owner);
    for (const node of graph.nodes) {
      if (node.kind !== 'dependency') continue;
      const owner = owners.get(node.ecosystem + '|' + nameKey(node.ecosystem, node.label));
      if (!owner) continue;
      node.internal = true;
      for (const edge of graph.edges) {
        if (edge.to !== node.id || edge.kind !== 'declared-dependency') continue;
        const from = manifestOwners.get(edge.from);
        if (!from || from === owner) continue;
        // One relation per worktree pair and ecosystem: two manifests in one
        // worktree that declare the same package are one edge, while the same
        // pair declared in npm and in python stays two.
        const pair = from + '|' + owner + '|' + node.ecosystem;
        if (workspaceEdges.has(pair)) continue;
        if (graph.edge(from, owner, { kind: 'workspace-dependency', declared: false, ecosystem: node.ecosystem,
          source: edge.source, evidence: 'declared name matches a worktree package' })) workspaceEdges.add(pair);
      }
    }

    return {
      at: now(), available: true, reason: null, root, bounds: published,
      truncated: graph.isTruncated(), worktrees: inspected.size, manifests,
      nodes: graph.nodes, edges: graph.edges, errors: errors.slice(0, 40),
    };
  }

  // The context map from the metadata accessors. Free text (a title, a prompt,
  // a message) is never in the allow-list, so an accessor cannot widen it.
  function buildContext() {
    const graph = graphBuilder(bounds.maxNodes, bounds.maxEdges);
    // Sessions and models beyond the per-source bound are counted, so a
    // truncated context map reports that it is bounded instead of reading as
    // a complete census of the account.
    let truncated = false;
    const sources = {
      catalog: { available: false, reason: catalog ? 'the resource catalog returned no snapshot' : DEFAULT_CATALOG_REASON,
        evidence: 'resources.codex.sessions, resources.<provider>.models' },
      chatStore: { available: false, reason: sessions ? 'the chat store returned no session summaries' : chatReason,
        evidence: 'cockpit chat session summaries' },
    };
    const errors = [];
    if (catalog) {
      let snapshot = null;
      try { snapshot = catalog(); } catch (error) { errors.push({ source: 'catalog', reason: describe(error) }); }
      if (snapshot && typeof snapshot === 'object') {
        sources.catalog = { available: true, reason: null, evidence: 'resources.codex.sessions, resources.<provider>.models' };
        for (const provider of CATALOG_PROVIDERS) {
          const block = snapshot[provider];
          if (!block || typeof block !== 'object') continue;
          const providerId = 'provider:' + provider;
          graph.node(providerId, { kind: 'provider', label: provider });
          const allRows = Array.isArray(block.sessions) ? block.sessions : [];
          const rows = allRows.slice(0, bounds.maxSessions);
          if (allRows.length > rows.length) truncated = true;
          for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const id = cleanText(row.id, 80);
            if (!id) continue;
            const model = cleanText(row.model, 120);
            const sessionId = 'native-session:' + provider + ':' + id;
            graph.node(sessionId, { kind: 'native-session', provider, label: id, model, updatedAt: stamp(row.at),
              input: counter(row.input), output: counter(row.output), source: 'resources.' + provider + '.sessions' });
            graph.edge(sessionId, providerId, { kind: 'provider', declared: false, source: 'resources.' + provider + '.sessions', evidence: 'per-session counters' });
            const modelId = model ? 'model:' + provider + ':' + model : null;
            graph.node(modelId, { kind: 'model', provider, label: model });
            graph.edge(sessionId, modelId, { kind: 'model', declared: false, source: 'resources.' + provider + '.sessions', evidence: 'latest observed model' });
          }
          const allModels = Array.isArray(block.models) ? block.models : [];
          const models = allModels.slice(0, bounds.maxSessions);
          if (allModels.length > models.length) truncated = true;
          for (const model of models) {
            const label = cleanText(model && model.model, 120);
            if (!label) continue;
            const modelId = 'model:' + provider + ':' + label;
            graph.node(modelId, { kind: 'model', provider, label });
            graph.edge(providerId, modelId, { kind: 'observed-model', declared: false, source: 'resources.' + provider + '.models',
              evidence: 'aggregate counters', requests: counter(model.requests) });
          }
        }
      } else if (!errors.length) {
        errors.push({ source: 'catalog', reason: 'the resource catalog returned no snapshot' });
      }
    }
    if (sessions) {
      let list = null;
      try { list = sessions(); } catch (error) { errors.push({ source: 'chatStore', reason: describe(error) }); }
      if (Array.isArray(list)) {
        sources.chatStore = { available: true, reason: null, evidence: 'cockpit chat session summaries' };
        const rows = list.slice(0, bounds.maxSessions);
        if (list.length > rows.length) truncated = true;
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const id = cleanText(row.id, 80);
          if (!id) continue;
          const provider = cleanText(row.provider, 40);
          const model = cleanText(row.model, 120);
          const sessionId = 'chat-session:' + id;
          graph.node(sessionId, { kind: 'chat-session', provider, model, mode: cleanText(row.mode, 24),
            relation: cleanText(row.relation, 24), parentId: cleanText(row.parentSessionId, 80),
            pinned: row.pinned === true, archived: row.archived === true, updatedAt: stamp(row.updatedAt),
            messageCount: counter(row.messageCount), turnCount: counter(row.turnCount),
            source: 'cockpit chat session summaries' });
          const providerId = provider ? 'provider:' + provider : null;
          graph.node(providerId, { kind: 'provider', label: provider });
          graph.edge(sessionId, providerId, { kind: 'provider', declared: false, source: 'cockpit chat session summaries', evidence: 'session summary' });
          const modelId = model ? 'model:' + (provider || 'chat') + ':' + model : null;
          graph.node(modelId, { kind: 'model', provider, label: model });
          graph.edge(sessionId, modelId, { kind: 'model', declared: false, source: 'cockpit chat session summaries', evidence: 'session summary' });
        }
      }
    }
    const available = sources.catalog.available || sources.chatStore.available;
    return {
      at: now(), available, reason: available ? null : (catalog ? sources.catalog.reason : DEFAULT_CONTEXT_REASON),
      bounds: { maxSessions: bounds.maxSessions, cacheMs: bounds.cacheMs }, sources,
      truncated: truncated || graph.isTruncated(), nodes: graph.nodes, edges: graph.edges, errors,
    };
  }

  function unavailable(reason) {
    return {
      at: now(), available: false, reason, root, bounds: published, truncated: false,
      worktrees: 0, manifests: [], nodes: [], edges: [], errors: [{ worktree: null, reason }],
    };
  }

  async function plan(list) {
    const pending = [];
    const refused = new Map();
    // Every spelling of a root that resolved to the same canonical directory.
    // A listing may report both the plain path and a normalised one (a
    // trailing separator, `.` or the other short/long case), so the cache hit
    // is propagated to each spelling the map will look up.
    const aliases = new Map();
    for (const entry of list) {
      const raw = entry && typeof entry === 'object' ? entry.path : null;
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const resolved = await resolveTrusted(raw);
      if (!resolved.ok) { refused.set(raw, resolved.reason); continue; }
      const seen = aliases.get(resolved.dir) || [];
      if (!seen.includes(raw)) seen.push(raw);
      aliases.set(resolved.dir, seen);
      if (pending.some(entry => entry.dir === resolved.dir)) continue;
      const record = cache.get(resolved.dir);
      if (!record || now() - record.at >= bounds.cacheMs) pending.push({ raw, dir: resolved.dir });
    }
    return { pending, refused, aliases };
  }

  async function pass(worktrees, onUpdate) {
    const list = (Array.isArray(worktrees) ? worktrees : []).slice(0, bounds.maxWorktrees);
    if (!root) {
      dependencies = unavailable('no trusted ecosystem root is configured');
      contextGraph = buildContext();
      return finish(onUpdate);
    }
    if (!(await ensureRoot())) {
      dependencies = unavailable('the configured root is not an available directory');
      contextGraph = buildContext();
      return finish(onUpdate);
    }
    const { pending, refused, aliases } = await plan(list);
    refusals.clear();
    for (const [raw, reason] of refused) refusals.set(raw, reason);
    let cursor = 0;
    const lane = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= pending.length) return;
        const target = pending[index];
        const record = await check(target.dir);
        checks += 1;
        cache.set(target.dir, record);
        // A cached record answers every spelling of the same root the listing
        // supplied, so a `dir\.` form is a hit on the pass that read `dir` and
        // never a second read or a "not read yet" error.
        for (const spelling of aliases.get(target.dir) || [target.raw]) {
          cache.set(spelling, record);
          const alias = lexicalKey(spelling);
          if (alias) cache.set(alias, record);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(bounds.concurrency, pending.length) }, lane));
    passes += 1;
    dependencies = assemble(list);
    contextGraph = buildContext();
    return finish(onUpdate);
  }

  function finish(onUpdate) {
    const publishedSnapshot = { dependencies: view(dependencies), contextGraph: view(contextGraph) };
    if (typeof onUpdate === 'function') {
      try { onUpdate(publishedSnapshot); } catch { /* a caller hook never breaks the pass */ }
    }
    return publishedSnapshot;
  }

  // One pass at a time and nothing queued: a caller asking again while a pass
  // is in flight receives that pass's promise, and a failure still resolves
  // with the last published maps, so a background caller never sees a
  // rejection.
  function refresh(worktrees, onUpdate) {
    if (inflight) return inflight;
    inflight = pass(worktrees, onUpdate).then(
      value => { inflight = null; return value; },
      () => { inflight = null; return { dependencies: view(dependencies), contextGraph: view(contextGraph) }; },
    );
    return inflight;
  }

  return {
    refresh,
    snapshot: () => ({ dependencies: view(dependencies), contextGraph: view(contextGraph) }),
    dependencies: () => view(dependencies),
    contextGraph: () => view(contextGraph),
    bounds: () => ({ ...published }),
    stats: () => ({ cacheSize: cache.size, passes, checks, inFlight: !!inflight }),
  };
}

module.exports = {
  createTopologyScanner,
  parsePackageJson,
  parsePyproject,
  parseRequirements,
  requirementName,
  requirementSpec,
  DEFAULTS,
  LIMITS,
  TopologyTimeout,
};
