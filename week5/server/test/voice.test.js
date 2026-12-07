const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const {createApp,wavInfo}=require('../server');
function wav(silent=false){const b=Buffer.alloc(44+16000);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(16000,40);for(let i=44;i<b.length;i+=2)b.writeInt16LE(silent?0:Math.round(9000*Math.sin(i)),i);return b;}
async function listen(s){s.listen(0,'127.0.0.1');await once(s,'listening');return 'http://127.0.0.1:'+s.address().port;}
async function until(url,id,predicate){for(let i=0;i<100;i++){const j=await (await fetch(url+'/api/jobs/'+id)).json();if(predicate(j))return j;await new Promise(r=>setTimeout(r,10));}throw Error('job did not settle');}
test('WAV validation and silence',()=>{assert.equal(wavInfo(wav()).duration_ms,500);assert.throws(()=>wavInfo(wav(true)),{code:'silence'});assert.throws(()=>wavInfo(Buffer.alloc(44)),{code:'audio_format'});const b=wav();b.writeUInt32LE(48000,24);assert.throws(()=>wavInfo(b),{code:'audio_format'});});
test('HTTP voice pipeline, confirmation, failures and text fallback',async t=>{
 let asr='查看上次数据', taskCalls=0, ttsFail=false, failASR=false;
 const upstream=http.createServer(async(req,res)=>{for await(const c of req){}if(req.url==='/audio/transcriptions'){if(failASR){res.writeHead(503);return res.end();}res.setHeader('content-type','application/json');return res.end(JSON.stringify({text:asr}));}if(req.url==='/api/assistant/chat'){taskCalls++;res.setHeader('content-type','application/json');return res.end(JSON.stringify({ok:true,trace:{answer:{text:'来源：数据库旧记录；没有重新采集。',status:'read_only'},tool_call:{tool:'query_last_reading'}}}));}if(req.url==='/audio/speech'){if(ttsFail){res.writeHead(500);return res.end();}res.setHeader('content-type','audio/mpeg');return res.end(Buffer.from([0x49,0x44,0x33,0,0,0]));}res.writeHead(404);res.end();});
 const base=await listen(upstream);t.after(()=>upstream.close());const app=createApp({config:{key:'test-secret',base,week4:base}});const url=await listen(app);t.after(()=>app.close());
 const postVoice=()=>fetch(url+'/api/voice?source=esp32-s3-eye',{method:'POST',headers:{'content-type':'audio/wav'},body:wav()});
 const invalid=await fetch(url+'/api/voice',{method:'POST',headers:{'content-type':'audio/wav'},body:wav(true)});assert.equal(invalid.status,400);assert.equal((await invalid.json()).error,'silence');assert.equal(taskCalls,0);
 let j=await (await postVoice()).json();j=await until(url,j.id,j=>j.state==='awaiting_confirmation');assert.equal(j.text,asr);assert.equal(taskCalls,0);assert.match(j.source,/esp32/);
 const confirms=await Promise.all([fetch(url+'/api/jobs/'+j.id+'/confirm',{method:'POST'}),fetch(url+'/api/jobs/'+j.id+'/confirm',{method:'POST'})]);assert.deepEqual(confirms.map(r=>r.status).sort(),[202,409]);j=await until(url,j.id,j=>j.state==='ready');assert.equal(taskCalls,1);assert.equal(j.trace.answer.status,'read_only');assert.ok(j.events.some(e=>e.state==='synthesizing'));assert.equal((await fetch(url+j.audio_url)).headers.get('content-type'),'audio/mpeg');assert.ok(!JSON.stringify(j).includes('test-secret'));
 asr='';let empty=await (await postVoice()).json();empty=await until(url,empty.id,j=>j.state==='failed');assert.equal(empty.error.code,'recognition_failed');assert.equal(taskCalls,1);
 failASR=true;let bad=await (await postVoice()).json();bad=await until(url,bad.id,j=>j.state==='failed');assert.equal(bad.error.code,'service_http');assert.equal(taskCalls,1);
 ttsFail=true;let txt=await (await fetch(url+'/api/text',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'查看上次数据'})})).json();txt=await until(url,txt.id,j=>j.state==='failed');assert.match(txt.answer,/数据库旧记录/);assert.equal(taskCalls,2);
 const config=await (await fetch(url+'/api/config')).json();assert.equal(config.speech_configured,true);assert.ok(!JSON.stringify(config).includes('test-secret'));
});
test('missing credentials preserve independent text route',async t=>{
 const app=createApp({config:{key:''},fetch:async()=>new Response(JSON.stringify({ok:true,trace:{answer:{text:'旧记录',status:'read_only'}}}),{headers:{'content-type':'application/json'}})});const url=await listen(app);t.after(()=>app.close());
 let j=await (await fetch(url+'/api/voice',{method:'POST',headers:{'content-type':'audio/wav'},body:wav()})).json();j=await until(url,j.id,j=>j.state==='failed');assert.equal(j.error.code,'speech_not_configured');
 let tx=await (await fetch(url+'/api/text',{method:'POST',body:JSON.stringify({text:'查看上次数据'})})).json();tx=await until(url,tx.id,j=>j.state==='text_only');assert.equal(tx.answer,'旧记录');
});
test('timeout produces understandable failure without task dispatch',async t=>{
 const app=createApp({config:{key:'fake'},fetch:async()=>{throw new DOMException('timed out','TimeoutError');}});const url=await listen(app);t.after(()=>app.close());let j=await (await fetch(url+'/api/voice',{method:'POST',headers:{'content-type':'audio/wav'},body:wav()})).json();j=await until(url,j.id,j=>j.state==='failed');assert.equal(j.error.code,'service_timeout');assert.match(j.error.message,/超时/);assert.ok(!j.events.some(e=>e.state==='executing'));
});
