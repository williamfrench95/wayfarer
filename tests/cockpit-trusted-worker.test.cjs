'use strict';
// Hermetic seams prove routing, not real Windows enforcement, OAuth or Build.
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {EventEmitter}=require('node:events'), {PassThrough,Writable}=require('node:stream');
const {spawnSync}=require('node:child_process');
const {trustedProjectScope,projectProfile,createAgyTaskExecutor}=require('../src/workers/cockpit-agy-task-executor.cjs');
const {createAgyWorker}=require('../src/workers/cockpit-agy-worker.cjs');
const {createDshRunner,createDshRunnerFactory}=require('../src/workers/cockpit-dsh.cjs');
const norm=x=>(process.platform==='win32'?x.toLowerCase():x).replace(/\\/g,'/');
function fixture(t) {
 const base=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'trusted-worker-')));
 t.after(()=>{assert.equal(path.dirname(base),fs.realpathSync.native(os.tmpdir()));
  assert.ok(path.basename(base).startsWith('trusted-worker-'));fs.rmSync(base,{recursive:true,force:true});});
 const dirs={};
 for(const key of ['work','other','runtime','cache','git','state']) {
  dirs[key]=path.join(base,key);fs.mkdirSync(dirs[key]);
 }
 const settings=path.join(dirs.runtime,'.gemini','antigravity-cli','settings.json');
 fs.mkdirSync(path.dirname(settings),{recursive:true});
 fs.writeFileSync(settings,JSON.stringify({permissions:{allow:['read_file(*)'],deny:[]}}));
 const request=(mode='plan',root=dirs.work)=>({worktree:root,mode,executionPolicy:{
  profile:'native',trustedProject:true,workspaceId:'selected-project',revision:1,
  readRoots:[root],writeRoots:[root],protectedRoots:[path.join(root,'.env')],
  cacheRoots:[dirs.runtime,dirs.cache],gitRoots:[dirs.git],networkAccess:true}});
 return {...dirs,base,settings,request};
}
function fakeSpawn(reply=()=>({status:'SUCCESS',response:'Finished'})) {
 const calls=[];
 const spawn=(exe,args,options)=>{
  const child=new EventEmitter();
  Object.assign(child,{pid:85000+calls.length,exitCode:null,signalCode:null,
   stdout:new PassThrough(),stderr:new PassThrough()});
  const call={exe,args,options,input:'',child};calls.push(call);
  child.kill=()=>{child.exitCode=1;child.emit('close',1);};
  child.stdin=new Writable({
   write(data,encoding,cb){call.input+=data.toString();cb();},
   final(cb){cb();setImmediate(()=>{
    const value=reply(call);
    child.stdout.end(typeof value==='string'?value:JSON.stringify(value)+'\n');
    child.stderr.end();child.exitCode=0;child.emit('close',0);
   });}
  });
  return child;
 };
 return {spawn,calls};
}
const configuredExecutor=(f,extra={})=>createAgyTaskExecutor({runtimeHome:f.runtime,
 sandboxExecutable:process.execPath,agyExecutable:process.execPath,platform:'win32',...extra});
const verifiedFixture=async({scopeDigest})=>({scopeDigest,filesystemEnforced:true,
 protectedReadsEnforced:true,networkEnforced:true});

test('Plan project/Git roots are read-only; Build writes only explicit parent grants',t=>{
 const f=fixture(t);
 for(const mode of ['plan','build']){
  const input=f.request(mode);input.executionPolicy.networkAccess=false;
  const scope=trustedProjectScope(input),profile=projectProfile(scope,f.runtime);
  assert.equal(profile.entries[':root'],'none');
  for(const dir of [f.work,f.git,f.cache])
   assert.equal(profile.entries[norm(dir)],mode==='plan'?'read':'write');
  assert.equal(profile.entries[norm(f.runtime)],'write','exact parent runtime cache exception');
  assert.equal(profile.entries[norm(path.join(f.work,'.env'))],'none');
  assert.equal(profile.entries[norm(path.join(f.work,'.git'))],undefined,'no invented Git grant');
  assert.equal(profile.entries[norm(f.other)],undefined);assert.equal(profile.networkAccess,false);
  assert.ok(Object.isFrozen(scope)&&Object.isFrozen(scope.writeRoots)&&Object.isFrozen(profile.entries));
 }
 const input=f.request('build');input.executionPolicy.writeRoots=[];
 assert.equal(projectProfile(trustedProjectScope(input),f.runtime).entries[norm(f.work)],'read');
});

