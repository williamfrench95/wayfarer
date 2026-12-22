#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');

function portNumber(value = 4000) {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !/^\d+$/.test(value))) {
    throw new TypeError('port must be an integer from 0 to 65535');
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('port must be an integer from 0 to 65535');
  }
  return port;
}

const DEFAULT_BODY_LIMIT = 256 * 1024 * 1024;
function bodyLimitBytes(value = DEFAULT_BODY_LIMIT) {
  if (value === undefined || value === null) return DEFAULT_BODY_LIMIT;
  const bytes = Number(value);
  if (!Number.isInteger(bytes) || bytes < 1024 * 1024 || bytes > 2 * 1024 * 1024 * 1024) {
    throw new RangeError('bodyLimitBytes must be an integer between 1 MiB and 2 GiB');
  }
  return bytes;
}

// Read through a verified descriptor, never a symlink/hardlink or a replaced
// pathname. Bound the read as well as the stat so concurrent growth is limited.
function readStateFile(filename, maxBytes) {
  const label = path.basename(filename);
  // Windows file identities can exceed Number's exact integer range.
  const statOptions = { bigint: true };
  const before = fs.lstatSync(filename, statOptions);
  const regular = stat => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
  if (!regular(before) || before.size > maxBytes) {
    throw new Error(`${label} must be a regular, unlinked file in stateRoot within ${maxBytes} bytes`);
  }
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const unchanged = stat => regular(stat) && stat.dev === before.dev && stat.ino === before.ino && stat.size <= maxBytes;
    if (!unchanged(fs.fstatSync(fd, statOptions)) || !unchanged(fs.lstatSync(filename, statOptions))) {
      throw new Error(`${label} changed while opening it`);
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxBytes || !unchanged(fs.fstatSync(fd, statOptions)) || !unchanged(fs.lstatSync(filename, statOptions))) {
      throw new Error(`${label} changed while reading it`);
    }
    return buffer.toString('utf8', 0, size);
  } finally { fs.closeSync(fd); }
}

