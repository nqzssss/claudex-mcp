import { hash, home, path, providers, read, root } from './store.mjs';
import { binary, launch } from './process.mjs';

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

function config(name,rows) {
  if (!Object.hasOwn(rows,name)) throw Error('Unknown provider or harness in harnesses.json');
  const row = rows[name];
  const invalid = () => { throw Error('Invalid settings for '+name+' in harnesses.json'); };
  const allowed = ['enabled','path','models'];
  if (!nativeSession(name)) allowed.push('read_args','workspace_args');
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(k=>!allowed.includes(k))) invalid();
  const {models=[name === 'dsh' ? 'deepseek-flash' : 'default'],enabled=true} = row;
  if (typeof enabled !== 'boolean' || (row.path !== undefined && (typeof row.path !== 'string' || !path.isAbsolute(row.path))) ||
      !Array.isArray(models) || !models.length || new Set(models).size !== models.length ||
      models.some(id=>typeof id !== 'string' || !/^\w[\w.:#@+-]*(\/[\w.:#@+-]+)*$/.test(id) || id.length+name.length>=180)) invalid();
  if (!nativeSession(name)) {
    if (row.read_args === undefined && row.workspace_args === undefined) invalid();
    for (const args of [row.read_args,row.workspace_args]) {
      if (args === undefined) continue;
      if (!Array.isArray(args) || args.some(a=>typeof a !== 'string' || a.includes('\0')) ||
          (!!row.models !== args.includes('{model}'))) invalid();
    }
  }
  return {row,models,executable:binary(name,row)};
}

export function harnessReport(provider,rows,include) {
  const {models:configured,executable,row} = config(provider,rows);
  const models = executable ? configured : [];
  const resumable = nativeSession(provider);
  const access = ['read','workspace'].filter(mode=>resumable || row[mode+'_args']);
  return {provider,installed:!!executable,subscription:executable ? 'managed by harness' : 'unavailable',
    quota:[],quota_source:'managed by harness',model_count:models.length,models_stale:false,resumable,access,
    ...(include && {models:models.map(id=>({id,aliases:[],efforts:[]})),flags:[],aliases:{}})};
}

function argumentsFor(provider,model,access,row,session) {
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
  const args = edit ? row.workspace_args : row.read_args;
  if (!args) throw Error(provider+' does not support '+access+' access');
  return args.map(arg=>arg === '{model}' ? model : arg);
}

export function resolveHarness(target,access) {
  const [provider,...parts] = target.split('/');
  const {row,models,executable} = config(provider,harnesses());
  if (!executable) throw Error(provider+' is disabled or not installed');
  const model = parts.length ? parts.join('/') : models[0];
  if (!models.includes(model)) throw Error('Choose a configured model for '+provider+': '+models.join(', '));
  const args = argumentsFor(provider,model,access,row);
  return {provider,model,executable,harness:hash(JSON.stringify(args)),resumable:nativeSession(provider)};
}

// Recheck the selected executable and arguments on launch and every resume.
// The manifest contains the fingerprint, never a command to execute blindly.
export function harnessArgs(s) {
  const {row,models,executable} = config(s.provider,harnesses());
  const args = argumentsFor(s.provider,s.model,s.access,row);
  if (!executable || !models.includes(s.model) || JSON.stringify(executable) !== JSON.stringify(s.executable) ||
      hash(JSON.stringify(args)) !== s.harness) throw Error('The saved harness changed');
  return argumentsFor(s.provider,s.model,s.access,row,s.session);
}

export async function runHarness(ctx,prompt,args) {
  const s = ctx.state;
  const env = s.provider === 'dsh' ? {...ctx.cliEnv,PROMPTSKIFF_DSH_MODEL:s.model} : ctx.cliEnv;
  const p = launch(s.provider,args,{cwd:s.cwd,executable:s.executable,env});
  ctx.process(p);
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