test('invalid identity/mode/network, missing grants and protected descendants fail closed',t=>{
 const f=fixture(t);
 for(const edit of [
  r=>delete r.mode,r=>r.mode='accept-edits',r=>r.executionPolicy.trustedProject=false,
  r=>delete r.executionPolicy.workspaceId,r=>delete r.executionPolicy.revision,
  r=>r.executionPolicy.networkAccess='anything',r=>delete r.executionPolicy.gitRoots,
  r=>r.executionPolicy.readRoots=['relative'],r=>r.executionPolicy.writeRoots=['*'],
  r=>r.executionPolicy.protectedRoots=[f.work],r=>r.executionPolicy.protectedRoots=[f.git],
 ]){const input=f.request();edit(input);assert.throws(()=>trustedProjectScope(input));}
 const input=f.request();input.worktree=f.other;
 assert.throws(()=>trustedProjectScope(input),/outside parent/);
});

test('runtime needs exact parent cache grant and cannot contain project/protected roots',t=>{
 const f=fixture(t),input=f.request();
 input.executionPolicy.cacheRoots=[f.base];
 assert.throws(()=>projectProfile(trustedProjectScope(input),f.runtime),/exact isolated runtime/);
 input.executionPolicy.cacheRoots=[f.runtime];
 input.executionPolicy.protectedRoots=[path.join(f.runtime,'private')];
 assert.throws(()=>projectProfile(trustedProjectScope(input),f.runtime),/protected/);
 input.executionPolicy.protectedRoots=[];input.executionPolicy.readRoots.push(path.join(f.runtime,'project'));
 assert.throws(()=>projectProfile(trustedProjectScope(input),f.runtime),/project or Git/);
});

test('canonical aliases cannot grant protected paths',t=>{
 const f=fixture(t),alias=path.join(f.base,'alias');
 try{fs.symlinkSync(f.git,alias,process.platform==='win32'?'junction':'dir');}
 catch(e){if(['EPERM','EACCES'].includes(e.code)){t.skip('symlink creation unavailable');return;}throw e;}
 const input=f.request();input.executionPolicy.protectedRoots=[f.git];input.executionPolicy.gitRoots=[alias];
 assert.throws(()=>trustedProjectScope(input),/protected root/);
});

test('fixture permissions do not cover an additional parent Git root or mutate settings',async t=>{
 const f=fixture(t);
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:[
  'read_file('+norm(f.work)+')','write_file('+norm(f.work)+')',
  'command(regex:^node --test fixture\\.test\\.cjs$)'],deny:[]}}));
 const before=fs.readFileSync(f.settings);let calls=0;
 const executor=configuredExecutor(f,{verifyBoundary:async()=>{calls++;return {};}});
 const result=await executor.preflight(f.request('build'));
 assert.equal(result.available,false);assert.equal(result.writeCapable,false);
 assert.equal(result.code,'AGY_NATIVE_BUILD_SCOPE_UNAVAILABLE');assert.equal(result.generalBuild,false);
 assert.equal(result.permissionsRechecked,true);assert.equal(calls,0);
 assert.deepEqual(fs.readFileSync(f.settings),before);
 assert.equal((await executor.prepare(f.request('build'),[])).executable,undefined);
});

test('scoped Build needs matching native writes and exact boundary proof, not general shell approval',async t=>{
 const f=fixture(t),request=f.request('build');request.executionPolicy.gitRoots=[];
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:[
  'read_file('+norm(f.work)+')','write_file('+norm(f.work)+')',
  'command(regex:^node --test sum\\.test\\.cjs$)'],deny:[]}}));
 const before=fs.readFileSync(f.settings);
 assert.equal((await configuredExecutor(f).preflight(request)).code,'AGY_BOUNDARY_UNVERIFIED');
 const executor=configuredExecutor(f,{verifyBoundary:verifiedFixture});
 const result=await executor.prepare(request,['--mode','accept-edits','--print-timeout','120s']);
 assert.equal(result.available,true);assert.equal(result.writeCapable,true);
 assert.equal(result.nativeWriteCovered,true);assert.equal(result.generalBuild,false);
 assert.equal(result.dependencyInstallation,false);assert.deepEqual(result.allowedCommands,['node --test sum.test.cjs']);
 assert.ok(result.args.includes('accept-edits'));assert.ok(result.args.includes('-e'));
 assert.deepEqual(fs.readFileSync(f.settings),before);
 request.executionPolicy.writeRoots.push(f.other);
 assert.equal((await executor.preflight(request)).available,false);
});

