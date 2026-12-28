import { adapters } from './adapters.mjs';
import { runHarness } from './harnesses.mjs';
import { fs, path, home, hash, load, manifest, now, runDir, sleep, update, write } from './store.mjs';
import { emit, ready } from './runs.mjs';
import { recorder } from './debug.mjs';

const id = process.argv[2], token = process.env.CLAUDEX_PARENT_TOKEN;
// Only the worker's own claudex channel gets the token. The ID alone keeps any
// other claudex server the CLI starts in its restricted child mode.
const cliEnv = {CLAUDEX_PARENT_ID:id,CLAUDEX_HOME:home};
const env = {...cliEnv,CLAUDEX_PARENT_TOKEN:token};
let input = '', prompt;
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
// The launching process publishes our PID before releasing the run lock.
for (let i=0; i<100 && !fs.existsSync(manifest(id)); i++) await sleep(20);
const mutate = fn => update(id,s=>{
  if (s.capability !== hash(token) || s.pid !== process.pid) throw Error('Worker lost ownership');
  return fn(s);
});
const debug = recorder(id,token);
process.on('uncaughtExceptionMonitor',e=>debug?.log('crash',e.stack));
let provider, steer, interrupt, abort, polling, startedAt;
function stop(reason) {
  if (abort) return;
  abort = reason;
  debug?.log('claudex','Stopping: '+reason);
  if (interrupt) {
    interrupt().catch(()=>{});
    setTimeout(()=>provider?.stop(),800).unref();
  } else provider?.stop();
}
process.on('SIGTERM',()=>stop('cancelled'));
process.on('SIGINT',()=>stop('cancelled'));

async function deliver(message) {
  try { await steer(message.text); }
  catch {
    // When a turn has just completed, the same message is resumed below.
    // Unknown delivery (e.g. timeout) must not be replayed automatically.
    if (steer) stop('Live steering failed. Check delivery before retrying');
    return;
  }
  // A cancelled turn also ends the wait above. That is not a delivery.
  if (abort) return;
  await mutate(s=>{
    s.messages[message.key].delivery = 'accepted';
    s.queue.shift();
    emit(s,'delivered','Accepted during the active turn',{message_id:message.message_id});
  });
}

function release(s) {
  delete s.pid;
  delete s.capability;
  for (const m of s.queue) s.messages[m.key].delivery = 'rejected';
  if (s.queue.length) emit(s,'rejected','Undelivered messages',{message_ids:s.queue.map(m=>m.message_id)});
  s.queue = [];
}

async function turn() {
  const s = await mutate(state=>state);
  const args = ready(s);
  if (s.cancel) { abort='cancelled'; throw Error(abort); }
  startedAt = Date.now();
  debug?.log('claudex','Turn '+s.turn+' with '+s.provider+'/'+s.model+(s.effort ? '/'+s.effort : ''));
  const tasks = [];
  function background(work) {
    tasks.push(work.catch(err => {stop(err.message);}));
  }
  function confirm(model,effort) {
    if (model) background(mutate(current=>{
      current.confirmed_model = model;
      if (effort) current.confirmed_effort = effort;
      if (model !== s.model || (effort && s.effort && effort !== s.effort)) stop('Provider selected a different model or effort');
    }));
  }
  function started(session,model,effort) {
    if (session) background(mutate(current=>{
      if (current.session && current.session !== session) return stop('Provider resumed a different conversation');
      current.session = session;
    }));
    confirm(model,effort);
  }
  // A replay acknowledgment can wait on a long tool call. Continue checking
  // cancellation and deadlines while that message is outstanding.
  const timer = setInterval(()=>{
    try {
      if (abort) return;
      const state=load(id);
      if (state.cancel) return stop('cancelled');
      if (Date.now()-startedAt > 3600000) return stop('Worker reached its one-hour time limit');
      if (steer && !polling && state.queue.length) {
        polling=deliver(state.queue[0]).catch(e=>stop(e.message)).finally(()=>{polling=null;});
      }
    } catch (e) { stop(e.message); }
  },75);
  let result;
  try {
    const adapter = s.harness ? runHarness : adapters[s.provider];
    result = await adapter({state:s,env,cliEnv,background,confirm,started,
      process:p=>{provider=p;debug?.attach(p);if(abort)p.stop();},
      live:(send,cancel)=>{steer=send;interrupt=cancel;}
    },prompt,args);
  } finally {
    clearInterval(timer);
    await polling;
    await Promise.all(tasks);
    provider = null;
    steer = interrupt = null;
  }
  if (abort) throw Error(abort);
  return mutate(state=>{
    if (state.cancel) { abort='cancelled'; throw Error(abort); }
    const {kind,text} = result;
    const queued = state.queue[0];
    if (queued && !state.session) throw Error('Queued message cannot be delivered without a provider session');
    const receipt = {run_id:id,turn:state.turn,kind,text,at:now()};
    write(path.join(runDir(id),'turn-'+state.turn+'.json'),receipt);
    emit(state,queued ? 'intermediate' : kind,text);
    if (queued) {
      state.queue.shift();
      state.messages[queued.key].delivery = 'resuming';
      prompt = queued.text;
      state.turn++;
      emit(state,'delivered','Starting the next turn',{message_id:queued.message_id});
      return true;
    }
    state.status = kind === 'final' ? 'done' : kind;
    state.answer = text;
    release(state);
    return false;
  });
}
try {
  try { prompt = JSON.parse(input); } catch { throw Error('The task was cut short before it reached the worker. After a PromptSkiff update, restart the host'); }
  while (await turn()) { /* drain queued follow-ups in order */ }
} catch (e) {
  provider?.stop();
  debug?.log('claudex','Failed: '+e.stack);
  await mutate(s=>{
    s.status = s.cancel || abort === 'cancelled' ? 'cancelled' : 'error';
    s.error = s.status === 'cancelled' ? undefined : String(abort || e.message).replaceAll(token,'[redacted]').slice(0,1000);
    release(s);
    emit(s,s.status,s.error || 'Cancelled');
  });
}
