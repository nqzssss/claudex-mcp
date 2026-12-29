import { serverName, version } from './store.mjs';
import { objects } from './jsonl.mjs';

// The generic ACP client and Antigravity share transport and refusal policy.
// Only Antigravity relies on overlapping prompts and its own output schema.
export function connection(p,{update,permission,response,agent='ACP'}) {
  const pending = new Map();
  let next = 0, closed;
  const send = msg=>p.send({jsonrpc:'2.0',...msg});
  function fail(error) {
    closed = error;
    for (const finish of pending.values()) finish({error});
    pending.clear();
  }
  p.closed.then(({code})=>fail(Error(p.stream && code!==0 ? 'TCP worker connection failed' : agent+' stopped')));
  function call(method,params,timeout=30000) {
    if (closed) return Promise.reject(closed);
    return new Promise((resolve,reject)=>{
      const id = ++next;
      const deadline = method==='session/prompt' ? null : setTimeout(()=>{
        pending.delete(id);
        reject(Error(agent+' '+method+' timed out'));
      },timeout);
      pending.set(id,msg=>{
        clearTimeout(deadline);
        if (msg.error) {
          if (msg.error instanceof Error) return reject(msg.error);
          const reason = msg.error.code===-32000 ? ' requires sign-in' : ' failed';
          reject(Error(agent+' '+method+reason));
        } else resolve(msg.result);
      });
      send({id,method,params});
    });
  }
  objects(p,msg=>{
    if (msg.id != null && msg.method) {
      if (msg.method==='session/request_permission') {
        permission?.(msg.params);
        send({id:msg.id,result:{outcome:{outcome:'cancelled'}}});
      } else send({id:msg.id,error:{code:-32601,message:'Unsupported ACP client operation'}});
    } else if (msg.id != null) {
      response?.(msg.id);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    } else if (msg.method==='session/update') update(msg.params);
  },fail);
  async function close() {
    if (p.stream) p.stop();
    else p.child.stdin.end();
    const timer=setTimeout(p.stop,1200);
    await p.closed;
    clearTimeout(timer);
  }
  return {call,close,get lastId(){return next;},cancel:async sessionId=>send({method:'session/cancel',params:{sessionId}})};
}

// ACP v1 prefers configOptions. Each change can replace the whole list,
// including the effort levels available for the newly selected model.
async function configure(call,sessionId,session,s,row) {
  let options=session.configOptions || [];
  const option = category=>options.find(o=>o.type==='select' && (o.category || o.id)===category);
  const mode=s.access==='read' ? row.read_mode : row.workspace_mode;
  const model=s.model==='default' ? s.confirmed_model : s.model;
  const pinned=new Map();
  for (const [category,value] of [['mode',mode],['model',model],['thought_level',s.effort]]) {
    if (!value) continue;
    const entry=option(category);
    if (entry) {
      pinned.set(category,value);
      if (entry.currentValue===value) continue;
      const offered=entry.options?.flatMap(o=>o.options || [o]);
      if (!offered?.some(o=>o.value===value)) throw Error('Unavailable ACP '+category);
      const result=await call('session/set_config_option',{sessionId,configId:entry.id,value});
      options=result?.configOptions || [];
      // Changing the model or effort can also reset a previously selected
      // permission mode. Refuse to send the prompt if any choice changed.
      for (const [key,expected] of pinned) {
        if (option(key)?.currentValue!==expected) throw Error('ACP did not retain the requested '+key);
      }
    } else if (category==='mode' && session.modes) {
      if (session.modes.currentModeId!==value) {
        if (!session.modes.availableModes?.some(m=>m.id===value)) throw Error('Unavailable ACP mode');
        await call('session/set_mode',{sessionId,modeId:value});
      }
    } else if (category==='model' && session.models) {
      if (session.models.currentModelId!==value) {
        if (!session.models.availableModels?.some(m=>m.modelId===value)) throw Error('Unavailable ACP model');
        await call('session/set_model',{sessionId,modelId:value});
      }
    } else throw Error('ACP agent does not offer '+category+' selection');
  }
  const selected=option('model');
  const ids=selected?.options?.flatMap(o=>o.options || [o]).map(o=>o.value) ||
    session.models?.availableModels?.map(m=>m.modelId) || [];
  return {model:model || selected?.currentValue || session.models?.currentModelId,ids};
}

export async function acp(ctx,p,prompt,row,onModels) {
  const s=ctx.state;
  let sessionId, active=false, canClose=false, text='';
  const rpc=connection(p,{
    update(params) {
      // session/load replays old prompts, answers and tool calls.
      if (!active || params?.sessionId!==sessionId) return;
      const u=params.update;
      if (u?.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') {
        if (typeof u.content.text!=='string' || text.length+u.content.text.length>8_000_000) throw Error('Invalid ACP text');
        text+=u.content.text;
      }
      if (u?.sessionUpdate==='tool_call') {
        text='';
        ctx.progress(u.title);
      }
    },
    permission:()=>{if (active) ctx.progress('Declined an ACP permission request');}
  });
  try {
    const init=await rpc.call('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:serverName,version}});
    if (init?.protocolVersion!==1) throw Error('Expected ACP version 1');
    const caps=init.agentCapabilities;
    const resume=caps?.sessionCapabilities?.resume ? 'session/resume' : caps?.loadSession ? 'session/load' : null;
    if (s.session && !resume) throw Error('ACP agent no longer supports resuming sessions');
    const base={cwd:row.remote_cwd || s.cwd,mcpServers:[]};
    const session=s.session ? await rpc.call(resume,{...base,sessionId:s.session}) : await rpc.call('session/new',base);
    sessionId=session?.sessionId ?? s.session;
    if (!session || typeof sessionId!=='string' || !sessionId.trim() || sessionId.length>1024 ||
        (s.session && sessionId!==s.session)) throw Error('Invalid ACP session');
    canClose=!!caps?.sessionCapabilities?.close;
    const {model,ids}=await configure(rpc.call,sessionId,session,s,row);
    if (model!==undefined && typeof model!=='string') throw Error('Invalid ACP model ID');
    onModels(ids);
    ctx.started(sessionId,model,s.effort,!!resume);
    ctx.live(null,()=>rpc.cancel(sessionId));
    active=true;
    const result=await rpc.call('session/prompt',{sessionId,prompt:[{type:'text',text:prompt}]});
    active=false;
    if (result?.stopReason!=='end_turn' || !text.trim()) throw Error('ACP worker did not complete successfully');
    return {kind:'final',text};
  } finally {
    active=false;
    ctx.live(null,null);
    if (canClose) await rpc.call('session/close',{sessionId},1500).catch(()=>{});
    await rpc.close();
  }
}
