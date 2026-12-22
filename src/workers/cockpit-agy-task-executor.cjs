'use strict';
// Experimental task executor. The caller supplies the authorized task scope.
// No fallback to unrestricted execution is allowed.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
function scopeProfile({mode,workspace,runtimeHome,userHome=os.homedir()}) {
 if(!['plan','build'].includes(mode))throw Error('Explicit task mode required');
 for(const value of [workspace,runtimeHome])if(typeof value!=='string'||!path.isAbsolute(value))throw Error('Absolute scope paths required');
 const root=fs.realpathSync(workspace),runtime=fs.realpathSync(runtimeHome);
 if(root===path.parse(root).root||root.toLowerCase()===userHome.toLowerCase())throw Error('A task workspace is required, not an entire volume/home');
 const inside=(a,b)=>{const r=path.relative(a,b);return !r||!r.startsWith('..')&&!path.isAbsolute(r);};
 if(runtime===path.parse(runtime).root||runtime.toLowerCase()===userHome.toLowerCase()||inside(root,runtime)||inside(runtime,root))throw Error('Runtime must be separate from task workspace, home and volume');
 const norm=x=>x.replace(/\\/g,'/');
 const entries={':root':'read',[norm(runtime)]:'write',[norm(root)]:mode==='build'?'write':'read'};
 for(const name of ['.ssh','.aws','.azure','.gemini','.codex/auth.json'])entries[norm(path.join(userHome,name))]='none';
 for(const name of ['.git','.env','.selective-bridge-state','.dashboard-build/backups','.local','.verification','data/agent_config.json'])entries[norm(path.join(root,name))]='none';
 // The isolated CLI runtime must normalize its own settings. Workspace writes remain OS-scoped.
 return {root,runtime,entries};
}
function launchArgs({mode,workspace,runtimeHome,agyExecutable,promptFile,userHome}) {
 const scope=scopeProfile({mode,workspace,runtimeHome,userHome});
 if(!path.isAbsolute(agyExecutable)||!fs.statSync(agyExecutable).isFile())throw Error('AGY executable required');
 const table='{'+Object.entries(scope.entries).map(([k,v])=>JSON.stringify(k)+'='+JSON.stringify(v)).join(',')+'}';
 return ['sandbox','-P','wayfarer-agy-task','-C',scope.root,'-c','windows.sandbox=\"elevated\"','-c','permissions.wayfarer-agy-task.filesystem='+table,'-c','permissions.wayfarer-agy-task.network.enabled=true','--',process.execPath,__filename,'--child',scope.runtime,agyExecutable,mode,promptFile];
}
function child([runtime,exe,mode,promptFile]) {
 const prompt=fs.readFileSync(promptFile,'utf8');
 const env={...process.env,HOME:runtime,USERPROFILE:runtime,TEMP:path.join(runtime,'tmp'),TMP:path.join(runtime,'tmp')};
 for(const key of ['GEMINI_API_KEY','GOOGLE_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','DEEPSEEK_API_KEY','ENTRIM_API_KEY','NODE_OPTIONS'])delete env[key];
 const proc=cp.spawn(exe,['--mode',mode==='build'?'accept-edits':'plan','--model',require('../chat/cockpit-models.cjs').AGY_MODEL,'--output-format','json','--print-timeout','120s','--print',prompt],{env,windowsHide:true,stdio:'inherit'});
 proc.on('error',()=>{console.error('AGY process could not start');process.exitCode=1;});proc.on('exit',code=>{process.exitCode=code===0?0:1;});
}

