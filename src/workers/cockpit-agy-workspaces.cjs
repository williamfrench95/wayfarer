'use strict';
// Explicit, operator-owned workspace registration. Never called from a model request.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
function canonical(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\r\n()*]/.test(root)) throw Error('Expected a literal absolute workspace path');
  const real = fs.realpathSync(root);
  if (!fs.statSync(real).isDirectory() || path.parse(real).root === real) throw Error('Expected a workspace directory, not a volume');
  return real;
}
function registryPath(home = os.homedir()) { return path.join(home, '.codex', 'wayfarer', 'agy-workspaces.json'); }
function readRegistry(home = os.homedir()) {
  const file = registryPath(home);
  if (!fs.existsSync(file)) return { version: 1, workspaces: [] };
  if (fs.statSync(file).size > 65536) throw Error('AGY workspace registry too large');
  const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (data.version !== 1 || !Array.isArray(data.workspaces) || data.workspaces.length > 32) throw Error('Invalid AGY workspace registry');
  for (const item of data.workspaces) {
    if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path) || !['read', 'write'].includes(item.access)) throw Error('Invalid AGY workspace entry');
  }
  return data;
}
function mergeConfig(config, home = os.homedir()) {
  const entries = readRegistry(home).workspaces;
  const result = { ...config, workRoots: [...config.workRoots], readRoots: [...(config.readRoots || [])] };
  for (const entry of entries) {
    // Removed/retired workspaces cannot disable unrelated live registrations.
    if (!fs.existsSync(entry.path)) continue;
    const root = canonical(entry.path);
    result[entry.access === 'write' ? 'workRoots' : 'readRoots'].push(root);
  }
  return result;
}
function atomic(file, object) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(object, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, file);
}
function configure({ workspace, access, commands = [], home = os.homedir(), apply = false }) {
  if (!['read', 'write'].includes(access)) throw Error('Choose explicit read or write access');
  const root = canonical(workspace), nativeRoot = root.replace(/\\/g, '/');
  if (commands.some(c => typeof c !== 'string' || !c.trim() || /[\r\n]/.test(c))) throw Error('Commands must be explicit single lines');
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  settings.permissions ||= {};
  for (const key of ['allow', 'deny']) {
    if (settings.permissions[key] !== undefined && !Array.isArray(settings.permissions[key])) throw Error('Invalid native permission list');
    settings.permissions[key] ||= [];
  }
  const allow = [`read_file(${nativeRoot})`];
  if (access === 'write') allow.push(`write_file(${nativeRoot})`);
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const command of commands) allow.push(`command(regex:^${escape(command)}$)`);
  // Native deny rules remain authoritative; do not expose protected runtime or credentials.
  const deny = [];
  for (const item of ['.git', '.env', '.selective-bridge-state', '.dashboard-build/backups', '.local', '.verification', 'data/agent_config.json']) {
    for (const action of ['read_file', 'write_file']) deny.push(`${action}(${nativeRoot}/${item})`);
  }
  const additions = allow.filter(x => !settings.permissions.allow.includes(x));
  for (const entry of additions) settings.permissions.allow.push(entry);
  for (const entry of deny) if (!settings.permissions.deny.includes(entry)) settings.permissions.deny.push(entry);
  const registry = readRegistry(home);
  const existing = registry.workspaces.find(x => path.relative(x.path, root) === '');
  if (existing && existing.access === 'write' && access === 'read') throw Error('Refusing implicit downgrade of existing write registration');
  if (existing) existing.access = access;
  else registry.workspaces.push({ path: root, access });
  const result = { workspace: root, access, addedAllowRules: additions, commands, applied: false,
    note: 'Registration is authorization, not verified capability. Run a bounded real task; existing MCP processes need one reload for registry support.' };
  if (apply) {
    const stamp = Date.now() + '-' + process.pid;
    fs.copyFileSync(file, file + '.before-workspace-' + stamp, fs.constants.COPYFILE_EXCL);
    if (fs.existsSync(registryPath(home))) fs.copyFileSync(registryPath(home), registryPath(home) + '.before-' + stamp, fs.constants.COPYFILE_EXCL);
    atomic(file, settings);
    atomic(registryPath(home), registry);
    result.applied = true;
  }
  return result;
}
if (require.main === module) {
  try {
    const args = process.argv.slice(2), options = { commands: [] };
    while (args.length) {
      const key = args.shift();
      if (key === '--apply') options.apply = true;
      else if (key === '--workspace') options.workspace = args.shift();
      else if (key === '--access') options.access = args.shift();
      else if (key === '--command') options.commands.push(args.shift());
      else throw Error('Unknown option: ' + key);
    }
    console.log(JSON.stringify(configure(options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { configure, readRegistry, mergeConfig, canonical };
