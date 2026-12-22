const{test}=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),p=require('node:path');const{scopeProfile,launchArgs}=require('../src/workers/cockpit-agy-task-executor.cjs');
test('task executor compiles mode-specific writes without persistent global permission grants',t=>{
 const dir=fs.mkdtempSync(p.join(os.tmpdir(),'agy-task-scope-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const work=p.join(dir,'work'),runtime=p.join(dir,'runtime');fs.mkdirSync(work);fs.mkdirSync(runtime);
 const norm=x=>x.replace(/\\/g,'/');for(const mode of ['plan','build']){const out=scopeProfile({mode,workspace:work,runtimeHome:runtime});a.equal(out.entries[norm(work)],mode==='plan'?'read':'write');a.equal(out.entries[norm(p.join(work,'data/agent_config.json'))],'none');a.equal(out.entries[norm(runtime)],'write');const args=launchArgs({mode,workspace:work,runtimeHome:runtime,agyExecutable:process.execPath,promptFile:p.join(work,'prompt.txt')});a.equal(args[0],'sandbox');a.ok(args.includes('windows.sandbox=\"elevated\"'));a.ok(!args.includes('--dangerously-skip-permissions'));}
 a.throws(()=>scopeProfile({mode:'anything',workspace:work,runtimeHome:runtime}),/mode/);
});



