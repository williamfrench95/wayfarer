'use strict';

// Finding an installed provider CLI.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function executableOnPath(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const candidate of [name, name + '.exe', name + '.cmd']) {
      const target = path.join(dir, candidate);
      try { if (fs.statSync(target).isFile()) return target; } catch { /* keep looking */ }
    }
  }
  return null;
}

function defaultFindCli(kind) {
  if (kind === 'codex') return executableOnPath('codex') || codexAppBinary('codex.exe');
  if (kind === 'agy') return [path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')].find(exists) || null;
  if (kind !== 'claude') return null;
  return executableOnPath('claude') || [path.join(os.homedir(), '.local', 'bin', 'claude.exe')].find(exists) || null;
}

function exists(candidate) {
  try { return fs.statSync(candidate).isFile(); } catch { return false; }
}

/**
 * Newest %LOCALAPPDATA%/OpenAI/Codex/bin/<version>/codex.exe. A scheduled daemon may not
 * inherit the desktop app's PATH, so this read-only, bounded scan backs up PATH lookup.
 */
function codexAppBinary(name) {
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'OpenAI', 'Codex', 'bin');
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return null; }
  let best = null;
  for (const entry of entries.slice(0, 50)) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(base, entry.name, name);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && (!best || stat.mtimeMs > best.mtimeMs)) best = { candidate, mtimeMs: stat.mtimeMs };
    } catch { /* keep scanning the remaining versions */ }
  }
  return best ? best.candidate : null;
}

module.exports = { defaultFindCli };
