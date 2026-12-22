const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'..','bridge-ui/wayfarer.js'),'utf8');
const body=source.slice(source.indexOf('  function threadTimeline('),source.indexOf('  function streamingNode('));
const timeline=vm.runInNewContext(body+'; threadTimeline',{text:value=>value==null?'':String(value)});
const steer=(id,offset,turnId='turn')=>({role:'user',content:id,steering:{id,turnId,...(offset===undefined?{}:{assistantOffset:offset})}});
const lines=rows=>Array.from(rows,row=>row.message?row.message.content:row.segment);
test('live stream splits at each observed steering boundary without duplicating assistant text',()=>{
 const rows=timeline([{role:'user',content:'Start'},steer('First',3),steer('Second',6)],{id:'turn'},'ABCDEFGHI');
 assert.deepEqual(lines(rows),['Start','ABC','First','DEF','Second','GHI']);
 assert.equal(rows.filter(r=>r.live).length,1);
});
test('completion and reload preserve steering placement and final message identity exactly once',()=>{
 const final={role:'assistant',id:'reply',turnId:'turn',content:'ABCDEF',trajectory:[{status:'completed'}]};
 const rows=timeline(JSON.parse(JSON.stringify([steer('Change',3),final])),null,'');
 assert.deepEqual(lines(rows),['ABC','Change','DEF']);
 assert.equal(rows[2].message.id,'reply');assert.equal(rows[2].message.trajectory.length,1);
 assert.equal(rows.filter(r=>r.message?.id==='reply').length,1);
});
test('legacy, invalid and out-of-order offsets preserve unsplit history rather than inventing it',()=>{
 for(const offsets of [[undefined],[99],[-1],[3,2]]) {
  const inputs=offsets.map((n,i)=>steer('Change'+i,n));
  assert.deepEqual(lines(timeline(inputs,{id:'turn'},'ABCDE')),[...inputs.map(x=>x.content),'ABCDE']);
 }
});
test('empty and identical offsets, Unicode and unrelated turns preserve all content',()=>{
 const rows=timeline([steer('First',0),steer('Second',0)],{id:'turn'},'😀Hello');
 assert.deepEqual(lines(rows),['First','Second','😀Hello']);
 assert.deepEqual(lines(timeline([steer('Older',2,'old')],{id:'new'},'New')),['Older','New']);
 const full='😀Done';assert.deepEqual(lines(timeline([steer('After emoji',2)],{id:'turn'},full)),['😀','After emoji','Done']);
});
test('final text rejected by backend offset validation is not sliced',()=>{
 assert.deepEqual(lines(timeline([steer('Change',undefined),{role:'assistant',turnId:'turn',content:'Replacement'}],null,'')),['Change','Replacement']);
});