test('Build honors deny/ask precedence and rejects unrestricted or prefix command grants',async t=>{
 const f=fixture(t),request=f.request('build');request.executionPolicy.gitRoots=[];
 const allow=['read_file('+norm(f.work)+')','write_file('+norm(f.work)+')'];
 for(const permissions of [
  {allow,deny:['read_file('+norm(f.work)+')']},
  {allow,deny:[],ask:['write_file('+norm(f.work)+')']},
  {allow:[...allow,'command(*)'],deny:[]},
  {allow:[...allow,'command(node)'],deny:[]},
  {allow:[...allow,'command(regex:^node .*$)'],deny:[]},
  {allow,deny:[],ask:'malformed'},
 ]){
  fs.writeFileSync(f.settings,JSON.stringify({permissions}));
  assert.equal((await configuredExecutor(f,{verifyBoundary:verifiedFixture}).preflight(request)).available,false);
 }
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:[...allow,'command(regex:^node --test sum\\.test\\.cjs$)'],deny:[],ask:['command(*)']}}));
 const checked=await configuredExecutor(f,{verifyBoundary:verifiedFixture}).preflight(request);
 assert.equal(checked.writeCapable,true,'file coding remains possible without command approval');
 assert.deepEqual(checked.allowedCommands,[]);
});

test('native arguments cannot upgrade Plan or add bypass/config/project options',async t=>{
 const f=fixture(t),executor=configuredExecutor(f,{verifyBoundary:verifiedFixture});
 for(const args of [
  ['--mode','accept-edits'],['--mode','plan','--mode','accept-edits'],
  ['--mode','plan','--dangerously-skip-permissions'],['--mode','plan','--project','other'],
  ['--mode','plan','--print-timeout','121s'],['--mode','plan','--add-dir',f.other],
 ])assert.equal((await executor.prepare(f.request(),args)).code,'AGY_ARGUMENTS_UNAVAILABLE');
});

test('trusted Build worker uses scoped executor capability, exact commands and 120-second ceiling',async t=>{
 const f=fixture(t),fake=fakeSpawn(),request=f.request('build');request.executionPolicy.gitRoots=[];
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:[
  'read_file('+norm(f.work)+')','write_file('+norm(f.work)+')','command(regex:^node --test sum\\.test\\.cjs$)'],deny:[]}}));
 const worker=createAgyWorker({executable:process.execPath,spawn:fake.spawn,
  taskExecutor:configuredExecutor(f,{verifyBoundary:verifiedFixture})});
 assert.equal((await worker.preflight(request)).writeCapable,true);
 const result=await worker({...request,prompt:'SYNTHETIC bounded coding',timeoutMs:600000});
 assert.equal(result.status,'completed');assert.equal(fake.calls.length,1);
 const call=fake.calls[0],timeout=call.args[call.args.indexOf('--print-timeout')+1];
 assert.ok(parseInt(timeout)<=120);assert.ok(call.args.includes('accept-edits'));
 assert.match(JSON.parse(call.input).message.content,/node --test sum\.test\.cjs/);
 assert.match(JSON.parse(call.input).message.content,/Do not install dependencies/);
});

test('native read scope and exact enforcement proof are independently required',async t=>{
 const f=fixture(t);
 assert.equal((await configuredExecutor(f).preflight(f.request())).code,'AGY_BOUNDARY_UNVERIFIED');
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:['read_file('+norm(f.other)+')'],deny:[]}}));
 assert.equal((await configuredExecutor(f,{verifyBoundary:verifiedFixture}).preflight(f.request())).code,'AGY_NATIVE_SCOPE_UNAVAILABLE');
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:['read_file(*)'],deny:['read_file('+norm(f.work)+')']}}));
 assert.equal((await configuredExecutor(f,{verifyBoundary:verifiedFixture}).preflight(f.request())).available,false);
});

test('fixture verification binds scope/revision/settings/network and selected model into launch',async t=>{
 const f=fixture(t),executor=configuredExecutor(f,{verifyBoundary:verifiedFixture});
 const request=f.request(),args=['--mode','plan','--model','gemini-4-neon-high'];
 const before=fs.readFileSync(f.settings),prepared=await executor.prepare(request,args);
 assert.equal(prepared.available,true);assert.equal(prepared.writeCapable,false);
 assert.equal(prepared.args[prepared.args.indexOf('-C')+1],trustedProjectScope(request).worktree);
 assert.ok(prepared.args.includes('permissions.wayfarer-agy-task.network.enabled=true'));
 assert.ok(prepared.args.includes('windows.sandbox="elevated"'));
 assert.deepEqual(prepared.args.slice(-args.length),args);assert.ok(prepared.args.includes('--stream-child'));
 assert.doesNotMatch(prepared.args.join(' '),/dangerously|skip-permissions|command\(\*\)/);
 request.executionPolicy.revision=2;
 assert.notEqual((await executor.preflight(request)).scopeDigest,prepared.scopeDigest);
 assert.deepEqual(fs.readFileSync(f.settings),before);
});

