'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { createTopologyScanner } = require('../../workspace/cockpit-topology.cjs');
const { createWorkmapScanner } = require('../../workspace/cockpit-workmap.cjs');
const { cleanLabel } = require('./label.cjs');

const SCAN_INTERVAL_MS = 15000;
const GIT_LIMITS = Object.freeze({ timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true });
const WORKTREE_LIMIT = 100;
const FILES_PER_AREA = 200;
const FILE_LIMIT = 100;
const HANDOFF_AREAS = Object.freeze(['.handoff', '.handoff-runtime', '.handoff-runtime/research', '.audit-worktrees']);
const HANDOFF_FILE = /\.(md|jsonl|json|txt|log)$/i;

const run = promisify(execFile);

function parseWorktree(block) {
  const lines = block.split(/\r?\n/);
  const field = name => lines.find(line => line.startsWith(name + ' '))?.slice(name.length + 1);
  return { path: field('worktree'), head: field('HEAD'), branch: field('branch')?.replace('refs/heads/', '') || 'detached' };
}

async function listWorktrees(root) {
  const { stdout } = await run('git', ['-c', 'safe.directory=' + root.replace(/\\/g, '/'), '--no-optional-locks', '--no-pager',
    '-C', root, 'worktree', 'list', '--porcelain'],
  { ...GIT_LIMITS, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } });
  return stdout.trim().split(/\r?\n\r?\n/).slice(0, WORKTREE_LIMIT).map(parseWorktree);
}

/** List one handoff directory: names, sizes and times only, never prose, secrets or code. */
async function listHandoffArea(root, area) {
  const directory = path.join(root, area);
  if ((await fs.lstat(directory)).isSymbolicLink()) return [];
  const [realDirectory, realRoot] = await Promise.all([fs.realpath(directory), fs.realpath(root)]);
  if (!realDirectory.toLowerCase().startsWith(realRoot.toLowerCase() + path.sep)) return [];
  const files = [];
  for (const entry of (await fs.readdir(directory, { withFileTypes: true })).slice(0, FILES_PER_AREA)) {
    if (!entry.isDirectory() && !(entry.isFile() && HANDOFF_FILE.test(entry.name))) continue;
    const stat = await fs.lstat(path.join(directory, entry.name));
    if (stat.isSymbolicLink()) continue;
    files.push({ name: cleanLabel(entry.name), area, size: stat.size, modified: stat.mtimeMs, directory: stat.isDirectory() });
  }
  return files;
}

/** One bounded pass over the root. Whatever cannot be read is named in `errors`. */
async function readListing(root) {
  const listing = { at: Date.now(), worktrees: [], files: [], errors: [] };
  try { listing.worktrees = await listWorktrees(root); }
  catch { listing.errors.push('Git worktree scan unavailable'); }
  for (const area of HANDOFF_AREAS) {
    try { listing.files.push(...await listHandoffArea(root, area)); }
    catch (error) { if (error.code !== 'ENOENT') listing.errors.push(area + ' scan unavailable'); }
  }
  listing.files = listing.files.sort((a, b) => b.modified - a.modified).slice(0, FILE_LIMIT);
  return listing;
}

/**
 * Keep a read-only map of the worktrees under one trusted root. Everything slow happens on a timer
 * or in the background and publishes into a cache, so `snapshot()` is synchronous and no dashboard
 * request ever waits on git, a manifest or the resource catalog. Without a root nothing is scanned.
 */
function createWorktreeScan({ root, catalog }) {
  const workmap = createWorkmapScanner(root ? { safeDirectory: root } : {});
  const topologyScanner = createTopologyScanner({ root, catalog });
  let topology = { at: null, worktrees: [], files: [], errors: [],
    dependencies: topologyScanner.dependencies(), contextGraph: topologyScanner.contextGraph() };
  let scanning = false;

  async function scan() {
    if (scanning || !root) return;
    scanning = true;
    try {
      const listing = await readListing(root);
      topology = { ...listing, worktrees: workmap.decorate(listing.worktrees),
        dependencies: topologyScanner.dependencies(), contextGraph: topologyScanner.contextGraph() };
      // Neither pass is awaited. Each fills its cache and then updates whichever listing is current
      // by the time it finishes, so a slow pass cannot put an older worktree list back.
      topologyScanner.refresh(topology.worktrees, ({ dependencies, contextGraph }) => {
        topology = { ...topology, dependencies, contextGraph };
      }).catch(() => {});
      workmap.refresh(topology.worktrees, () => {
        topology = { ...topology, worktrees: workmap.decorate(topology.worktrees) };
      }).catch(() => {});
    } finally { scanning = false; }
  }

  const timer = setInterval(() => { scan().catch(() => {}); }, SCAN_INTERVAL_MS);
  timer.unref();
  scan().catch(() => {});
  return {
    /** The latest listing, decorated again so it carries every git check completed since. */
    snapshot: () => ({
      topology: { ...topology, worktrees: workmap.decorate(topology.worktrees) },
      workmap: workmap.snapshot(),
    }),
    stop: () => clearInterval(timer),
  };
}

module.exports = { createWorktreeScan };