// Production-facing scope compiler. This never imports grants from prompt text,
// a registry, environment variables or the experimental fixture defaults above.
const crypto = require('node:crypto');
const ROOT_FIELDS = ['readRoots', 'writeRoots', 'protectedRoots', 'cacheRoots', 'gitRoots'];
function canonicalScopePath(value) {
 if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n*?]/.test(value))
  throw Error('Scope roots must be literal absolute paths');
 const absolute = path.resolve(value);
 let real;
 try { fs.lstatSync(absolute); real = fs.realpathSync.native(absolute); }
 catch (error) {
  if (error.code !== 'ENOENT' || path.dirname(absolute) === absolute) throw error;
  real = path.join(canonicalScopePath(path.dirname(absolute)), path.basename(absolute));
 }
 return process.platform === 'win32' ? real.toLowerCase() : real;
}
function containsRoot(root, target) {
 const relative = path.relative(root, target);
 return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function trustedProjectScope({worktree, executionPolicy: policy, mode}) {
 if (!['plan', 'build'].includes(mode)) throw Error('Trusted project requires explicit plan or build mode');
 if (!policy || policy.profile !== 'native' || policy.trustedProject !== true)
  throw Error('Trusted parent native execution policy required');
 if (typeof policy.workspaceId !== 'string' || !policy.workspaceId.trim() || policy.workspaceId.length > 256 ||
     !(Number.isSafeInteger(policy.revision) && policy.revision >= 0 ||
       typeof policy.revision === 'string' && policy.revision.length > 0 && policy.revision.length <= 256))
  throw Error('Workspace identity and revision required');
 const root = canonicalScopePath(worktree);
 if (!fs.statSync(root).isDirectory() || root === path.parse(root).root)
  throw Error('Selected workspace must be an existing directory, not a volume');
 const result = {worktree: root, mode, profile: 'native', trustedProject: true,
  workspaceId: policy.workspaceId, revision: policy.revision};
 for (const key of ROOT_FIELDS) {
  if (!Array.isArray(policy[key]) || policy[key].length > 128) throw Error('Explicit bounded ' + key + ' required');
  result[key] = Object.freeze([...new Set(policy[key].map(canonicalScopePath))].sort());
 }
 if (![true, false, 'enabled', 'disabled'].includes(policy.networkAccess)) throw Error('Explicit networkAccess required');
 result.networkAccess = policy.networkAccess === true || policy.networkAccess === 'enabled';
 if (![...result.readRoots, ...result.writeRoots].some(item => containsRoot(item, root)))
  throw Error('Selected workspace is outside parent roots');
 if (result.protectedRoots.some(item => containsRoot(item, root)))
  throw Error('Selected workspace is protected');
 for (const key of ['readRoots', 'writeRoots', 'cacheRoots', 'gitRoots'])
  if (result[key].some(item => result.protectedRoots.some(deny => containsRoot(deny, item))))
   throw Error('A parent grant is inside a protected root');
 // Plan's effective project grants can never be upgraded by the prompt or allowEdits.
 // Keep authorized roots separately for read access; the compiler assigns their access.
 return Object.freeze(result);
}
function projectProfile(scope, runtimeHome) {
 const runtime = canonicalScopePath(runtimeHome), root = scope.worktree;
 if (!fs.statSync(runtime).isDirectory() || containsRoot(root, runtime) || containsRoot(runtime, root))
  throw Error('Isolated runtime must be separate from selected workspace');
 // Runtime normalization is the sole Plan write exception, and must be an exact
 // parent-owned cache, never an automatically added user-home or launcher grant.
 if (!scope.cacheRoots.includes(runtime)) throw Error('Parent must name the exact isolated runtime in cacheRoots');
 if ([...scope.readRoots, ...scope.writeRoots, ...scope.gitRoots].some(item => containsRoot(runtime, item)))
  throw Error('The isolated runtime cannot contain project or Git roots');
 if (scope.protectedRoots.some(item => containsRoot(item, runtime) || containsRoot(runtime, item)))
  throw Error('Isolated runtime overlaps protected scope');
 const norm = value => value.replace(/\\/g, '/');
 const entries = {':root': 'none'};
 const grant = (item, access) => {
  const name = norm(item);
  if (entries[name] !== 'write') entries[name] = access;
 };
 for (const item of [...scope.readRoots, ...scope.writeRoots, ...scope.gitRoots, ...scope.cacheRoots]) grant(item, 'read');
 if (scope.mode === 'build')
  for (const item of [...scope.writeRoots, ...scope.gitRoots, ...scope.cacheRoots]) grant(item, 'write');
 grant(runtime, 'write');
 for (const item of scope.protectedRoots) entries[norm(item)] = 'none';
 return Object.freeze({root, runtime, entries: Object.freeze(entries), networkAccess: scope.networkAccess});
}
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function nativePermissions(runtime) {
 const file = path.join(runtime, '.gemini', 'antigravity-cli', 'settings.json');
 const stat = fs.statSync(file);
 if (!stat.isFile() || stat.size > 65536) throw Error('Invalid isolated native settings');
 const bytes = fs.readFileSync(file);
 if (bytes.length > 65536) throw Error('Invalid isolated native settings');
 const policy = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')).permissions;
 if (!policy || !Array.isArray(policy.allow) || !Array.isArray(policy.deny) ||
     (policy.ask !== undefined && !Array.isArray(policy.ask)) ||
     [...policy.allow, ...policy.deny, ...(policy.ask || [])].some(rule => typeof rule !== 'string'))
  throw Error('Native permission lists unavailable');
 return {policy, settingsDigest: digest(bytes)};
}
function nativePathCovered(policy, roots, action = 'read_file') {
 // Narrowly recognize literal native path rules. Unknown patterns are never
 // inferred as grants. Any possibly relevant nonliteral deny fails closed.
 const ruleRoot = (rule, action) => {
  const prefix = action + '(';
  if (!rule.startsWith(prefix) || !rule.endsWith(')')) return null;
  const value = rule.slice(prefix.length, -1);
  try { return canonicalScopePath(value); } catch { return null; }
 };
 return roots.every(root => policy.allow.some(rule => {
  // A pre-existing isolated-runtime wildcard may supply native read permission;
  // actual access is still bounded by the verified per-run OS profile. We never
  // install this rule and never recognize command(*) as a Build capability.
  if (action === 'read_file' && rule === 'read_file(*)') return true;
  const allowed = ruleRoot(rule, action) || (action === 'read_file' && ruleRoot(rule, 'write_file'));
  return allowed && containsRoot(allowed, root);
 }) && ![...policy.deny, ...(policy.ask || [])].some(rule => {
  if (!rule.startsWith(action + '(') && !(action === 'write_file' && rule.startsWith('read_file('))) return false;
  const denied = ruleRoot(rule, action) || ruleRoot(rule, 'read_file');
  return !denied || containsRoot(denied, root) || containsRoot(root, denied);
 }));
}
// Recognize only anchored, escaped literal command rules. Do not evaluate arbitrary
// regular expressions or infer that a prefix/wildcard authorizes general shell use.
function exactNativeCommands(policy) {
 const result = [];
 for (const rule of policy.allow) {
  if (!rule.startsWith('command(')) continue;
  const match = /^command\(regex:\^(.*)\$\)$/.exec(rule);
  if (!match) return null;
  const literal = match[1].replace(/\\([.*+?^${}()|\[\]\\])/g, '$1');
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!literal || literal.length > 2048 || /[\r\n\0]/.test(literal) || escaped !== match[1]) return null;
  result.push(literal);
 }
 // Ask outranks Allow too. Unknown denies/asks cannot be treated as runnable.
 if ([...policy.deny, ...(policy.ask || [])].some(rule => rule.startsWith('command('))) return [];
 return [...new Set(result)].sort();
}
function checkedNativeArgs(args, mode) {
 if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw Error('Invalid CLI arguments');
 const flags = new Map([['--mode', mode === 'build' ? ['accept-edits'] : ['plan']],
  ['--input-format', ['stream-json']], ['--output-format', ['stream-json']],
  ['--model', null], ['--effort', ['low', 'medium', 'high', 'xhigh']], ['--print-timeout', null]]);
 const seen = new Set();
 for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (seen.has(key)) throw Error('Duplicate CLI argument');
  seen.add(key);
  if (key === '--disable-slash-commands' || key === '--sandbox') continue;
  if (!flags.has(key) || ++i >= args.length) throw Error('Unsupported CLI argument');
  const value = args[i], values = flags.get(key);
  if (values && !values.includes(value) || key === '--model' && !/^[\w.:-]{1,160}$/.test(value) ||
      key === '--print-timeout' && (!/^[1-9]\d?s$|^1[01]\ds$|^120s$/.test(value))) throw Error('Invalid CLI argument value');
 }
 if (!seen.has('--mode')) throw Error('Explicit CLI mode required');
 return [...args];
}
function sandboxArgs(profile) {
 const table = '{' + Object.entries(profile.entries).map(([key, value]) =>
  JSON.stringify(key) + '=' + JSON.stringify(value)).join(',') + '}';
 return ['sandbox', '-P', 'wayfarer-agy-task', '-C', profile.root,
  '-c', 'windows.sandbox="elevated"',
  '-c', 'permissions.wayfarer-agy-task.filesystem=' + table,
  '-c', 'permissions.wayfarer-agy-task.network.enabled=' + profile.networkAccess];
}
/**
 * Backend-only factory, never constructed from HTTP/model arguments.
 * verifyBoundary is a LOCAL verifier of the exact compiled profile/executables/
 * settings digest; it must return {scopeDigest, filesystemEnforced:true,
 * protectedReadsEnforced:true, networkEnforced:true}. It must not call providers.
 * Omission fails closed. CLI --help/authentication/fixture success is not proof.
 * Build supports matching native path grants and pre-existing exact command
 * grants. It never installs permissions or advertises arbitrary command approval.
 */
