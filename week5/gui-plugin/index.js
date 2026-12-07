import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {createApp}=require('./service.cjs');
export const inject=['webServer','connection'];
export function apply(ctx){
  // Reuse the course service inside the current host; no extra listening socket.
  const app=createApp();
  const handle=app.listeners('request')[0];
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/week5/',handler:async(req,res)=>{
    const origin='http://'+req.headers.host;
    const request=new Request(origin+req.url,{headers:req.headers});
    if(!ctx.connection.authorizeIndex(request,res))return;
    if(req.method==='POST' && req.headers.origin && req.headers.origin!==origin){res.writeHead(403);res.end('Origin not allowed');return;}
    req.url=req.url.slice('/week5'.length);
    await handle(req,res);
  }}),'week5: authenticated voice page and API');
}
