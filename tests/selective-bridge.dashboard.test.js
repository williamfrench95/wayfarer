'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { createBridge } = require('../src/bridge/selective-bridge.js');
async function fixture(t, handler = (_q,r)=>r.end('{}'), extra={}) {
 const upstream=http.createServer(handler);upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const target='http://127.0.0.1:'+upstream.address().port;
 const b=createBridge({adminToken:'NEVER_RENDER_ADMIN',authenticate:a=>a==='Bearer test',keys:{deepseek:'NEVER_RENDER_KEY'},targets:{openai:target,deepseek:target},log:()=>{},...extra});
 b.server.listen(0,'127.0.0.1');await once(b.server,'listening');const url='http://127.0.0.1:'+b.server.address().port;
 t.after(()=>{b.stop();b.server.closeAllConnections();upstream.close();upstream.closeAllConnections();});
 // The default /dashboard surface is the Wayfarer console and the Operations
 // console is one route away, so the shared per-page token is read from the
 // default surface's CSP nonce.
 const page=await fetch(url+'/dashboard');const policy=page.headers.get('content-security-policy')||'';const wayfarer=await page.text();
 const operations=await (await fetch(url+'/dashboard/operations')).text();
 const token=(policy.match(/script-src 'nonce-([0-9a-f]{64})/)||[])[1];
 const post=(body,endpoint='/v1/responses')=>fetch(url+endpoint,{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json'},body:JSON.stringify(body)});
 const action=(kind,body={})=>fetch(url+'/dashboard/api/'+kind,{method:'POST',headers:{origin:url,'x-dashboard-token':token,'content-type':'application/json'},body:JSON.stringify(body)});
 return {b,url,wayfarer,operations,post,action};
}
test('dashboard browser host, origin and CSP isolation; proxy still rejects browser',async t=>{
 const f=await fixture(t);
 // The default surface is the Wayfarer console under its own token meta, and the
 // Operations console is addressable one route away.
 assert.match(f.wayfarer,/<title>Wayfarer<\/title>/);assert.match(f.wayfarer,/class="wf-app"/);
 assert.match(f.wayfarer,/id="wf-body"/);assert.match(f.wayfarer,/wayfarer-base/);
 assert.match(f.operations,/<title>Wayfarer[^<]*Operations<\/title>/);assert.match(f.operations,/class="ops-brand-name"/);
 assert.doesNotMatch(f.wayfarer,/NEVER_RENDER/);assert.doesNotMatch(f.operations,/NEVER_RENDER/);
 for(const headers of [{host:'evil.example'},{origin:'https://evil.example'},{'sec-fetch-site':'cross-site'},{'sec-fetch-site':'same-site'}])assert.equal(await new Promise((resolve,reject)=>{const q=http.get(f.url+'/dashboard',{headers},r=>{r.resume();resolve(r.statusCode);});q.on('error',reject);}),403,JSON.stringify(headers));
 const local=await fetch(f.url+'/dashboard',{headers:{host:'localhost:'+f.b.server.address().port,'sec-fetch-site':'none'}});assert.equal(local.status,200);assert.match(local.headers.get('content-security-policy'),/frame-ancestors 'none'/);
 assert.equal((await fetch(f.url+'/health',{headers:{origin:f.url}})).status,403);
 assert.equal((await fetch(f.url+'/dashboard/api/reset',{method:'POST',headers:{origin:f.url,'content-type':'application/json'},body:'{}'})).status,401);
 assert.equal((await f.action('restart')).status,409);
 assert.equal((await f.action('reset',{id:'missing'})).status,409);
});
test('split SSE usage counted once, exact bytes preserved, bodies absent from snapshot',async t=>{
 const payload='data: '+JSON.stringify({type:'response.completed',response:{usage:{input_tokens:23,output_tokens:11},output:'PRIVATE_RESPONSE'}})+'\r\n\r\n';
 const f=await fixture(t,(_q,r)=>{r.writeHead(200,{'content-type':'text/event-stream'});r.write(payload.slice(0,17));setTimeout(()=>r.end(payload.slice(17)),10);},{rates:{openai:{input:2,output:8}}});
 assert.equal(await(await f.post({model:'gpt-5.6-sol',stream:true,input:'PRIVATE_PROMPT'})).text(),payload);
 const s=f.b.dashboard.snapshot();assert.equal(s.totals.input,23);assert.equal(s.totals.output,11);assert.equal(s.totals.metered,1);assert.equal(s.recent[0].outcome,'completed');assert.equal(s.costs[0].estimatedUsd,0.000134);assert.doesNotMatch(JSON.stringify(s),/PRIVATE_/);
});
test('dashboard polling stays available during slow proxy stream; busy restart refused',async t=>{
 let release;const gate=new Promise(r=>release=r);t.after(()=>release());
 const f=await fixture(t,async(_q,r)=>{r.writeHead(200,{'content-type':'text/event-stream'});r.write('data: {}\n\n');await gate;r.end('data: [DONE]\n\n');},{restartSupported:true});
 const response=await f.post({model:'gpt-6-astra',stream:true});const read=response.body.getReader();await read.read();
 assert.equal((await fetch(f.url+'/dashboard/api/snapshot')).status,200);assert.equal((await f.action('restart')).status,409);assert.equal(f.b.stats.active,1);
 release();while(!(await read.read()).done){};assert.equal(f.b.stats.completed,1);
});
test('JSON usage and compaction rejection produce bounded metadata',async t=>{
 const f=await fixture(t,(q,r)=>{if(q.url.includes('compact')){r.writeHead(400);r.end('secret upstream');}else {r.setHeader('content-type','application/json');r.end(JSON.stringify({usage:{prompt_tokens:5,completion_tokens:7}}));}});
 await(await f.post({model:'deepseek-flash'})).text();await(await f.post({model:'gpt-5.6-sol'},'/responses/compact')).text();
 const s=f.b.dashboard.snapshot();assert.equal(s.totals.input,5);assert.equal(s.events[0].status,400);assert.match(s.events[0].endpoint,/compact/);assert.equal(s.costs[0].estimatedUsd,null);assert.equal(s.active.length,0);
});
test('oversized events pass through without retained payload; history stays bounded',async t=>{
 const large='data: '+JSON.stringify({output:'x'.repeat(2200000)})+'\n\n';
 const f=await fixture(t,(_q,r)=>{r.setHeader('content-type','text/event-stream');r.end(large);});
 assert.equal(await(await f.post({model:'gpt-6-astra'})).text(),large);
 for(let i=0;i<150;i++){const c=new AbortController();f.b.dashboard.start('synthetic-'+i,'openai','sol','/responses',c);f.b.dashboard.finish('synthetic-'+i,'completed',null,200);}
 const s=f.b.dashboard.snapshot();assert.equal(s.recent.length,80);assert.equal(s.events.length,100);assert.equal(s.totals.metered,0);assert.ok(JSON.stringify(s).length<100000);
});
test('large response.completed frame with trailing usage is metered byte-exact across split boundaries',async t=>{
 const completed=JSON.stringify({type:'response.completed',output:'x'.repeat(349000),response:{usage:{input_tokens:41,output_tokens:17}}});
 const payload='event: response.completed\ndata: '+completed+'\n\n';
 assert.ok(payload.length>300000&&payload.length<2097152);
 const f=await fixture(t,(_q,r)=>{r.writeHead(200,{'content-type':'text/event-stream'});
   r.write(payload.slice(0,90000));setTimeout(()=>r.write(payload.slice(90000,260000)),5);setTimeout(()=>r.end(payload.slice(260000)),10);},{rates:{openai:{input:2,output:8}}});
 const text=await(await f.post({model:'gpt-6-astra',stream:true})).text();
 assert.equal(text,payload);assert.equal(Buffer.byteLength(text),Buffer.byteLength(payload));
 const s=f.b.dashboard.snapshot();assert.equal(s.totals.input,41);assert.equal(s.totals.output,17);assert.equal(s.totals.metered,1);
 assert.equal(s.recent[0].outcome,'completed');assert.equal(s.recent[0].bytes,Buffer.byteLength(payload));assert.equal(s.totals.bytes,Buffer.byteLength(payload));assert.doesNotMatch(JSON.stringify(s),/xxxx/);
});
test('frame above the observer budget is skipped and a later usage frame still meters',async t=>{
 const oversized='data: '+JSON.stringify({output:'x'.repeat(2200000)})+'\n\n';
 const tail='data: '+JSON.stringify({type:'response.completed',response:{usage:{input_tokens:9,output_tokens:4}}})+'\n\n';
 const payload=oversized+tail;
 const f=await fixture(t,(_q,r)=>{r.writeHead(200,{'content-type':'text/event-stream'});
   let at=0;const step=()=>{if(at>=payload.length)return r.end();r.write(payload.slice(at,at+65536));at+=65536;setTimeout(step,1);};step();});
 const text=await(await f.post({model:'gpt-6-astra',stream:true})).text();
 assert.equal(text,payload);assert.equal(Buffer.byteLength(text),Buffer.byteLength(payload));
 const s=f.b.dashboard.snapshot();assert.equal(s.totals.metered,1);assert.equal(s.totals.input,9);assert.equal(s.totals.output,4);
 assert.equal(s.recent[0].bytes,Buffer.byteLength(payload));assert.ok(JSON.stringify(s).length<100000);
});
test('encoded upstream bytes pass through unchanged and stay unmetered',async t=>{
 const body=JSON.stringify({usage:{input_tokens:23,output_tokens:11}}), gz=zlib.gzipSync(Buffer.from(body));
 const f=await fixture(t,(_q,r)=>{r.writeHead(200,{'content-type':'application/json','content-encoding':'gzip'});r.end(gz);});
 const raw=await new Promise((resolve,reject)=>{const q=http.request(f.url+'/v1/responses',{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json'}},r=>{const chunks=[];r.on('data',c=>chunks.push(c));r.on('end',()=>resolve({status:r.statusCode,encoding:r.headers['content-encoding'],bytes:Buffer.concat(chunks)}));});q.on('error',reject);q.end(JSON.stringify({model:'gpt-6-astra'}));});
 assert.equal(raw.status,200);assert.equal(raw.encoding,'gzip');assert.deepEqual(raw.bytes,gz);
 const s=f.b.dashboard.snapshot();assert.equal(s.totals.metered,0);assert.equal(s.totals.input,0);assert.equal(s.totals.bytes,gz.length);assert.doesNotMatch(JSON.stringify(s),/input_tokens/);
});
test('idle restart accepted with supervisor and stops listener',async t=>{
 const f=await fixture(t,undefined,{restartSupported:true});const r=await f.action('restart');assert.equal(r.status,200);assert.equal((await r.json()).accepted,true);assert.equal(f.b.server.listening,false);
});
test('requests still uploading block dashboard restart',async t=>{
 const f=await fixture(t,undefined,{restartSupported:true});
 const q=http.request(f.url+'/v1/responses',{method:'POST',headers:{authorization:'Bearer test','content-type':'application/json','content-length':100}});q.on('error',()=>{});t.after(()=>q.destroy());q.write('{');
 await new Promise(resolve=>setTimeout(resolve,15));
 assert.equal(f.b.dashboard.snapshot().pendingRequests,1);assert.equal((await f.action('restart')).status,409);q.destroy();
});
test('reset selects only an explicitly stalled request',async t=>{
 const f=await fixture(t);const controller=new AbortController();const clock=Date.now;
 try {Date.now=()=>clock()-301000;f.b.dashboard.start('stalled','openai','sol','/responses',controller);}finally{Date.now=clock;}
 assert.equal(f.b.dashboard.snapshot().active[0].stalled,true);assert.equal((await f.action('reset',{id:'stalled'})).status,200);assert.equal(controller.signal.reason,'dashboard_reset');
 f.b.dashboard.finish('stalled','failed','dashboard_reset',502);
});
test('cockpit chat route reports unavailable without an isolated runtime state root',async t=>{
 const f=await fixture(t);
 const response=await fetch(f.url+'/dashboard/api/chat/status');
 assert.equal(response.status,404);assert.equal((await response.json()).error.code,'chat_unavailable');
 const s=f.b.dashboard.snapshot();assert.equal(s.chatBusy,false);assert.equal(s.dispatchPolicy,null);assert.equal(s.pendingRequests,0);
});
test('the v1.8 route topology serves the Wayfarer default and the Operations console under one per-process nonce',async t=>{
 const f=await fixture(t);
 const page=await fetch(f.url+'/dashboard');const body=await page.text();
 const nonce=((page.headers.get('content-security-policy')||'').match(/script-src 'nonce-([0-9a-f]{64})/)||[])[1];
 assert.equal(page.status,200);assert.ok(nonce,'the default surface must carry the dashboard CSP nonce');
 assert.equal(body,f.wayfarer);assert.match(body,/wayfarer-base/);assert.match(body,/\/dashboard\?view=operations/);
 for(const requestPath of ['/dashboard/operations','/dashboard?view=operations']){
  const response=await fetch(f.url+requestPath);const text=await response.text();
  assert.equal(response.status,200,requestPath);
  assert.equal(response.headers.get('content-type'),'text/html; charset=utf-8',requestPath);
  assert.equal(response.headers.get('cache-control'),'no-store',requestPath);
  assert.equal(((response.headers.get('content-security-policy')||'').match(/script-src 'nonce-([0-9a-f]{64})/)||[])[1],nonce,requestPath+' must reuse the per-process nonce');
  assert.equal(text,f.operations,requestPath+' must serve the Operations console document');
  assert.doesNotMatch(text,/Orchestration cockpit|id="usage"/,requestPath+' must not fall back to the embedded cockpit');
  assert.doesNotMatch(text,/__NONCE__/,requestPath+' must not carry the raw placeholder');
 }
});
test('the snapshot publishes the dependency and context topology as a bounded cache read',async t=>{
 const f=await fixture(t);
 const response=await fetch(f.url+'/dashboard/api/snapshot');assert.equal(response.status,200);
  const snapshot=await response.json();assert.equal(snapshot.version,'1.9.1');
 const topology=snapshot.topology;assert.ok(topology&&typeof topology==='object','the snapshot must carry the topology block');
 for(const key of ['dependencies','contextGraph']){
  const map=topology[key];assert.ok(map&&typeof map==='object','snapshot.topology.'+key);
  assert.equal(typeof map.available,'boolean',key+' must state availability');
  assert.ok(Array.isArray(map.nodes)&&Array.isArray(map.edges)&&Array.isArray(map.errors),key+' must publish detached node/edge/error arrays');
 }
 // This fixture mounts no trusted ecosystem root, so the map names that reason
 // instead of reading as "there are no dependencies"; a configured runtime
 // publishes root-scoped maps from the same cache-read shape.
 assert.equal(topology.dependencies.root,null);assert.equal(topology.dependencies.available,false);
 assert.match(topology.dependencies.reason,/no trusted ecosystem root is configured/);
 assert.equal(typeof topology.dependencies.truncated,'boolean');
 assert.ok(topology.contextGraph.sources&&typeof topology.contextGraph.sources==='object');
 assert.ok(Array.isArray(topology.worktrees),'the worktree listing stays published beside the maps');
 assert.ok(JSON.stringify(topology).length<20000);
});
