import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { fs, path, read, write, dir, randomUUID, version } from './store.mjs';
import { launch, lines, codexSession } from './process.mjs';
import { claudeAccount, codexAccount } from './catalog.mjs';
import { observe, codexLimits, claudeLimits } from './quota.mjs';

const server = fileURLToPath(new URL('../bin/promptskiff-mcp.mjs',import.meta.url));
const schema = {
  type:'object', additionalProperties:false, required:['kind','text'],
  properties:{kind:{type:'string',enum:['final','question','message']},text:{type:'string'}}
};
function unpack(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw Error('Provider did not return a structured answer'); }
  }
  if (!schema.properties.kind.enum.includes(value?.kind) || typeof value.text !== 'string' || !value.text.trim()) {
    throw Error('Invalid structured worker answer');
  }
  return {kind:value.kind,text:value.text};
}
function channel(ctx) {
  return { command:process.execPath, args:[server], env:ctx.env };
}
function instruction(ctx) {
  return 'You are a delegated coding worker. Answer the parent directly. ' +
    'Return JSON with kind "final" and text containing your complete answer. ' +
    'If essential information is missing return kind "question" and text containing the question. ' +
    'For an update that needs a reply return kind "message". Do not start subagents. ' +
    (ctx.state.provider !== 'agy' ? 'For an optional progress note while working, use claudex message. ' : '') +
    (ctx.state.access === 'read' ? 'Read only. Do not change files. ' : 'Edit only inside the workspace. ');
}

function claudeInput(text,uuid=randomUUID()) {
  return {type:'user',uuid,message:{role:'user',content:text}};
}

// A replay with our UUID means Claude has read this particular correction.
// A stdin write alone is insufficient. Claude can finish a StructuredOutput
// call before reading a queued correction and emit a now-obsolete result.
async function claude(ctx, prompt) {
  const s = ctx.state;
  if (await claudeAccount() !== s.account) throw Error('Claude account changed');
  const tools = ['Read','Glob','Grep','StructuredOutput'];
  if (s.access === 'workspace') tools.push('Edit','Write');
  const args = ['--print','--restricted','--verbose','--input-format','stream-json','--output-format','stream-json',
    '--replay-user-messages','--model',s.model,'--permission-mode','dontAsk','--tools',tools.join(','),
    '--allowedTools',[...tools,'mcp__claudex__message'].join(','),
    '--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers:{claudex:channel(ctx)}}),
    '--append-system-prompt',instruction(ctx),'--json-schema',JSON.stringify(schema)];
  if (s.session) args.push('--resume',s.session);
  if (s.effort) args.push('--effort',s.effort);
  if (s.flags.max_turns) args.push('--max-turns',String(s.flags.max_turns));
  // An exported CLAUDE_CODE_EFFORT_LEVEL takes precedence over --effort.
  const env = {...ctx.cliEnv,...(s.effort ? {CLAUDE_CODE_EFFORT_LEVEL:s.effort} : {})};
  const p = launch('claude',args,{cwd:s.cwd,executable:s.executable,env});
  ctx.process(p);
  let result, failure, pending, ended=false;
  function steer(text) {
    return new Promise((resolve,reject)=>{
      const uuid = randomUUID();
      pending = {uuid,resolve,reject};
      p.send(claudeInput(text,uuid));
    });
  }
  lines(p,msg=>{
    if (ended) return;
    if (msg.type === 'system' && msg.subtype === 'init') {
      ctx.started(msg.session_id,msg.model);
      ctx.live(steer,null);
    }
    if (msg.type === 'rate_limit_event') ctx.background(observe('claude',claudeLimits(msg.rate_limit_info),'event',s.account).catch(()=>{}));
    if (msg.type === 'assistant' && msg.message?.model && msg.message.model !== '<synthetic>') ctx.confirm(msg.message.model);
    if (pending && msg.type === 'user' && msg.isReplay && msg.uuid === pending.uuid) {
      pending.resolve();
      pending = null;
    }
    if (msg.type !== 'result') return;
    if (msg.is_error || msg.subtype !== 'success') failure = msg.errors?.join(' ') || msg.result || msg.subtype;
    else if (pending) return;
    else result = msg.structured_output ?? msg.result;
    ended=true;
    ctx.live(null,null);
    p.child.stdin.end();
    // The answer is complete. Allow time to save the session, then move on.
    const timer=setTimeout(p.stop,5000);
    p.closed.then(()=>clearTimeout(timer));
  });
  p.send(claudeInput(prompt));
  const end = await p.closed;
  ctx.live(null,null);
  pending?.reject(Error('Claude exited before acknowledging the correction'));
  if (failure || !result) throw Error(failure || end.error || 'Claude exited without a result');
  return unpack(result);
}

