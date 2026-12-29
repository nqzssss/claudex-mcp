import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fs,path,runs,home,runDir,load,manifest,write,read,locked,update,randomUUID,hash,alive,now,sleep,listRuns,settings } from './store.mjs';
import { resolveTarget } from './catalog.mjs';
import { binary } from './process.mjs';
import { harnessArgs } from './harnesses.mjs';

const worker = fileURLToPath(new URL('./worker.mjs',import.meta.url));
const uuid = () => randomUUID().replaceAll('-','');
const journal = id => path.join(runDir(id),'events.jsonl');

// Every event is written inside the manifest's critical section. Cursor 0
// means replay from the beginning. A client sees only published sequence IDs.
export function emit(s,kind,text,extra={}) {
  const event = {seq:++s.cursor,turn:s.turn,kind,text,at:now(),...extra};
  fs.appendFileSync(journal(s.run_id),JSON.stringify(event)+'\n',{mode:0o600});
  return event;
}
function events(s,after) {
  if (s.cursor <= after) return [];
  return fs.readFileSync(journal(s.run_id),'utf8').split('\n').flatMap(line=>{
    if (!line) return [];
    try { const e = JSON.parse(line); return e.seq > after && e.seq <= s.cursor ? [e] : []; }
    catch { return []; }
  });
}
function launchWorker(s, prompt) {
  const token = randomUUID();
  s.status = 'running';
  s.capability = hash(token);
  s.cancel = false;
  s.turn++;
  s.error = undefined;
  s.answer = undefined;
  s.started_at = now();
  const child = spawn(process.execPath,[worker,s.run_id],{
    env:{...process.env,CLAUDEX_HOME:home,CLAUDEX_PARENT_TOKEN:token},
    cwd:home,detached:true,windowsHide:true,stdio:['pipe','ignore','ignore']
  });
  child.on('error',()=>{});
  if (!child.pid) throw Error('Could not launch the worker');
  s.pid = child.pid;
  child.stdin.on('error',()=>{});
  // JSON framing makes a prompt cut short by a dying host fail to parse.
  child.stdin.end(JSON.stringify(prompt));
  child.stdin.unref();
  child.unref();
}

// A killed worker leaves "running" behind, and its PID can later belong to
// another program. Turns stop after an hour, so an older record is dead too.
function lost(s) {
  return s.status === 'running' && (!alive(s.pid) || Date.now()-Date.parse(s.updated_at) > 3900000);
}
function fail(s) {
  s.status = 'error';
  s.error = 'Worker terminated unexpectedly';
  return s;
}

