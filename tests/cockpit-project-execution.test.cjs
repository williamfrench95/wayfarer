'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const scopes=require('../src/workspace/cockpit-project-execution.cjs');
function fixture(t){
 const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'wf-project-scope-')));
 const repo=path.join(root,'source'), trees=path.join(root,'trees'),cache=path.join(root,'cache');
 for(const p of [repo,trees,cache])fs.mkdirSync(p);
 const git=(...args)=>execFileSync('git',['-c','safe.directory='+repo,'-C',repo,...args],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});
 git('init','-b','main');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','initial');
 const one=path.join(trees,'one'),two=path.join(trees,'two');
 git('worktree','add','-b','codex/one',one,'main');git('worktree','add','-b','codex/two',two,'main');
 t.after(()=>{assert.ok(path.basename(root).startsWith('wf-project-scope-'));fs.rmSync(root,{recursive:true,force:true});});
 const config=scopes.fromPaths({workspacePaths:[one,two],worktreeRoot:trees,cacheRoots:[cache],networkAccess:true});
 return {root,repo,trees,cache,one,two,config};
}
test('project scope follows registered worktrees; Plan grants no writes; worker scope is bounded',t=>{
 const f=fixture(t),c=f.config;
 assert.equal(c.repositories.length,1);assert.equal(c.workspaces.length,2);
 const lead=scopes.resolve(c,null,'build');assert.deepEqual(lead.policy.writeRoots,[f.one,f.two]);
 const worker=scopes.resolve(c,c.workspaces[1].id,'build',{workerOnly:true});
 assert.equal(worker.workspace.path,f.two);assert.deepEqual(worker.policy.writeRoots,[f.two]);
 assert.ok(worker.policy.gitRoots.includes(c.repositories[0].commonDir));
 const plan=scopes.resolve(c,null,'plan');assert.deepEqual(plan.policy.writeRoots,[]);assert.deepEqual(plan.policy.gitRoots,[]);assert.deepEqual(plan.policy.cacheRoots,[]);
 assert.throws(()=>scopes.resolve(c,'foreign','build'),/not approved/);
 assert.throws(()=>scopes.resolve(c,null,'build',{protectedRoots:[f.two]}),/protected/);
});
test('config survives serialization and rejects source checkout, wrong identity and redirected roots',t=>{
 const f=fixture(t),c=f.config;
 assert.equal(scopes.validate(JSON.parse(JSON.stringify(c))).revision,c.revision);
 assert.throws(()=>scopes.fromPaths({workspacePaths:[f.repo],worktreeRoot:f.trees,cacheRoots:[],networkAccess:true}),/isolated/);
 const changed=JSON.parse(JSON.stringify(c));changed.repositories[0].commonDir=f.cache;
 assert.throws(()=>scopes.validate(changed),/identity changed/);
 const link=path.join(f.root,'alias');
 try{fs.symlinkSync(f.one,link,process.platform==='win32'?'junction':'dir');assert.throws(()=>scopes.canonical(link),/Linked/);}catch(e){if(e.code!=='EPERM')throw e;}
});
test('controlled provisioning creates one new branch/worktree and never overwrites an existing target',t=>{
 const f=fixture(t);
 const next=scopes.provision(f.config,{repositoryId:f.config.repositories[0].id,slug:'new-feature',baseRef:'main'});
 assert.equal(next.workspaces.length,3);assert.ok(fs.existsSync(path.join(f.trees,'new-feature','.git')));
 assert.throws(()=>scopes.provision(next,{repositoryId:next.repositories[0].id,slug:'new-feature',baseRef:'main'}),/already exists/);
 assert.throws(()=>scopes.provision(next,{repositoryId:next.repositories[0].id,slug:'../escape'}),/slug/);
 assert.notEqual(next.revision,f.config.revision);
});

test('dependency cache environment stays in configured Build scope and Plan inherits unchanged', t => {
 const f=fixture(t),base={PATH:'canary',npm_config_cache:'old'};
 const build=scopes.dependencyEnvironment(scopes.resolve(f.config,null,'build').policy,base);
 assert.equal(build.npm_config_cache,path.join(f.cache,'npm'));assert.equal(build.TEMP,f.cache);assert.equal(build.PATH,'canary');
 assert.equal(scopes.dependencyEnvironment(scopes.resolve(f.config,null,'plan').policy,base),base);
 assert.equal(base.npm_config_cache,'old');
 assert.throws(()=>scopes.fromPaths({workspacePaths:[f.one],worktreeRoot:f.trees,arbitraryGrant:f.root}),/Unknown/);
});
