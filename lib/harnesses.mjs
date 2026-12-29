import { hash, home, locked, path, providers, read, root, write } from './store.mjs';
import { binary, capture, launch } from './process.mjs';
import { jsonl, jsonlKeys, validateJsonl } from './jsonl.mjs';
import { acp } from './acp.mjs';

// Only known CLIs and explicit local registrations may be launched. Never
// look up an arbitrary name supplied by an MCP caller on PATH.
const presets = {dsh:{},opencode:{}};
const nativeSession = name => Object.hasOwn(presets,name);
export function harnesses() {
  const rows = read(path.join(home,'harnesses.json'),{harnesses:{}})?.harnesses;
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw Error('Expected harnesses in harnesses.json');
  for (const name of Object.keys(rows)) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name) || providers.includes(name) || Object.hasOwn(Object.prototype,name)) {
      throw Error('Invalid or reserved name in harnesses.json');
    }
  }
  return {...presets,...rows};
}

// ACP model IDs are opaque JSON strings. Only IDs passed as CLI arguments
// need to be restricted to flag-safe identifiers.
const validId = (name,id,opaque) => typeof id==='string' && id.length+name.length<180 &&
  (opaque ? !!id.trim() && !/[\x00-\x1f\x7f]/.test(id) : /^\w[\w.:#@+-]*(\/[\w.:#@+-]+)*$/.test(id));
const namesValid = (name,models,opaque=false) => Array.isArray(models) && models.length &&
  new Set(models).size===models.length && models.every(id=>validId(name,id,opaque));
const validArgs = args=>Array.isArray(args) && args.every(a=>typeof a==='string' && !a.includes('\0'));
const modes = ['read','workspace'];
const catalog = path.join(home,'catalog.json');

function config(name,rows) {
  if (!Object.hasOwn(rows,name)) throw Error('Unknown provider or harness in harnesses.json');
  const row = rows[name];
  const invalid = (reason='check the field names and values') => {
    throw Error('Invalid settings for '+name+' in harnesses.json. '+reason);
  };
  if (!row || typeof row!=='object' || Array.isArray(row)) invalid();
  const native=nativeSession(name);
  const {protocol='text',enabled=true,efforts=[]}=row;
  const allowed=['enabled','path','models'];
  if (!native) {
    allowed.push('protocol','command','args','read_args','workspace_args','models_command','efforts');
    if (protocol==='acp') allowed.push('read_mode','workspace_mode');
    else allowed.push('model_args','effort_args');
    if (protocol==='jsonl') allowed.push(...jsonlKeys);
  }
  if (!['text','jsonl','acp'].includes(protocol) || Object.keys(row).some(k=>!allowed.includes(k)) ||
      typeof enabled!=='boolean' || (row.path!==undefined && (typeof row.path!=='string' || !path.isAbsolute(row.path))) ||
      (row.models!==undefined && !namesValid(name,row.models,protocol==='acp'))) invalid();
  if (row.command!==undefined && (row.path || typeof row.command!=='string' || !/^[\w][\w.-]*$/.test(row.command))) {
    invalid('Use a CLI name for command or an absolute path for path');
  }
  if (protocol==='jsonl') validateJsonl(row,invalid);
  if (protocol==='acp') {
    for (const id of [row.read_mode,row.workspace_mode]) {
      if (id!==undefined && (typeof id!=='string' || !id.trim())) invalid();
    }
  }
  for (const key of ['args','read_args','workspace_args','model_args','effort_args','resume_args','models_command']) {
    if (row[key]!==undefined && !validArgs(row[key])) invalid(key+' must be an array of strings');
  }
  if (row.models_command && (row.models || !row.models_command.length)) invalid('Choose models or models_command');
  if (row.efforts!==undefined && (!namesValid(name,efforts) || efforts.some(e=>e.includes('/')))) invalid();
  if (row.resume_args && !row.resume_args.includes('{session}')) invalid('Include {session} in resume_args');
  if (row.effort_args && !row.effort_args.includes('{effort}')) invalid('Include {effort} in effort_args');
  if (protocol!=='acp' && !!efforts.length!==!!row.effort_args) invalid('Pair efforts with effort_args');
  const access=modes.filter(mode=>native || row[mode+'_args'] || row[mode+'_mode']);
  if (!access.length && (row.args || protocol!=='text')) access.push('read');
  if (!access.length) invalid('Specify read_args or workspace_args');
  if (!native) for (const mode of access) {
    const args=baseArgs(row,mode);
    if (args.includes('{session}') || args.includes('{effort}')) invalid('Use resume_args or effort_args');
    if (protocol==='acp') {
      if (args.includes('{model}')) invalid('ACP selects the model through the session');
    } else if (!!(row.models || row.models_command)!==args.includes('{model}')) {
      invalid('Pair models or models_command with a {model} argument');
    }
  }
  const resumable=protocol==='acp' ? null : native || !!row.resume_args;
  const executable=binary(row.command || name,row);
  const result={row,protocol,access,efforts,executable,resumable};
  const auto=protocol==='acp' && !row.models && !row.models_command;
  if (!auto && !row.models_command) return {...result,models:row.models || [name==='dsh' ? 'deepseek-flash' : 'default']};
  const version=hash(JSON.stringify([executable,row]));
  const cached=read(catalog,{})[name];
  const models=cached?.version===version ? cached.models : [];
  const valid=namesValid(name,models,protocol==='acp');
  return {...result,version,models:valid ? models : auto ? ['default'] : []};
}

function baseArgs(row,access) {
  return [...(row.args || []),...(row[access+'_args'] || []),...(row.model_args || [])];
}

// The command is an argument list for the registered binary, never a shell
// command. Only validated IDs are cached. Diagnostics may contain credentials.
async function discover(provider,c) {
  let ids;
  try {
    const text=await capture(provider,c.row.models_command,'',12000,
      {executable:c.executable,env:{CLAUDEX_PARENT_ID:'catalog'}});
    const data=JSON.parse(text);
    const list=Array.isArray(data) ? data : data?.models ?? data?.data;
    ids=list.map(item=>typeof item==='string' ? item : item?.id);
    if (!namesValid(provider,ids,c.protocol==='acp')) throw Error();
  } catch { throw Error(provider+' models_command failed. Check the command and JSON model list'); }
  await saveModels(provider,c.version,ids);
  c.models=ids;
}

function saveModels(provider,version,models) {
  return locked(catalog,()=>{
    const entries=read(catalog,{});
    entries[provider]={version,models};
    write(catalog,entries);
  });
}

export async function harnessReport(provider,rows,include,refresh) {
  const c=config(provider,rows);
  const {executable,row,protocol,access,resumable,efforts}=c;
  let error;
  if (refresh && executable && row.models_command) {
    try { await discover(provider,c); } catch (e) { error=e.message; }
  }
  const models=executable ? c.models : [];
  return {provider,installed:!!executable,subscription:executable ? 'managed by harness' : 'unavailable',
    quota:[],quota_source:'managed by harness',model_count:models.length,models_stale:!!error || !!(executable && !models.length),
    access,resumable,error,protocol:nativeSession(provider) ? 'jsonl' : protocol,
    ...(include && {models:models.map(id=>({id,aliases:[],efforts})),flags:[],aliases:{}})};
}

function argumentsFor(provider,model,access,row,effort,session) {
  const edit = access === 'workspace';
  if (provider === 'dsh') {
    return ['headless','--patch',path.join(root,'lib','dsh-login.yml'),'--json',
      '--permission-mode',edit ? 'workspace-write' : 'read-only','--approval-policy','never',
      ...(session ? ['--session-id',session] : []),'-'];
  }
  if (provider === 'opencode') {
    return ['run','--standalone','--format','json','--agent',edit ? 'build' : 'plan',
      ...(model === 'default' ? [] : ['--model',model]),...(session ? ['--session',session] : [])];
  }
  const args=baseArgs(row,access).map(arg=>arg==='{model}' ? model : arg);
  if (effort && row.effort_args) args.push(...row.effort_args.map(a=>a==='{effort}' ? effort : a));
  if (session && row.resume_args) args.push(...row.resume_args.map(a=>a==='{session}' ? session : a));
  return args;
}

function signature(c,args) {
  // Plain text and the two built-in CLIs keep their original fingerprints.
  return hash(JSON.stringify(c.protocol==='text' ? args : [args,c.row]));
}

export async function resolveHarness(target,access) {
  const [provider,...parts] = target.split('/');
  const c=config(provider,harnesses());
  const {row,executable,resumable,efforts}=c;
  if (!executable) throw Error(provider+' is disabled or not installed');
  if (!c.access.includes(access)) throw Error(provider+' does not support '+access+' access');
  if (row.models_command && !c.models.length) await discover(provider,c);
  let model=parts.length ? parts.join('/') : c.models[0], effort;
  if (!c.models.includes(model) && parts.length>1 && efforts.includes(parts.at(-1))) {
    effort=parts.pop();
    model=parts.join('/');
  }
  if (!c.models.includes(model)) throw Error('Choose a configured model for '+provider+': '+c.models.join(', '));
  const args=argumentsFor(provider,model,access,row,effort);
  return {provider,model,effort,executable,harness:signature(c,args),resumable};
}

// Recheck the selected executable and arguments on launch and every resume.
export function harnessArgs(s) {
  const c=config(s.provider,harnesses());
  const {row,models,executable,protocol}=c;
  const args=argumentsFor(s.provider,s.model,s.access,row,s.effort);
  if (!executable || !models.includes(s.model) || !c.access.includes(s.access) ||
      JSON.stringify(executable)!==JSON.stringify(s.executable) || signature(c,args)!==s.harness) {
    throw Error('The saved harness changed');
  }
  return {row,protocol,version:c.version,args:s.session ? argumentsFor(s.provider,s.model,s.access,row,s.effort,s.session) : args};
}

export async function runHarness(ctx,prompt,{row,protocol,args,version}) {
  const s = ctx.state;
  const env = s.provider === 'dsh' ? {...ctx.cliEnv,PROMPTSKIFF_DSH_MODEL:s.model} : ctx.cliEnv;
  const p = launch(s.provider,args,{cwd:s.cwd,executable:s.executable,env});
  ctx.process(p);
  if (protocol==='acp') return acp(ctx,p,prompt,row,ids=>{
    if (row.models || row.models_command) return;
    const models=[...new Set(['default',...ids.filter(id=>validId(s.provider,id,true))])];
    ctx.background(saveModels(s.provider,version,models).catch(()=>{}));
  });
  if (protocol==='jsonl') return jsonl(ctx,p,prompt,row);
  p.child.stdin.end(prompt);
  let output = '';
  p.child.stdout.setEncoding('utf8');
  p.child.stdout.on('data',chunk=>{
    if (output.length > 8_000_000) return;
    output += chunk;
    if (output.length > 8_000_000) p.stop();
  });
  const {code,error} = await p.closed;
  if (output.length > 8_000_000) throw Error('Harness output too large');
  if (code !== 0 && s.provider === 'dsh' && error?.includes('ACCOUNT_SIGN_IN_REQUIRED')) {
    throw Error('Sign in to the DeepSeek account in DSH and check DSH_HOME');
  }
  if (code !== 0) throw Error(s.provider+' failed. Check its login, model and unattended mode');
  const text = s.resumable ? sessionAnswer(ctx,output) : output.trim();
  if (typeof text !== 'string' || !text.trim()) throw Error('No completed harness answer');
  return {kind:'final',text};
}

// Ignore reasoning, tool output and intermediate answers. A clean process
// exit alone cannot distinguish a completed turn from a truncated stream.
function sessionAnswer(ctx,output) {
  const dsh = ctx.state.provider === 'dsh';
  let session, completed = false, text = '';
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { throw Error('Invalid harness event'); }
    if (!event || event.type === 'error') throw Error('Harness reported a failed turn');
    const id = dsh ? event.sessionId : event.sessionID;
    if (id !== undefined) {
      if (typeof id !== 'string' || !/^[\w][\w.-]{0,255}$/.test(id) || (session && session !== id)) {
        throw Error('Invalid harness session');
      }
      session = id;
    }
    if (dsh) {
      if (event.type !== 'final') continue;
      completed = event.reason?.kind === 'completed';
      text = event.text;
    } else if (event.type === 'step_start') {
      completed = false;
      text = '';
    } else if (event.type === 'text' && typeof event.part?.text === 'string') {
      completed = false;
      text += event.part.text;
    } else if (event.type === 'step_finish') {
      completed = event.part?.reason === 'stop';
    }
  }
  if (!session || !completed) throw Error('Incomplete harness turn');
  ctx.started(session);
  return text;
}