export function workspace(cwd) {
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw Error('cwd must be an existing absolute directory');
  const real = fs.realpathSync(cwd);
  const roots = settings().roots;
  if (roots && (!Array.isArray(roots) || !roots.some(root => {
    let rel;
    // A missing root, such as an unmounted drive, permits nothing.
    try { rel = path.relative(fs.realpathSync(root),real); } catch { return false; }
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep);
  }))) throw Error('Workspace not permitted by providers.json');
  return real;
}
export function ready(s) {
  if (workspace(s.cwd) !== s.cwd) throw Error('The saved workspace or provider changed');
  if (s.harness) return harnessArgs(s);
  if (JSON.stringify(binary(s.provider)) !== JSON.stringify(s.executable)) {
    throw Error('The saved workspace or provider changed');
  }
}
function checkFlags(provider,flags) {
  const allowed = {claude:'max_turns',codex:'web_search',agy:'timeout_seconds'};
  for (const key of Object.keys(flags)) if (key !== allowed[provider]) throw Error('Unsupported '+provider+' flag: '+key);
}
export async function start(args, signal) {
  const {target,prompt,access='read',flags={},idempotency_key:key} = args;
  const cwd = workspace(args.cwd);
  const fingerprint = hash(JSON.stringify([cwd,prompt,target,access,flags]));
  const id = key ? hash('run:'+key).slice(0,32) : uuid();
  const existing = () => {
    if (!fs.existsSync(manifest(id))) return false;
    if (load(id).fingerprint !== fingerprint) throw Error('Idempotency key already used with different arguments');
    return true;
  };
  if (existing()) return id;
  checkFlags(target.split('/')[0], flags);
  const resolved = await resolveTarget(target,access);
  // Nobody would receive the run ID, so do not spend allowance on it.
  if (signal?.aborted) throw Error('Cancelled before the run started');
  return locked(path.join(runs,id),()=>{
    if (existing()) return id;
    // A failed launch can leave an empty directory for this key.
    fs.mkdirSync(runDir(id),{recursive:true,mode:0o700});
    const s = {run_id:id,cwd,target,...resolved,access,flags,fingerprint,created_at:now(),updated_at:now(),
      turn:0,cursor:0,queue:[],messages:{}};
    launchWorker(s,prompt);
    write(manifest(id),s);
    return id;
  });
}
export async function sendMessage({run_id:id,text,reply_to,message_id=uuid()}) {
  const key = hash(message_id);
  return update(id,s=>{
    if (s.messages[key]) {
      if (s.messages[key].digest !== hash(text)) throw Error('message_id already used with different text');
      return {run_id:id,message_id,delivery:s.messages[key].delivery,cursor:s.cursor,duplicate:true};
    }
    if (s.cancel || lost(s) || ['cancelled','error'].includes(s.status)) throw Error('The run is closed');
    if (s.resumable === false) throw Error('This harness only supports one turn');
    if (reply_to != null && (s.status !== 'question' || reply_to !== s.cursor)) throw Error('Question is no longer pending');
    if (s.status === 'question' && reply_to == null) throw Error('Reply using the question sequence as reply_to');
    let delivery = 'queued';
    if (s.status === 'running') {
      if (s.queue.length >= 32) throw Error('Message queue full');
      // Preserve the request on disk until the adapter acknowledges it. A
      // process still starting up will drain its inbox as soon as it can.
      if (s.session && !s.harness) delivery='steering';
      s.queue.push({key,text,message_id});
    } else {
      if (!s.session) throw Error('Provider did not return a resumable session');
      ready(s);
      launchWorker(s,text);
      delivery = 'resuming';
    }
    s.messages[key] = {digest:hash(text),delivery};
    return {run_id:id,message_id,delivery,cursor:s.cursor};
  });
}
export async function childMessage({text}) {
  const id = process.env.CLAUDEX_PARENT_ID;
  return update(id,s=>{
    if (s.status !== 'running' || s.cancel || s.capability !== hash(process.env.CLAUDEX_PARENT_TOKEN || '')) throw Error('Inactive channel');
    const event = emit(s,'message',text);
    return {seq:event.seq,delivery:'sent'};
  });
}
export async function cancel(id) {
  return update(id,s=>{
    if (lost(s)) emit(fail(s),'error',s.error);
    if (s.status === 'running') s.cancel = true;
    if (s.status === 'question' || s.status === 'message') {
      s.status = 'cancelled';
      emit(s,'cancelled','Cancelled while waiting for input');
    }
    return {run_id:id,status:s.status === 'running' ? 'cancelling' : s.status,cursor:s.cursor};
  });
}
export function view(id,after=0,summary=false) {
  let s = load(id);
  // The worker may have published its answer and exited since that read.
  if (lost(s) && lost(s = load(id))) fail(s);
  const base = {run_id:id,provider:s.provider,target:s.target,model:s.model,effort:s.effort,
    confirmed_model:s.confirmed_model || null,confirmed_effort:s.confirmed_effort || null,
    ...(s.reported_provider && {reported_provider:s.reported_provider}),
    ...(s.harness && {resumable:s.resumable}),
    access:s.access,status:s.status,cursor:s.cursor,turn:s.turn,updated_at:s.updated_at};
  if (summary) return base;
  return {...base,events:events(s,after),error:s.error,
    ...(s.answer && s.cursor > after ? {text:s.answer} : {}),
    ...(s.status === 'question' ? {reply_to:s.cursor} : {}),
    ...(s.queue.length ? {pending_messages:s.queue.map(m=>m.message_id)} : {})};
}
// Where to look when a run misbehaves. The session ID finds the provider's
// own transcript, the folder holds the manifest, events and debug log.
export function inspect(id) {
  return {...view(id),session_id:load(id).session || null,folder:runDir(id)};
}
export function active() {
  return listRuns().flatMap(id=>{
    try {
      const row = view(id,0,true);
      if (['running','question','message'].includes(row.status)) return [row];
    } catch {}
    return [];
  });
}
export async function wait(ids,after,seconds,signal) {
  const until = Date.now()+1000*seconds;
  while (true) {
    const results = ids.map(id=>{
      try { return view(id,typeof after === 'number' ? after : after?.[id] || 0); }
      catch (e) { return {run_id:id,status:'error',error:e.message}; }
    });
    if (Date.now() >= until || signal?.aborted || results.some(r=>r.status !== 'running' || r.events.length)) return results;
    await sleep(Math.min(150,until-Date.now()));
  }
}
