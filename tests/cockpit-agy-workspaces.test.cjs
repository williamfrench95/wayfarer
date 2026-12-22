const {test}=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),p=require('node:path');
const {configure,mergeConfig}=require('../src/workers/cockpit-agy-workspaces.cjs');
const {normalizeResult,validate}=require('../src/workers/cockpit-agy-guard.cjs');
test('headless denial cannot masquerade as successful output, even with exit zero',()=>{
 const r=normalizeResult({isError:false,structuredContent:{exitCode:0},content:[{type:'text',text:'{"status":"SUCCESS","response":""}\n\nstderr:\njetski: a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.'}]});
 a.equal(r.isError,true);a.equal(r.structuredContent.status,'permission_denied');a.match(r.content[0].text,/not a completed task/);
 a.equal(normalizeResult({content:[{type:'text',text:'A document discusses permission denied errors.'}],isError:false}).isError,false);
 for(const [body,status] of [['{"status":"SUCCESS","response":""}','empty_output'],['{"status":"SUCCESS","response":"partial","denied_actions":[{"action":"write_file"}]}','permission_denied'],['{"status":"ERROR","response":"oops"}','native_error']])a.equal(normalizeResult({content:[{type:'text',text:body}],structuredContent:{exitCode:0}}).structuredContent.status,status);
});
test('workspace enrollment is explicit, preserves native denies, and reloads roots on each call',t=>{
 const home=fs.mkdtempSync(p.join(os.tmpdir(),'agy-registration-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const work=p.join(home,'work');fs.mkdirSync(work);const settings=p.join(home,'.gemini','antigravity-cli','settings.json');fs.mkdirSync(p.dirname(settings),{recursive:true});
 fs.writeFileSync(settings,JSON.stringify({theme:'keep',permissions:{allow:['read_url(*)'],deny:['command(secret)']}}));
 const before=fs.readFileSync(settings,'utf8');const cmd='node --test '+p.join(work,'sum.test.cjs').replace(/\\/g,'/');
 a.equal(configure({workspace:work,access:'write',commands:[cmd],home}).applied,false);a.equal(fs.readFileSync(settings,'utf8'),before);
 configure({workspace:work,access:'write',commands:[cmd],home,apply:true});
 const parsed=JSON.parse(fs.readFileSync(settings));a.equal(parsed.theme,'keep');a.ok(parsed.permissions.deny.includes('command(secret)'));a.ok(parsed.permissions.deny.some(x=>x.endsWith('/data/agent_config.json)')));
 const rule=parsed.permissions.allow.find(x=>x.startsWith('command(regex:'));const re=new RegExp(rule.slice(14,-1));a.ok(re.test(cmd));a.equal(re.test(cmd+' && echo unexpected'),false);
 const c=mergeConfig({workRoots:[],researchRoots:[]},home);a.equal(c.workRoots.length,1);
 a.equal(validate({cwd:work,mode:'accept-edits',model:'gemini-4-neon-medium',timeoutSeconds:90,prompt:'fixture'},c).mode,'accept-edits');
 a.throws(()=>configure({workspace:work,access:'read',home,apply:true}),/downgrade/);
});
