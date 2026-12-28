import { fileURLToPath } from 'node:url';
import { fs, home } from './store.mjs';
import { launch, lines, codexSession } from './process.mjs';
import { claudeAccount, codexAccount } from './catalog.mjs';
import { observe, codexLimits, claudeLimits } from './quota.mjs';

const server = fileURLToPath(new URL('../bin/claudex-mcp.mjs',import.meta.url));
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

async function stream(ctx, args, input, onEvent) {
  const {provider,cwd,executable} = ctx.state;
  const p = launch(provider,args,{cwd,executable,env:ctx.env});
  ctx.process(p);
  let result, failure;
  lines(p,msg => {
    try { result = onEvent(msg) ?? result; }
    catch (e) { failure = e; p.stop(); }
  });
  p.child.stdin.end(JSON.stringify(input)+'\n');
  const end = await p.closed;
  if (failure) throw failure;
  if (end.code !== 0 || !result) throw Error(end.error || provider + ' exited without a result (' + end.code + ')');
  return unpack(result);
}
async function claude(ctx, prompt) {
  const s = ctx.state;
  if (await claudeAccount() !== s.account) throw Error('Claude account changed');
  const tools = ['Read','Glob','Grep','StructuredOutput'];
  if (s.access === 'workspace') tools.push('Edit','Write');
  const args = ['--print','--restricted','--verbose','--input-format','stream-json','--output-format','stream-json',
    '--model',s.model,'--permission-mode','dontAsk','--tools',tools.join(','),
    '--allowedTools',[...tools,'mcp__claudex__message'].join(','),
    '--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers:{claudex:channel(ctx)}}),
    '--append-system-prompt',instruction(ctx),'--json-schema',JSON.stringify(schema)];
  if (s.session) args.push('--resume',s.session);
  if (s.effort) args.push('--effort',s.effort);
  if (s.flags.max_turns) args.push('--max-turns',String(s.flags.max_turns));
  return stream(ctx,args,{type:'user',message:{role:'user',content:prompt}}, msg=>{
    if (msg.type === 'system' && msg.subtype === 'init') ctx.started(msg.session_id,msg.model);
    if (msg.type === 'rate_limit_event') ctx.background(observe('claude',claudeLimits(msg.rate_limit_info),'event',s.account));
    if (msg.type === 'assistant' && msg.message?.model && msg.message.model !== '<synthetic>') ctx.confirm(msg.message.model);
    if (msg.type !== 'result') return;
    if (msg.is_error || msg.subtype !== 'success') throw Error(msg.errors?.join(' ') || msg.result || msg.subtype);
    return msg.structured_output ?? msg.result;
  });
}
async function agy(ctx,prompt) {
  const s = ctx.state;
  const deny = ['command(*)','unsandboxed(*)','mcp(*)','read_url(*)','execute_url(*)'];
  if (s.access === 'read') deny.push('write_file(*)');
  const args = ['--no-server','--input-format','stream-json','--output-format','stream-json',
    '--model',s.model,'--disable-slash-commands','--json-schema',JSON.stringify(schema),
    '--settings',JSON.stringify({permissions:{deny},toolPermission:'request-review'})];
  if (s.access === 'workspace') args.push('--mode','accept-edits');
  if (s.session) args.push('--conversation',s.session);
  if (s.flags.timeout_seconds) args.push('--print-timeout',s.flags.timeout_seconds+'s');
  const content = instruction(ctx) + '\n\nParent request:\n' + prompt;
  return stream(ctx,args,{event:'user',message:{content}},msg=>{
    if (msg.event === 'init') ctx.started(msg.conversation_id,msg.init?.model);
    if (msg.event !== 'result') return;
    const r = msg.result;
    if (r?.status !== 'SUCCESS') throw Error(r?.error || 'Antigravity turn failed');
    ctx.started(r.conversation_id);
    return r.structured_output ?? r.response;
  });
}

async function codex(ctx, prompt) {
  const s = ctx.state;
  let finish, thread, turn;
  const completed = new Promise(resolve => { finish = resolve; });
  const messages = new Map();
  function notify(method, data) {
    if (method === 'account/rateLimits/updated') {
      ctx.background(observe('codex',codexLimits(data),'event',s.account));
    }
    if (!thread || data.threadId !== thread) return;
    if (method === 'item/completed' && data.item?.type === 'agentMessage') {
      if (data.item.phase !== 'commentary') messages.set(data.turnId,data.item.text);
    }
    if (method === 'turn/completed') finish(data.turn);
  }
  return codexSession({cwd:s.cwd,executable:s.executable,env:ctx.env,process:ctx.process,notify,rpcTimeout:30000},async (call,p) => {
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
    ctx.live(async text => {
      await call('turn/steer',{threadId:thread,expectedTurnId:turn,input:input(text)});
    }, () => call('turn/interrupt',{threadId:thread,turnId:turn}));
    const result = await Promise.race([completed,p.closed.then(() => null)]);
    ctx.live(null,null);
    if (result?.id !== turn || result?.status !== 'completed') throw Error(result?.error?.message || 'Codex turn interrupted');
    return unpack(messages.get(turn));
  });
}
export const adapters = {claude,codex,agy};