// Print mode processes one complete turn per input line, even with the
// interactive queue preference set to send immediately. ACP routes a second
// session/prompt into the running turn and returns the earlier RPC first.
async function agy(ctx,prompt) {
  const s = ctx.state;
  const root = path.join(os.homedir(),'.gemini','antigravity-cli');
  const permissions = read(path.join(root,'settings.json'),{}).permissions || {};
  const deny = [...(permissions.deny || []),'command(*)','unsandboxed(*)','mcp(*)','read_url(*)','execute_url(*)'];
  if (s.access === 'read') deny.push('write_file(*)');

  // ACP has no per-session --settings flag. Use its private CLI settings
  // directory and keep the normal subscription and conversation store. Never
  // edit the user's settings, even briefly, or inherit automatic approvals.
  dir(root);
  // A killed worker cannot remove its profile. No run lasts a day.
  for (const name of fs.readdirSync(root)) {
    if (!/^claudex-[A-Za-z0-9]{6}$/.test(name)) continue;
    const old = path.join(root,name);
    try { if (Date.now()-fs.statSync(old).mtimeMs > 86400000) fs.rmSync(old,{recursive:true,force:true}); } catch {}
  }
  const profile = fs.mkdtempSync(path.join(root,'claudex-'));
  try {
    write(path.join(profile,'settings.json'),{permissions:{deny,ask:permissions.ask || []},
      toolPermission:'request-review',queuedMessages:'send-immediately'});
    const args = ['acp','--stdio','--sandbox','--cli_dir_name',path.basename(profile)];
    const p = launch('agy',args,{cwd:s.cwd,executable:s.executable,env:ctx.cliEnv});
    ctx.process(p);
    return await agySession(ctx,p,prompt);
  } finally { fs.rmSync(profile,{recursive:true,force:true}); }
}

