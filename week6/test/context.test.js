const {test}=require('node:test');const a=require('node:assert/strict');const {once}=require('node:events');const {createApp}=require('../../week5/server/server');
async function setup(t,fetcher,config={}){const s=createApp({fetch:fetcher,config:{key:'',...config}});s.listen(0,'127.0.0.1');await once(s,'listening');t.after(()=>s.close());const base='http://127.0.0.1:'+s.address().port;return async(p,data)=>{const r=await fetch(base+p,data===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});return {status:r.status,...await r.json()};};}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));async function settle(call,id){for(let i=0;i<100;i++){const j=await call('/api/jobs/'+id);if(['text_only','ready','failed','cancelled'].includes(j.state))return j;await sleep(5);}throw Error('not settled');}
test('有限澄清复用上下文且禁止重复续接',async t=>{const cids=[];const call=await setup(t,async(u,init)=>{const b=JSON.parse(init.body);cids.push(b.conversation_id);return Response.json({ok:true,trace:{decision:{action:b.text==='含糊'?'clarify':'execute'},answer:{text:'请明确任务'}}});});const one=await call('/api/text',{text:'含糊'});const p=await settle(call,one.id);a.equal(p.needs_clarification,true);const two=await call('/api/text',{text:'查看上次数据',parent_id:one.id});await settle(call,two.id);a.equal(cids[0],cids[1]);a.equal(two.turn,2);a.equal((await call('/api/text',{text:'重复',parent_id:one.id})).status,409);const fresh=await call('/api/text',{text:'新任务'});a.notEqual(fresh.conversation_id,p.conversation_id);});
test('延迟注入前取消不会下发任务，时序日志带request_id',async t=>{let n=0;const call=await setup(t,async()=>{n++;return Response.json({ok:true,trace:{answer:{text:'结果'}}});},{testMode:true});const j=await call('/api/text',{text:'重新采集一次',delay_ms:100});await call('/api/jobs/'+j.id+'/cancel',{});await sleep(130);const end=await call('/api/jobs/'+j.id);a.equal(n,0);a.equal(end.state,'cancelled');a.ok(end.events.every(e=>e.request_id===j.id));a.ok(end.timings.terminal_ms>=0);a.equal((await call('/api/jobs/'+j.id+'/confirm',{})).status,409);});
test('教师误识别与慢回复不调用真实任务上游',async t=>{
  let calls=0;
  const s=createApp({config:{key:'',testMode:true},fetch:async()=>{calls++;throw Error('unexpected upstream');}});
  s.listen(0,'127.0.0.1');await once(s,'listening');t.after(()=>s.close());
  const base='http://127.0.0.1:'+s.address().port;
  const wav=Buffer.alloc(6444);wav.write('RIFF');wav.writeUInt32LE(6436,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(6400,40);for(let i=44;i<wav.length;i+=2)wav.writeInt16LE(2500,i);
  const voice=await fetch(base+'/api/voice?test=misheard',{method:'POST',headers:{'content-type':'audio/wav'},body:wav});
  a.equal(voice.status,202);const j=await voice.json();a.equal(j.state,'awaiting_confirmation');a.equal(j.text,'重新采集一次');
  a.equal((await fetch(base+'/api/jobs/'+j.id+'/confirm',{method:'POST'})).status,409);
  const slow=await fetch(base+'/api/text?test=slow_reply',{method:'POST',body:JSON.stringify({text:'查看上次数据',delay_ms:80})});
  a.equal(slow.status,202);const k=await slow.json();a.equal(k.state,'executing');
  await fetch(base+'/api/jobs/'+k.id+'/cancel',{method:'POST'});await sleep(120);
  const after=await (await fetch(base+'/api/jobs/'+k.id)).json();a.equal(after.state,'cancelled');a.equal(after.answer,undefined);a.equal(after.audio_url,null);a.equal(calls,0);
});