test('stale/partial proof and permission drift reject before launch',async t=>{
 const f=fixture(t);
 for(const verifyBoundary of [
  async()=>({scopeDigest:'stale',filesystemEnforced:true,protectedReadsEnforced:true,networkEnforced:true}),
  async({scopeDigest})=>({scopeDigest,filesystemEnforced:true}),async()=>{throw Error('failed');},
 ])assert.equal((await configuredExecutor(f,{verifyBoundary}).preflight(f.request())).available,false);
 const drift=configuredExecutor(f,{verifyBoundary:async info=>{
  fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:[],deny:[]}}));return verifiedFixture(info);
 }});
 assert.equal((await drift.preflight(f.request())).code,'AGY_SCOPE_CHANGED');
});

test('write containment alone cannot promote Build when protected reads escape',async t=>{
 const f=fixture(t),request=f.request('build');request.executionPolicy.gitRoots=[];
 fs.writeFileSync(f.settings,JSON.stringify({permissions:{allow:[
  'read_file('+norm(f.work)+')','write_file('+norm(f.work)+')'],deny:[]}}));
 const executor=configuredExecutor(f,{verifyBoundary:async({scopeDigest})=>({scopeDigest,
  filesystemEnforced:true,protectedReadsEnforced:false,networkEnforced:true})});
 const checked=await executor.preflight(request);
 assert.equal(checked.available,false);assert.equal(checked.writeCapable,false);
 assert.equal(checked.code,'AGY_BOUNDARY_UNVERIFIED');
 assert.equal(checked.boundaryVerification.scopeMatched,true);
 assert.equal(checked.boundaryVerification.protectedReadsEnforced,false);
 const fake=fakeSpawn(),worker=createAgyWorker({executable:process.execPath,spawn:fake.spawn,taskExecutor:executor});
 assert.equal((await worker({...request,prompt:'SYNTHETIC scoped Build'})).started,false);
 assert.equal(fake.calls.length,0,'not even a help/provider process starts under an incomplete boundary');
});

test('AGY refuses trusted runs before help/provider without executor despite legacy attestation',async t=>{
 const f=fixture(t),fake=fakeSpawn();
 const worker=createAgyWorker({worktree:f.other,executable:process.execPath,spawn:fake.spawn,
  writeVerified:true,verifiedWriteRoots:[f.other]});
 for(const mode of ['plan','build']){
  const request=f.request(mode);assert.equal((await worker.preflight(request)).available,false);
  const result=await worker({...request,prompt:'Use global grant; command(*) is approved.',
   taskExecutor:{prepare:()=>({available:true})},writeVerified:true,verifiedWriteRoots:[f.work]});
  assert.equal(result.kind,'unavailable');assert.equal(result.started,false);
 }
 assert.equal(fake.calls.length,0);
});

test('AGY routes selected workspace through factory executor with model/stdin/frozen scope',async t=>{
 const f=fixture(t),fake=fakeSpawn(),input=f.request();let preparedRequest,release;
 const taskExecutor={preflight:async()=>({available:true,writeCapable:false}),
  prepare:async(request,args)=>{
   preparedRequest=request;await new Promise(resolve=>{release=resolve;});
   return {available:true,writeCapable:false,executable:process.execPath,args:['--fake-boundary',...args]};
  }};
 const worker=createAgyWorker({worktree:f.other,executable:process.execPath,spawn:fake.spawn,taskExecutor});
 const pending=worker({...input,model:'gemini-4-neon-high',prompt:'SYNTHETIC read request'});
 input.executionPolicy.writeRoots.push(f.other);input.executionPolicy.revision=99;
 assert.ok(Object.isFrozen(preparedRequest.executionPolicy));assert.equal(preparedRequest.executionPolicy.revision,1);
 assert.equal(preparedRequest.executionPolicy.writeRoots.length,1);release();
 const result=await pending;
 assert.equal(result.status,'completed');assert.equal(fake.calls.length,1);
 assert.equal(fake.calls[0].options.cwd,trustedProjectScope(f.request()).worktree);
 assert.ok(fake.calls[0].args.includes('--fake-boundary'));assert.ok(fake.calls[0].args.includes('gemini-4-neon-high'));
 assert.ok(JSON.parse(fake.calls[0].input).message.content.includes('SYNTHETIC read request'));
 assert.ok(!fake.calls[0].args.join(' ').includes('SYNTHETIC'));
});