async function agySession(ctx,p,prompt) {
  const s=ctx.state;
  const pending = new Map();
  const superseded = new Set();
  let next=0, sessionId, latest, promptId, refused, reminders=0, output='', timedOut=false;
  const send = msg=>p.send({jsonrpc:'2.0',...msg});
  const timer = setTimeout(()=>{timedOut=true; p.stop();},(s.flags.timeout_seconds || 3600)*1000);
  function call(method,params) {
    return new Promise((resolve,reject)=>{
      const id=++next;
      const deadline = method==='session/prompt' ? null : setTimeout(()=>{
        pending.delete(id);
        reject(Error('Antigravity '+method+' timed out'));
      },30000);
      pending.set(id,msg=>{
        clearTimeout(deadline);
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result);
      });
      send({id,method,params});
    });
  }
  p.closed.then(end=>{
    const error={message:timedOut ? 'Antigravity timed out' : end.error || 'Antigravity ACP stopped'};
    for (const resolve of pending.values()) resolve({error});
    pending.clear();
  });
  lines(p,msg=>{
    if (msg.id != null && msg.method) {
      // Only the native, restricted file mode can grant an edit. A request
      // for an extra permission never gets approved by the parent process.
      if (msg.method==='session/request_permission') refused = msg.params?.toolCall?.title || 'an action';
      const reply = msg.method==='session/request_permission' ? {result:{outcome:{outcome:'cancelled'}}} :
        {error:{code:-32601,message:'Unsupported ACP client operation'}};
      send({id:msg.id,...reply});
    } else if (msg.id != null) {
      // Text up to this point belongs to the request a correction replaced.
      if (superseded.delete(msg.id)) output='';
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    } else if (msg.method==='session/update' && sessionId && msg.params?.sessionId===sessionId) {
      const u=msg.params.update;
      if (u.sessionUpdate==='tool_call') output='';
      if (u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') output+=u.content.text;
    }
  });
  function submit(text) {
    output='';
    const content = instruction(ctx)+'Use a single JSON object with exactly two string fields, kind and text. '+
      'No Markdown around the JSON. You may use file tools only.\n\nParent request:\n'+text;
    // Convert each error to a value immediately so simultaneous failures
    // (for example a cancellation with a steer pending) cannot go unhandled.
    latest = call('session/prompt',{sessionId,prompt:[{type:'text',text:content}]}).catch(error=>({error}));
    if (promptId) superseded.add(promptId);
    promptId = next;
  }
  try {
    const init=await call('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'claudex_mcp',version}});
    if (init.protocolVersion!==1) throw Error('Unsupported Antigravity ACP version');
    const base={cwd:s.cwd,mcpServers:[]};
    const session=s.session ? await call('session/resume',{...base,sessionId:s.session}) : await call('session/new',base);
    sessionId=session.sessionId || s.session;
    if (!sessionId || (s.session && sessionId!==s.session)) throw Error('Invalid Antigravity conversation');
    if (!session.models?.availableModels?.some(m=>m.modelId===s.model)) throw Error('Antigravity model unavailable in ACP');
    await call('session/set_model',{sessionId,modelId:s.model});
    const modeId=s.access==='read'?'default':'accept-edits';
    if (session.modes?.currentModeId!==modeId) await call('session/set_mode',{sessionId,modeId});
    ctx.started(sessionId,s.model);
    submit(prompt);
    ctx.live(async text=>{
      const previous=latest;
      submit(text);
      const ack=await previous;
      if (ack.error) throw ack.error;
    },async ()=>send({method:'session/cancel',params:{sessionId}}));
    while (true) {
      const current=latest;
      const response=await current;
      if (response.error) throw response.error;
      if (current!==latest) continue;
      if (response.stopReason!=='end_turn') throw Error('Antigravity stopped: '+response.stopReason);
      // Antigravity ends the turn without an answer when an action is refused.
      if (refused && !output.trim()) {
        if (reminders++ === 3) throw Error('Antigravity gave no answer after a refused action: '+refused);
        submit('This action is not permitted: '+refused+'. Do not try it again. Continue without it, then answer '+
          'the original request and say what you could not do.');
        refused = null;
        continue;
      }
      const raw=output.trim();
      const fence=raw.match(/^```(?:json)?\s*([\s\S]+?)\s*```$/i);
      return unpack(fence ? fence[1] : raw);
    }
  } finally {
    clearTimeout(timer);
    ctx.live(null,null);
    p.child.stdin.end();
    const shutdown=setTimeout(p.stop,1200);
    await p.closed;
    clearTimeout(shutdown);
  }
}

async function codex(ctx, prompt) {
  const s = ctx.state;
  let finish, thread, turn;
  const completed = new Promise(resolve => { finish = resolve; });
  const messages = new Map();
  function notify(method, data) {
    if (method === 'account/rateLimits/updated') {
      ctx.background(observe('codex',codexLimits(data),'event',s.account).catch(()=>{}));
    }
    if (!thread || data.threadId !== thread) return;
    if (method === 'item/completed' && data.item?.type === 'agentMessage') {
      if (data.item.phase !== 'commentary') messages.set(data.turnId,data.item.text);
    }
    if (method === 'turn/completed') finish(data.turn);
  }
  return codexSession({cwd:s.cwd,executable:s.executable,env:ctx.cliEnv,process:ctx.process,notify,rpcTimeout:30000},async (call,p) => {
    if (await codexAccount(call) !== s.account) throw Error('Codex account changed');
    const config = (await call('config/read',{includeLayers:false,cwd:s.cwd})).config;
    const servers = {};
    for (const [name,server] of Object.entries(config.mcp_servers || {})) {
      // Preserve the transport so the native config parser can validate it.
      servers[name] = {...(server.url ? {url:server.url} : {command:server.command}),enabled:false,required:false};
    }
    servers.claudex = {...channel(ctx),enabled:true,default_tools_approval_mode:'approve'};
    const sandbox = s.access === 'read' ? 'read-only' : 'workspace-write';
    const params = {
      cwd:s.cwd,model:s.model,modelProvider:'openai',approvalPolicy:'never',sandbox,
      developerInstructions:instruction(ctx),
      config:{mcp_servers:servers,web_search:s.flags.web_search || 'disabled',
        ...(s.effort ? {model_reasoning_effort:s.effort} : {})}
    };
    const start = s.session ? await call('thread/resume',{...params,threadId:s.session,excludeTurns:true}) :
      await call('thread/start',params);
    if (start.sandbox?.type !== (s.access === 'read' ? 'readOnly' : 'workspaceWrite') ||
        fs.realpathSync(start.cwd) !== s.cwd || start.modelProvider !== 'openai') {
      throw Error('Codex could not enforce the requested workspace, provider or access mode');
    }
    thread = start.thread.id;
    ctx.started(thread,start.model,start.reasoningEffort);
    const input = text => [{type:'text',text,text_elements:[]}];
    const response = await call('turn/start',{threadId:thread,input:input(prompt),
      outputSchema:schema,model:s.model,effort:s.effort});
    turn = response.turn.id;
    const interrupt = () => call('turn/interrupt',{threadId:thread,turnId:turn});
    ctx.live(async text => {
      try { await call('turn/steer',{threadId:thread,expectedTurnId:turn,input:input(text)}); }
      catch (e) {
        // An explicit refusal means the turn is ending and the message was not
        // delivered. Leave it queued for the next turn. A timeout is unknown.
        if (e.code != null) ctx.live(null,interrupt);
        throw e;
      }
    },interrupt);
    const result = await Promise.race([completed,p.closed.then(end => {
      // Keep the CLI's own error. An open correction must not mask it.
      ctx.live(null,null);
      return {error:{message:end.error || 'Codex stopped during the turn'}};
    })]);
    ctx.live(null,null);
    if (result?.id !== turn || result?.status !== 'completed') throw Error(result?.error?.message || 'Codex turn interrupted');
    return unpack(messages.get(turn));
  });
}
export const adapters = {claude,codex,agy};
