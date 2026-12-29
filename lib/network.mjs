import { createConnection, isIP } from 'node:net';
import { request } from 'node:http';
import { path, read, runDir } from './store.mjs';

// Only the local registration selects the destination. Never interpret a
// target, a model ID or an HTTP redirect as a new address.
export function parseAddress(address) {
  const match=typeof address==='string' && address.trim().match(/^(?:\[([\da-f:.]+)\]|([\d.]+|localhost)):(\d{1,5})$/i);
  if (!match) return;
  const host=match[1] || (match[2].toLowerCase()==='localhost' ? '127.0.0.1' : match[2]);
  const port=Number(match[3]);
  if (isIP(host)===(match[1] ? 6 : 4) && port>0 && port<=65535) return {host,port};
}

export function connectWorker(address) {
  const stream=createConnection(address);
  const timer=setTimeout(()=>stream.destroy(Error('Connect timeout')),10000);
  stream.once('connect',()=>clearTimeout(timer));
  let failed=false;
  stream.on('error',()=>{failed=true;});
  const closed=new Promise(resolve=>stream.once('close',()=>{
    clearTimeout(timer);
    resolve({code:failed ? -1 : 0});
  }));
  return {stream,closed,stop:()=>stream.destroy(),send:data=>stream.write(JSON.stringify(data)+'\n')};
}

// Connect directly once. Never send credentials, follow redirects or include
// a server's error body in the run journal.
function api(address,route,signal,body) {
  const payload=body && JSON.stringify(body);
  if (payload && Buffer.byteLength(payload)>8_000_000) throw Error('Conversation too large. Start a new run');
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error('Could not reach the model server. Check its address and API'));
    const req=request({...address,path:'/v1/'+route,agent:false,signal,method:payload ? 'POST' : 'GET',
      headers:payload ? {'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)} : {}
    },res=>{
      res.on('error',fail);
      if (res.statusCode!==200) {
        reject(Error('Model server returned HTTP '+res.statusCode));
        res.destroy();
        return;
      }
      let text='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{
        text+=chunk;
        if (text.length>8_000_000) {
          reject(Error('Model server response too large'));
          res.destroy();
        }
      });
      res.on('end',()=>{
        try { resolve(JSON.parse(text)); }
        catch { reject(Error('Invalid JSON from model server')); }
      });
    });
    req.on('error',fail);
    req.on('socket',socket=>{
      const timer=setTimeout(()=>req.destroy(Error('Connect timeout')),10000);
      socket.once('connect',()=>clearTimeout(timer));
      socket.once('close',()=>clearTimeout(timer));
    });
    req.end(payload);
  });
}

export const listModels=address=>api(address,'models',AbortSignal.timeout(12000));

function label(value) {
  if (typeof value==='string' && value.length<=256 && !/[\x00-\x1f\x7f]/.test(value)) return value.trim() || undefined;
}

// Chat completions have no session handle. Replay this run's completed turns
// only, after the worker has revalidated the registration for the next turn.
export async function chat(ctx,address,prompt) {
  const s=ctx.state, messages=[];
  let size=0;
  for (let turn=1;turn<s.turn;turn++) {
    const prior=read(path.join(runDir(s.run_id),'turn-'+turn+'.json'));
    if (typeof prior.prompt!=='string' || typeof prior.text!=='string') throw Error('Missing conversation history');
    size+=prior.prompt.length+prior.text.length;
    if (size>8_000_000) throw Error('Conversation too large. Start a new run');
    messages.push({role:'user',content:prior.prompt},{role:'assistant',content:prior.text});
  }
  messages.push({role:'user',content:prompt});
  const controller=new AbortController();
  ctx.process({stop:()=>controller.abort()});
  const data=await api(address,'chat/completions',controller.signal,{model:s.model,messages,stream:false});
  const choice=data?.choices?.[0], text=choice?.message?.content;
  if (data?.error || typeof text!=='string' || !text.trim() ||
      (choice.finish_reason!=null && choice.finish_reason!=='stop')) throw Error('No complete model server answer');
  // A router may expand a requested alias. Preserve the alias for requests
  // and report the resolved identity separately, as with a default ACP model.
  const model=label(data.model?.id ?? data.model ?? data.model_id);
  const provider=label(data.provider?.name ?? data.provider ?? data.provider_name);
  ctx.started(s.run_id,model);
  return {kind:'final',text,provider};
}