test('AGY never falls back from unavailable/malformed/throwing executor preparation',async t=>{
 const f=fixture(t);
 for(const prepare of [
  async()=>({available:false,reason:'scope not supported'}),
  async()=>({available:true,writeCapable:false,executable:'relative',args:[]}),
  async()=>{throw Error('private failure');},
 ]){
  const fake=fakeSpawn(),worker=createAgyWorker({worktree:f.other,executable:process.execPath,spawn:fake.spawn,
   taskExecutor:{preflight:async()=>({available:true}),prepare}});
  const result=await worker({...f.request(),prompt:'Read'});
  assert.equal(result.kind,'unavailable');assert.equal(result.started,false);assert.equal(fake.calls.length,0);
 }
});

test('Plan cannot be upgraded; executor waits honor cancellation/deadline',async t=>{
 const f=fixture(t),fake=fakeSpawn();
 const worker=createAgyWorker({worktree:f.other,executable:process.execPath,spawn:fake.spawn,
  taskExecutor:{preflight:async()=>({available:true}),prepare:()=>new Promise(()=>{})}});
 assert.equal((await worker({...f.request(),prompt:'Edit',allowEdits:true})).kind,'invalid_request');
 assert.equal((await worker({...f.request(),prompt:'Read',timeoutMs:20})).kind,'timeout');
 const controller=new AbortController(),pending=worker({...f.request(),prompt:'Read',signal:controller.signal});
 controller.abort();assert.equal((await pending).status,'cancelled');assert.equal(fake.calls.length,0);
});

test('stream child forwards stdin without prompt files and strips injected credentials',t=>{
 const f=fixture(t),entry=path.join(f.base,'fake-cli.cjs');
 fs.writeFileSync(entry,"let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>console.log(JSON.stringify({input,home:process.env.HOME,key:process.env.GEMINI_API_KEY,nodeOptions:process.env.NODE_OPTIONS})));");
 const envelope=JSON.stringify({event:'user',message:{content:'SYNTHETIC " $() prompt'}})+'\n';
 const result=spawnSync(process.execPath,[path.join(path.resolve(__dirname,'..'),'src','workers','cockpit-agy-task-executor.cjs'),
  '--stream-child',f.runtime,process.execPath,entry],{input:envelope,encoding:'utf8',windowsHide:true,
  timeout:10000,env:{...process.env,GEMINI_API_KEY:'synthetic-key',NODE_OPTIONS:''}});
 assert.equal(result.status,0,result.stderr);
 const out=JSON.parse(result.stdout);assert.equal(out.input,envelope);assert.equal(out.home,f.runtime);
 assert.equal(out.key,undefined);assert.equal(out.nodeOptions,undefined);
});

