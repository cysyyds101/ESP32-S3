const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const MAX = 320044;
class Fault extends Error { constructor(code, message) { super(message); this.code = code; } }
function wavInfo(b) {
  const bad = () => { throw new Fault('audio_format', '请使用16kHz、单声道、16位PCM WAV，最长10秒。'); };
  if (b.length < 44 || b.toString('ascii',0,4)!=='RIFF' || b.toString('ascii',8,12)!=='WAVE' || b.readUInt32LE(4)+8!==b.length) bad();
  let fmt, data;
  for(let p=12;p+8<=b.length;) {
    const n=b.readUInt32LE(p+4), end=p+8+n;
    if(end>b.length) bad();
    const name=b.toString('ascii',p,p+4);
    if(name==='fmt ') { if(n<16) bad(); fmt=b.subarray(p+8,end); }
    if(name==='data') data=b.subarray(p+8,end);
    p=end+(n%2);
  }
  if(!fmt || !data || fmt.readUInt16LE(0)!==1 || fmt.readUInt16LE(2)!==1 || fmt.readUInt32LE(4)!==16000 || fmt.readUInt32LE(8)!==32000 || fmt.readUInt16LE(12)!==2 || fmt.readUInt16LE(14)!==16 || data.length%2 || data.length<6400 || data.length>320000) bad();
  let energy=0; for(let p=0;p<data.length;p+=2) energy+=(data.readInt16LE(p)/32768)**2;
  const rms=Math.sqrt(energy/(data.length/2));
  if(rms<0.003) throw new Fault('silence','没有检测到足够声音，请靠近麦克风重新录音；文字入口仍可用。');
  return {sample_rate:16000,channels:1,bits:16,duration_ms:data.length/32,rms};
}
async function body(req, max) {
  const chunks=[]; let size=0;
  for await(const c of req) { size+=c.length; if(size>max) throw new Fault('too_large','请求过大，请缩短录音。'); chunks.push(c); }
  return Buffer.concat(chunks);
}
function createApp(options={}) {
  const cfg={ base:process.env.SPEECH_BASE_URL || 'https://api.openai.com/v1', key:process.env.SPEECH_API_KEY || '', asrModel:process.env.ASR_MODEL || 'whisper-1', ttsModel:process.env.TTS_MODEL || 'tts-1', voice:process.env.TTS_VOICE || 'alloy', week4:process.env.WEEK4_BASE_URL || 'http://127.0.0.1:3002', timeout:30000, ...options.config };
  const fetcher=options.fetch || fetch;
  const jobs=new Map();
  const send=(res,code,obj)=>{res.writeHead(code,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(obj));};
  async function remote(url, init, timeout=cfg.timeout) {
    try { const r=await fetcher(url,{...init,signal:AbortSignal.timeout(timeout)}); if(!r.ok) throw new Fault('service_http',`上游服务返回 ${r.status}；请检查服务配置，文字入口仍可用。`); return r; }
    catch(e) { if(e instanceof Fault) throw e; throw new Fault(e.name==='TimeoutError'||e.name==='AbortError'?'service_timeout':'service_unavailable', '服务超时或无法连接，请检查网络。任务若已提交，请核对第4周记录，不要盲目重试采集。'); }
  }
  const stage=(job,state)=>{job.state=state;job.events.push({state,ts_ms:Date.now()});};
  async function run(job, audio) {
    try {
      if(audio) {
        stage(job,'recognizing');
        if(!cfg.key) throw new Fault('speech_not_configured','尚未配置授权语音服务密钥；请配置后重试，或使用文字入口。');
        const form=new FormData(); form.append('model',cfg.asrModel); form.append('language','zh'); form.append('file',new Blob([audio],{type:'audio/wav'}),'recording.wav');
        const result=await (await remote(cfg.base+'/audio/transcriptions',{method:'POST',headers:{Authorization:'Bearer '+cfg.key},body:form})).json();
        if(typeof result.text!=='string'||!result.text.trim()||result.text.length>2000) throw new Fault('recognition_failed','没有识别出有效任务，请重说或输入文字。');
        job.text=result.text.trim(); stage(job,'recognized');
        // Recognition never triggers a side effect automatically: user reviews text first.
        stage(job,'awaiting_confirmation'); return;
      }
      stage(job,'executing');
      const result=await (await remote(cfg.week4+'/api/assistant/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:job.text,conversation_id:job.conversation_id})},60000)).json();
      if(!result.ok || !result.trace || typeof result.trace.answer?.text!=='string') throw new Fault('task_failed','任务服务返回异常，请查看第4周记录。');
      job.trace=result.trace; job.answer=result.trace.answer.text; stage(job,'task_completed');
      if(!cfg.key) {job.warning='未配置语音服务，文字结果已保留。';stage(job,'text_only');return;}
      stage(job,'synthesizing');
      const r=await remote(cfg.base+'/audio/speech',{method:'POST',headers:{Authorization:'Bearer '+cfg.key,'content-type':'application/json'},body:JSON.stringify({model:cfg.ttsModel,voice:cfg.voice,input:job.answer,response_format:'mp3'})});
      const bytes=Buffer.from(await r.arrayBuffer());
      if(!bytes.length || bytes.length>8*1024*1024 || !(r.headers.get('content-type')||'').startsWith('audio/')) throw new Fault('synthesis_failed','语音合成没有返回有效音频；文字结果已保留。');
      job.audio=bytes; stage(job,'ready');
    } catch(e) {job.error={code:e instanceof Fault?e.code:'invalid_service_response',message:e instanceof Fault?e.message:'服务返回无法解析的结果；文字入口仍可用。'};stage(job,'failed');}
  }
  function publicJob(j) {const {audio,...rest}=j;return {...rest,audio_url:audio?'/api/jobs/'+j.id+'/audio':null};}
  const server=http.createServer(async(req,res)=>{
    try {
      const u=new URL(req.url,'http://localhost'); const p=u.pathname;
      if(req.method==='GET' && p==='/') {res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'public/index.html')));}
      if(req.method==='GET' && p==='/api/config') return send(res,200,{speech_configured:!!cfg.key,asr_model:cfg.asrModel,tts_model:cfg.ttsModel,recording:'16kHz mono PCM16 WAV',playback:'computer browser',retention:'仅内存，最多64条，30分钟过期；不落盘'});
      for(const [id,j] of jobs) if(Date.now()-j.created_ms>1800000 && !['executing','recognizing','synthesizing'].includes(j.state)) jobs.delete(id);
      if(req.method==='GET' && p==='/api/jobs') return send(res,200,{jobs:[...jobs.values()].map(publicJob)});
      const m=p.match(/^\/api\/jobs\/([a-f0-9-]+)(\/audio|\/confirm)?$/);
      if(m) {
        const j=jobs.get(m[1]);if(!j)return send(res,404,{error:'任务不存在或已过期'});
        if(req.method==='GET'&&!m[2])return send(res,200,publicJob(j));
        if(req.method==='GET'&&m[2]==='/audio'&&j.audio){res.writeHead(200,{'content-type':'audio/mpeg','cache-control':'no-store'});return res.end(j.audio);}
        if(req.method==='POST'&&m[2]==='/confirm') {
          if(j.state!=='awaiting_confirmation')return send(res,409,{error:'任务已确认或尚未识别完成，禁止重复提交'});
          // Set synchronously, so duplicate confirmation cannot dispatch twice.
          stage(j,'confirmed'); void run(j); return send(res,202,publicJob(j));
        }
      }
      if(req.method==='POST' && ['/api/voice','/api/text'].includes(p)) {
        if(jobs.size>=64)return send(res,429,{error:'任务队列已满，等待记录过期或重启服务清空。'});
        let audio,text,info;
        if(p==='/api/voice') {if(!(req.headers['content-type']||'').startsWith('audio/wav'))throw new Fault('audio_format','只接受 audio/wav');audio=await body(req,MAX+4096);info=wavInfo(audio);}
        else {const data=JSON.parse((await body(req,8192)).toString());text=data.text;if(typeof text!=='string'||!text.trim()||text.length>2000)throw new Fault('invalid_text','请输入1到2000字的任务。');text=text.trim();}
        const j={id:randomUUID(),conversation_id:randomUUID(),created_ms:Date.now(),source:p==='/api/voice'?(u.searchParams.get('source')==='esp32-s3-eye'?'esp32-s3-eye (client-declared)':'browser microphone (client-declared)'):'text',text,format:info,state:'queued',events:[]};
        jobs.set(j.id,j); void run(j,audio);return send(res,202,publicJob(j));
      }
      send(res,404,{error:'not_found'});
    }catch(e){send(res,e.code==='too_large'?413:400,{error:e.code||'bad_request',message:e instanceof Fault?e.message:'请求格式不正确'});}
  });
  server.requestTimeout=15000;
  return server;
}
if(require.main===module)createApp().listen(Number(process.env.PORT||3003),process.env.HOST||'127.0.0.1',()=>console.log('Week5 voice: http://127.0.0.1:'+(process.env.PORT||3003)));
module.exports={createApp,wavInfo};