function createAgyTaskExecutor({runtimeHome, sandboxExecutable, agyExecutable,
 verifyBoundary, platform = process.platform} = {}) {
 const unavailable = (code, reason, extra = {}) => ({available:false, writeCapable:false,
  code, reason, route:'isolated-agy', ...extra});
 function scopeFingerprint(scope, profile, settingsDigest) {
  for (const exe of [sandboxExecutable, agyExecutable])
   if (typeof exe !== 'string' || !path.isAbsolute(exe) || /\.(?:cmd|bat|ps1)$/i.test(exe))
    throw Error('Absolute native executables required');
  return digest(JSON.stringify({scope, profile, settingsDigest,
   sandboxDigest:digest(fs.readFileSync(sandboxExecutable)),
   agyDigest:digest(fs.readFileSync(agyExecutable)),
   nodeDigest:digest(fs.readFileSync(process.execPath)),
   executorDigest:digest(fs.readFileSync(__filename))}));
 }
 async function preflight(input) {
  let scope, profile, permissions, fingerprint;
  try {
   scope = trustedProjectScope(input);
   profile = projectProfile(scope, runtimeHome);
   permissions = nativePermissions(profile.runtime);
   fingerprint = scopeFingerprint(scope, profile, permissions.settingsDigest);
  } catch { return unavailable('AGY_SCOPE_UNAVAILABLE', 'Cannot compile or inspect the exact parent scope and isolated runtime.'); }
  const nativeRead = nativePathCovered(permissions.policy, [...new Set([scope.worktree, ...scope.readRoots, ...scope.writeRoots, ...scope.gitRoots])]);
  const nativeWrite = scope.writeRoots.length > 0 && nativePathCovered(permissions.policy,
   [...scope.writeRoots, ...scope.gitRoots], 'write_file');
  const commands = exactNativeCommands(permissions.policy);
  const evidence = {scopeDigest: fingerprint, permissionsRechecked:true, nativeReadCovered:nativeRead,
   nativeWriteCovered:nativeWrite, commandApproval:'native-exact', generalBuild:false,
   allowedCommands:Object.freeze(commands || []), dependencyInstallation:false};
  if (scope.mode === 'build' && (!nativeWrite || commands === null)) return unavailable('AGY_NATIVE_BUILD_SCOPE_UNAVAILABLE',
   'Build requires matching native write grants and bounded exact command rules; unrestricted or prefix shell grants are unsupported.', evidence);
  if (!scope.networkAccess) return unavailable('AGY_NETWORK_UNAVAILABLE',
   'The native AGY provider requires network access; this parent scope disables it.', evidence);
  if (!nativeRead) return unavailable('AGY_NATIVE_SCOPE_UNAVAILABLE',
   'Isolated native permissions do not cover the selected workspace read scope.', evidence);
  if (platform !== 'win32' || typeof verifyBoundary !== 'function')
   return unavailable('AGY_BOUNDARY_UNVERIFIED', 'Exact filesystem, protected-read and network enforcement has not been verified.', evidence);
  let proof;
  try { proof = await verifyBoundary(Object.freeze({scope, profile, scopeDigest:fingerprint})); }
  catch { return unavailable('AGY_BOUNDARY_UNVERIFIED', 'The local boundary verifier failed.', evidence); }
  if (!proof || proof.scopeDigest !== fingerprint || proof.filesystemEnforced !== true ||
      proof.protectedReadsEnforced !== true || proof.networkEnforced !== true)
   return unavailable('AGY_BOUNDARY_UNVERIFIED', 'The local verifier did not establish this exact execution boundary.',
    {...evidence, boundaryVerification:{scopeMatched:proof?.scopeDigest === fingerprint,
     filesystemEnforced:proof?.filesystemEnforced === true,
     protectedReadsEnforced:proof?.protectedReadsEnforced === true,
     networkEnforced:proof?.networkEnforced === true}});
  // Re-read after asynchronous verification; settings or roots may have changed.
  try {
   const current = trustedProjectScope(input);
   if (JSON.stringify(current) !== JSON.stringify(scope) ||
       scopeFingerprint(current, projectProfile(current, runtimeHome),
        nativePermissions(profile.runtime).settingsDigest) !== fingerprint ||
       canonicalScopePath(runtimeHome) !== profile.runtime)
    return unavailable('AGY_SCOPE_CHANGED', 'Scope or native permissions changed during preflight.', evidence);
  } catch { return unavailable('AGY_SCOPE_CHANGED', 'Scope or native permissions changed during preflight.', evidence); }
  return {available:true, writeCapable:scope.mode === 'build', route:'isolated-agy', ...evidence, scope, profile};
 }
 async function prepare(input, nativeArgs) {
  let args;
  try { args = checkedNativeArgs(nativeArgs, input.mode); }
  catch { return unavailable('AGY_ARGUMENTS_UNAVAILABLE', 'Native arguments do not match the verified mode or bounded headless interface.'); }
  const checked = await preflight(input);
  if (!checked.available) return checked;
  // Inline fixed bootstrap avoids granting the task read access to host source.
  // These are argv values passed with shell:false, never shell source interpolation.
  const bootstrap = "const cp=require('node:child_process'),path=require('node:path');(" + streamChild.toString() + ')(process.argv.slice(2));';
  return {...checked, executable:sandboxExecutable,
   args:[...sandboxArgs(checked.profile), '--', process.execPath, '-e', bootstrap, '--',
    '--stream-child', checked.profile.runtime, agyExecutable, ...args]};
 }
 return Object.freeze({preflight, prepare, capabilities:Object.freeze({
  trustedProject:true, requiresPreflight:true, scopedBuild:true, generalBuild:false, planRuntimeCacheWrites:true})});
}
function streamChild([runtime, exe, ...args]) {
 // Preserve the worker's single NDJSON stdin envelope and chosen model/effort.
 // No prompt files, settings writes, shell interpolation or permission overrides.
 const env = {...process.env, HOME:runtime, USERPROFILE:runtime,
  TEMP:path.join(runtime,'tmp'), TMP:path.join(runtime,'tmp')};
 for (const key of ['GEMINI_API_KEY','GOOGLE_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','DEEPSEEK_API_KEY','ENTRIM_API_KEY','NODE_OPTIONS'])
  delete env[key];
 const proc = cp.spawn(exe, args, {env, windowsHide:true, shell:false, stdio:['pipe','inherit','inherit']});
 proc.stdin.on('error', () => {});
 process.stdin.pipe(proc.stdin);
 proc.on('error', () => { process.exitCode=1; });
 proc.on('exit', code => { process.exitCode=code === 0 ? 0 : 1; });
}

if(require.main===module){
 try{if(process.argv[2]==='--stream-child')streamChild(process.argv.slice(3));else if(process.argv[2]==='--child')child(process.argv.slice(3));else {
  const args=process.argv.slice(2),options={};while(args.length){const key=args.shift();if(!['--mode','--workspace','--runtime-home','--agy-executable','--prompt-file'].includes(key))throw Error('Unknown option');options[{'--mode':'mode','--workspace':'workspace','--runtime-home':'runtimeHome','--agy-executable':'agyExecutable','--prompt-file':'promptFile'}[key]]=args.shift();}
  if(process.platform!=='win32')throw Error('Windows task executor only; no unrestricted fallback');
  const codex=cp.execFileSync('where.exe',['codex'],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/)[0];
  const proc=cp.spawn(codex,launchArgs(options),{windowsHide:true,stdio:'inherit'});proc.on('error',()=>{process.exitCode=1;});proc.on('exit',code=>{process.exitCode=code===0?0:1;});
 }}catch(e){console.error(e.message);process.exitCode=1;}
}
module.exports={scopeProfile,launchArgs,trustedProjectScope,projectProfile,createAgyTaskExecutor};