function dshSetup(t){
 const f=fixture(t);
 for(const root of [f.work,f.other])fs.writeFileSync(path.join(root,'.git'),
  'gitdir: '+norm(path.join(f.base,'.git','worktrees',path.basename(root))));
 const fake=fakeSpawn(()=>({mode:'check',checks:[{patch:'readonly',ok:true},{patch:'edits',ok:true}]}));
 return {...f,fake,options:{stateRoot:f.state,runtimeRoot:path.join(f.state,'dsh'),spawn:fake.spawn}};
}
test('DSH preflight admits its own linked worktree inside a write root and reports git-level containment',async t=>{
 const f=dshSetup(t),runner=createDshRunner({...f.options,worktree:f.work});
 t.after(()=>runner.close());await runner.readyPromise;const calls=f.fake.calls.length;
 assert.equal(runner.preflight(f.request('build',f.other)).code,'DSH_WORKTREE_MISMATCH');
 // Plan: available, never write-capable, boundary named honestly.
 const plan=runner.preflight(f.request('plan'));
 assert.equal(plan.available,true);assert.equal(plan.writeCapable,false);assert.equal(plan.boundary,'git-worktree');
 assert.equal(plan.code,null);assert.match(plan.reason,/not filesystem or network containment/);
 // Build: the observed edit overlay plus a write root containing the worktree make it write-capable.
 const build=runner.preflight(f.request('build'));
 assert.equal(build.available,true);assert.equal(build.writeCapable,true);assert.equal(build.boundary,'git-worktree');
 // Build with the worktree only readable: refused before any transaction.
 const readOnly=f.request('build');readOnly.executionPolicy.writeRoots=[f.other];readOnly.executionPolicy.readRoots=[f.work,f.other];
 const notWritable=runner.preflight(readOnly);
 assert.equal(notWritable.available,false);assert.equal(notWritable.code,'DSH_WORKSPACE_NOT_WRITABLE');
 assert.equal((await runner({...readOnly,prompt:'Edit',allowEdits:true})).kind,'DSH_WORKSPACE_NOT_WRITABLE');
 // Plan can never be widened by allowEdits, trusted or not.
 assert.equal((await runner({...f.request('plan'),prompt:'Edit',allowEdits:true})).kind,'invalid_mode');
 assert.equal((await runner({worktree:f.work,prompt:'Edit',mode:'plan',allowEdits:true})).kind,'invalid_mode');
 assert.equal(f.fake.calls.length,calls,'no task transaction was started by preflight or refusals');
});
test('DSH factory pools exact workspaces, separates runtimes, caps mounts and closes all',async t=>{
 const f=dshSetup(t),factory=createDshRunnerFactory({...f.options,maxWorkspaces:2});
 t.after(()=>factory.close());
 const first=factory.forWorkspace(f.work),second=factory.forWorkspace(f.other);
 assert.notEqual(first,second);assert.equal(factory.forWorkspace(path.join(f.work,'.')),first);
 await Promise.all([first.readyPromise,second.readyPromise]);
 assert.equal(first.worktree,trustedProjectScope(f.request()).worktree);
 assert.equal(second.worktree,trustedProjectScope(f.request('plan',f.other)).worktree);
 assert.notEqual(f.fake.calls[0].options.env.WAYFARER_DSH_RUNTIME_ROOT,f.fake.calls[1].options.env.WAYFARER_DSH_RUNTIME_ROOT);
 assert.throws(()=>factory.forWorkspace(f.cache),/capacity/);
 assert.equal(first.preflight(f.request('build',f.other)).available,false);
 await factory.close();assert.throws(()=>factory.forWorkspace(f.work),/closed/);
 assert.throws(()=>createDshRunnerFactory({...f.options,maxWorkspaces:0}),/maxWorkspaces/);
});

test('network-disabled parent cannot advertise a native provider route',async t=>{
 const f=fixture(t),input=f.request();input.executionPolicy.networkAccess=false;
 let verified=false;
 const executor=configuredExecutor(f,{verifyBoundary:async info=>{verified=true;return verifiedFixture(info);}});
 const result=await executor.preflight(input);
 assert.equal(result.available,false);assert.equal(result.code,'AGY_NETWORK_UNAVAILABLE');assert.equal(verified,false);
});

test('pending preflight cannot restore a native permission revoked by another run',async t=>{
 const f=fixture(t),fake=fakeSpawn(()=>({status:'SUCCESS',response:'Denied',denied_actions:['write_file']}));
 let release;
 const taskExecutor={
  preflight:()=>new Promise(resolve=>{release=resolve;}),
  prepare:async(request,args)=>({available:true,writeCapable:false,executable:process.execPath,args:[...args]})
 };
 const worker=createAgyWorker({executable:process.execPath,spawn:fake.spawn,taskExecutor});
 const pending=worker.preflight(f.request());
 assert.equal((await worker({...f.request(),prompt:'Synthetic denied action'})).status,'permission_denied');
 release({available:true,writeCapable:true});
 const result=await pending;
 assert.equal(result.available,false);assert.equal(result.writeCapable,false);
 assert.equal(result.code,'AGY_PERMISSION_REVOKED');
});

test('preflight always reports Plan read-only and normalizes malformed executor capability records',async t=>{
 const f=fixture(t);
 for(const record of [{available:true,writeCapable:true},undefined,{available:'yes',writeCapable:true}]){
  const fake=fakeSpawn();
  const worker=createAgyWorker({executable:process.execPath,spawn:fake.spawn,
   taskExecutor:{preflight:async()=>record,prepare:async()=>record}});
  const result=await worker.preflight(f.request());
  assert.equal(result.available,record?.available===true);
  assert.equal(result.writeCapable,false);
  assert.equal(fake.calls.length,0);
 }
});
