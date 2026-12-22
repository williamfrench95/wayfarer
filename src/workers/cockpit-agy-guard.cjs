'use strict';
// User-configured AGY MCP boundary. cwd is task scope, not an OS sandbox.
const fs=require('node:fs'),path=require('node:path');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {mergeConfig}=require('./cockpit-agy-workspaces.cjs');
const models=new Set(require('../chat/cockpit-models.cjs').AGY_MODELS);
function roots(raw){const values=JSON.parse(raw||'[]');if(!Array.isArray(values))throw Error('AGY roots must be an array');return values.map(p=>{if(typeof p!=='string'||!path.isAbsolute(p))throw Error('AGY roots must be absolute');const real=fs.realpathSync(p);if(!fs.statSync(real).isDirectory())throw Error('AGY root must exist');return real;});}
function same(a,b){return process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;}
function validate(args,config){
 if(!['plan','accept-edits'].includes(args.mode))throw Error('Choose explicit plan or accept-edits mode.');
 if(!models.has(args.model))throw Error('Choose an explicit listed Antigravity model.');
 if(!Number.isInteger(args.timeoutSeconds)||args.timeoutSeconds<1||args.timeoutSeconds>1800)throw Error('Timeout must be 1–1800 seconds.');
 if(typeof args.prompt!=='string'||!args.prompt.trim()||args.prompt.length>100000)throw Error('A bounded task prompt is required.');
 if(args.agent)throw Error('Custom agent overrides are not enabled.');
 if(typeof args.cwd!=='string'||!path.isAbsolute(args.cwd))throw Error('An absolute configured workspace is required.');
 const cwd=fs.realpathSync(args.cwd);
 // Exact roots avoid granting arbitrary linked descendants or differently owned checkouts.
 const research=config.researchRoots.some(r=>same(cwd,r));const work=config.workRoots.some(r=>same(cwd,r));const read=(config.readRoots||[]).some(r=>same(cwd,r));
 if(!research&&!work&&!read)throw Error('Workspace is not in the configured AGY research/work roots.');
 if(args.mode==='accept-edits'&&!work)throw Error('This registered workspace is read-only; coding requires an explicitly authorized write registration.');
 if(Number(config.depth||0)>1)throw Error('Worker leaves cannot delegate onward.');
 return {cwd,research:research&&!work,mode:args.mode};
}

function normalizeResult(result) {
 const text=(result.content||[]).filter(x=>x.type==='text').map(x=>x.text||'').join('\n');
 const marker=text.lastIndexOf('stderr:');
 const stderr=marker>=0?text.slice(marker+7):'';
 const body=(marker>=0?text.slice(0,marker):text).trim();
 let native=null;try{native=JSON.parse(body);}catch{}
 const denied=native?.denied_actions||native?.result?.denied_actions;
 const hasDenial=(Array.isArray(denied)&&denied.length>0)||/auto-denied|headless mode cannot prompt|permission.?denied/i.test(stderr);
 const metadata=result.structuredContent||{};
 let status=hasDenial?'permission_denied':metadata.timedOut?'timeout':metadata.truncated?'truncated':result.isError||metadata.exitCode!=null&&metadata.exitCode!==0?'error':null;
 const payload=native?.result&&typeof native.result==='object'?native.result:native;
 if(!status&&payload?.status&&payload.status!=='SUCCESS')status='native_error';
 if(!status&&(!body||body==='(Antigravity returned no output)'||payload&&typeof payload.response==='string'&&!payload.response.trim()))status='empty_output';
 if(!status)return result;
 return {...result,isError:true,structuredContent:{...metadata,status,partial:true},content:[{type:'text',text:'AGY '+status+'. This is not a completed task. Preserve any partial changes; do not automatically replay writes.'},...(result.content||[])]};
}

function main(){
 const config={researchRoots:roots(process.env.WAYFARER_AGY_RESEARCH_ROOTS),workRoots:roots(process.env.WAYFARER_AGY_WORK_ROOTS),depth:process.env.MAESTRA_DELEGATION_DEPTH};
 const server=process.argv[2];if(!server||!path.isAbsolute(server)||!fs.statSync(server).isFile())throw Error('Installed MCP server path required');
 const env={...process.env};for(const key of ['GEMINI_API_KEY','GOOGLE_API_KEY','ANTHROPIC_API_KEY','OPENAI_API_KEY','DEEPSEEK_API_KEY'])delete env[key];
 const child=spawn(process.execPath,[server],{cwd:path.dirname(server),env,windowsHide:true,stdio:['pipe','pipe','pipe']});
 child.stderr.pipe(process.stderr);child.on('error',()=>{process.stderr.write('AGY MCP process failed to start\n');process.exitCode=1;});
 const pending=new Set();
 const input=createInterface({input:process.stdin});input.on('line',line=>{let m;try{m=JSON.parse(line);if(m.method==='tools/call'&&m.params?.name==='agy_delegate'){
  const scope=validate(m.params.arguments||{},mergeConfig(config)); pending.add(m.id);m.params.arguments.cwd=scope.cwd;
  const mode=scope.mode==='plan'?'Read-only: inspect/research without changing files or running mutating commands.':'Implement/test only the authorized task in this selected worktree.';
  m.params.arguments.prompt=mode+' Do not delegate onward, access credentials or private runtime state, change permissions, or modify data/agent_config.json or the state of a running desktop application. Respect native permissions; report denied tools and preserve partial work. '+(scope.research?'Public research only; return exact source URLs.':'Report actual files inspected/changed and test evidence.')+'\n\n'+m.params.arguments.prompt;
 }child.stdin.write(JSON.stringify(m)+'\n');}catch(e){if(m?.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{isError:true,content:[{type:'text',text:e.message}]}})+'\n');}});
 const output=createInterface({input:child.stdout});output.on('line',line=>{try{const m=JSON.parse(line);if(pending.delete(m.id)&&m.result)m.result=normalizeResult(m.result);for(const t of m.result?.tools||[])if(t.name==='agy_delegate'){
  t.description='Bounded AGY OAuth research/inspection in configured roots, or authorized coding/testing in configured work roots. Respect native permissions and inspect actual results.';
  t.inputSchema.properties.mode={type:'string',enum:['plan','accept-edits']};t.inputSchema.properties.model={type:'string',enum:[...models]};t.inputSchema.properties.timeoutSeconds.maximum=1800;
  t.annotations={readOnlyHint:false,destructiveHint:false,openWorldHint:true,idempotentHint:false};
 }process.stdout.write(JSON.stringify(m)+'\n');}catch{process.stderr.write('Invalid upstream MCP output\n');}});
 input.on('close',()=>child.stdin.end());child.on('close',code=>{input.close();process.exitCode=code||0;});
 process.on('SIGTERM',()=>child.kill());process.on('SIGINT',()=>child.kill());
}
if(require.main===module){try{main();}catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}}
module.exports={validate,roots,normalizeResult};