function bindInstallation(context) {
  const filename = path.join(context.stateRoot, 'installation-context.json');
  const expected = {
    schema: 1, userHome: context.userHome, installRoot: context.installRoot, workspace: context.workspace, kind: context.kind,
    githubRepositories: [...context.githubRepositories].sort(),
    netlifySiteIds: [...context.netlifySiteIds].sort(),
  };
  function existingBinding() {
    let text;
    try { text = readStateFile(filename, 65536); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    let actual;
    try { actual = JSON.parse(text); }
    catch { throw new Error('Invalid installation-context.json binding'); }
    const keys = Object.keys(expected);
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) ||
        Object.keys(actual).length !== keys.length || keys.some(key =>
          !Object.hasOwn(actual, key) || JSON.stringify(actual[key]) !== JSON.stringify(expected[key]))) {
      throw new Error('Installation context binding mismatch; use a fresh --state-root for a different installation, user home, workspace, kind or scope');
    }
    return true;
  }
  if (existingBinding()) return;
  // Never adopt legacy chat state or its native conversation handles. Only an
  // empty directory can acquire a new binding; a concurrent launcher may have
  // won exclusive creation, in which case its exact binding must validate.
  if (fs.readdirSync(context.stateRoot).length !== 0) {
    if (existingBinding()) return;
    throw new Error('Unbound state requires a fresh empty --state-root; existing runtime state cannot be adopted');
  }
  const bytes = `${JSON.stringify(expected, null, 2)}\n`;
  if (Buffer.byteLength(bytes, 'utf8') > 65536) throw new Error('installation-context.json binding exceeds 65536 bytes');
  let fd;
  try { fd = fs.openSync(filename, 'wx', 0o600); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (fd !== undefined) {
    try {
      fs.writeFileSync(fd, bytes, 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  // A partial or replaced binding fails closed and is never silently repaired.
  if (!existingBinding()) throw new Error('installation-context.json binding disappeared during creation');
}

function administrationToken(stateRoot) {
  const filename = path.join(stateRoot, 'admin-token.txt');
  let fd;
  try {
    // Exclusive creation never overwrites an existing installation token.
    fd = fs.openSync(filename, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (fd !== undefined) {
    const token = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(fd, `${token}\n`, 'utf8'); }
    finally { fs.closeSync(fd); }
    return token;
  }
  const token = readStateFile(filename, 4096).trim();
  if (!token || /\s/.test(token)) throw new Error('admin-token.txt must contain one nonempty token');
  return token;
}

function prepareOptions(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('config must be an object');
  if (typeof config.stateRoot !== 'string' || !config.stateRoot.trim()) {
    throw new Error('An explicit --state-root is required; SELECTIVE_BRIDGE_HOME and MISSION_CONTROL_REPO are not inferred');
  }
  const port = portNumber(config.port);
  if (config.accountChecks !== undefined && typeof config.accountChecks !== 'boolean') {
    throw new TypeError('accountChecks must be a boolean');
  }
  for (const key of ['githubRepositories', 'netlifySiteIds']) {
    if (config[key] !== undefined && !Array.isArray(config[key])) throw new TypeError(key + ' must be an array');
  }
  const { resolveInstallation } = require('./src/bridge/wayfarer-boundary.cjs');
  const context = resolveInstallation({
    installRoot: config.installRoot === undefined ? __dirname : config.installRoot,
    stateRoot: config.stateRoot,
    userHome: config.userHome === undefined ? os.homedir() : config.userHome,
    ...(config.projectRoot === undefined ? {} : { projectRoot: config.projectRoot }),
    githubRepositories: config.githubRepositories === undefined ? [] : [...config.githubRepositories],
    netlifySiteIds: config.netlifySiteIds === undefined ? [] : [...config.netlifySiteIds],
  });
  // The boundary must finish validation before any runtime-state write.
  bindInstallation(context);
  return {
    adminToken: administrationToken(context.stateRoot),
    host: '127.0.0.1',
    port,
    cwd: context.installRoot,
    resourceStateRoot: context.stateRoot,
    resourceHome: context.userHome,
    accountChecks: config.accountChecks !== false,
    restartSupported: false,
    chatWorktree: context.workspace,
    chatReadRoots: [context.workspace],
    chatProtectedRoots: context.protectedRoots,
    chatInstallationContext: context,
    // Context travels with the work: the compiled memory envelope is prepended to provider
    // prompts (bounded by the chat's token budget), and the work map is rooted at the workspace.
    chatMemoryContext: config.memoryContext !== false,
    workmapRoot: config.workmapRoot === undefined ? context.workspace : config.workmapRoot,
    // Codex resends the whole thread on every turn; a long thread with screenshots (the browser
    // preview plugin embeds base64 images) passes the proxy's historical 32 MiB decompressed cap
    // and Codex retries the resulting 413 forever ("Reconnecting 5/5"). The cap only bounds one
    // buffered request, so a generous default is the safe side.
    bodyLimit: bodyLimitBytes(config.bodyLimitBytes),
    installationContext: context,
  };
}

async function start(config, { createBridge } = {}) {
  const options = prepareOptions(config);
  // Lazy loading keeps option preparation and injected tests provider-free.
  const factory = createBridge === undefined ? require('./src/bridge/selective-bridge.js').createBridge : createBridge;
  if (typeof factory !== 'function') throw new TypeError('createBridge must be a function');
  const bridge = factory(options);
  const server = bridge && bridge.server;
  if (!server || typeof server.listen !== 'function' || typeof server.once !== 'function') {
    throw new TypeError('createBridge must return a bridge with a server');
  }
  try {
    await new Promise((resolve, reject) => {
      const onError = error => { server.removeListener('listening', onListening); reject(error); };
      const onListening = () => { server.removeListener('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      try { server.listen(options.port, options.host); }
      catch (error) {
        server.removeListener('error', onError);
        server.removeListener('listening', onListening);
        reject(error);
      }
    });
  } catch (error) {
    // Dispose only the bridge we just created; never retry or touch the incumbent.
    try { if (typeof bridge.stop === 'function') await bridge.stop(); }
    catch { /* Preserve the original startup failure, including EADDRINUSE. */ }
    throw error;
  }
  return { ...bridge, options, context: options.installationContext };
}

const HELP = `Usage: node wayfarer.cjs --state-root <existing-directory> [options]

  --project-root <directory>    Select one project for this process
  --github-repository <owner/repo>  Explicit repository (repeatable)
  --netlify-site <site-id>      Explicit site (repeatable)
  --port <0..65535>            Loopback port (default: 4000)
  --user-home <directory>      Native user home (default: os.homedir())
  --help                      Show this help

Without --project-root, the workspace is the Wayfarer installation itself.
State must already exist and pass the installation boundary checks.
Fresh state must be empty; its installation, user home, workspace, kind and scopes are bound
persistently. Changing that selection requires a fresh --state-root.
Legacy bridge environment variables do not select state or project roots.
`;

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
    'state-root': { type: 'string' },
    'project-root': { type: 'string' },
    'github-repository': { type: 'string', multiple: true },
    'netlify-site': { type: 'string', multiple: true },
    port: { type: 'string' },
    'user-home': { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) { process.stdout.write(HELP); return; }
  const bridge = await start({
    stateRoot: values['state-root'], projectRoot: values['project-root'],
    githubRepositories: values['github-repository'], netlifySiteIds: values['netlify-site'],
    port: values.port, userHome: values['user-home'],
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    bridge.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  bridge.server.once('close', () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  });
  bridge.server.on('error', error => {
    process.stderr.write(`Wayfarer server failed (${error.code || 'ERROR'}): ${error.message}\n`);
    process.exitCode = 1;
    stop();
  });
  process.on('uncaughtException', error => {
    const survivable = ['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code);
    process.stderr.write(`Wayfarer uncaught ${survivable ? '(survived)' : '(fatal)'}: ${error.code || 'ERROR'} ${error.message}\n`);
    if (!survivable) { process.exitCode = 1; stop(); }
  });
  const address = bridge.server.address();
  process.stdout.write(`Wayfarer listening at http://127.0.0.1:${address.port}\n`);
  return bridge;
}

module.exports = { prepareOptions, start, main };
if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`Wayfarer startup failed (${error.code || 'ERROR'}): ${error.message}\n`);
    process.exitCode = 1;
  });
}

