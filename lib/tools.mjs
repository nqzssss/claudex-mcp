import { report } from './catalog.mjs';
import { takeNotices } from './quota.mjs';
import { active, cancel, childMessage, inspect, sendMessage, start, wait } from './runs.mjs';

const str = (description,maxLength=8192) => ({type:'string',minLength:1,maxLength,description});
const number = (minimum,maximum) => ({type:'integer',minimum,maximum});
const choices = values => ({type:'string',enum:values});
const obj = (properties,required=[]) => ({type:'object',properties,required,additionalProperties:false});
const run_id = {type:'string',pattern:'^[a-f0-9]{32}$'};
const wait_seconds = {...number(0,30),description:'Wait at most this many seconds. Zero returns immediately.'};
const provider = str('Built-in provider or registered harness name',63);
const text = str('Text to send',64000);
const make = (name,description,properties,required,readOnlyHint=false) => ({
  name,description,inputSchema:obj(properties,required),annotations:{readOnlyHint,
    destructiveHint:name==='cancel'||name==='run'||name==='message',openWorldHint:name!=='wait'}
});
const flags = obj({max_turns:number(1,100),web_search:choices(['disabled','cached','live']),timeout_seconds:number(1,3600)});
export const child = Boolean(process.env.CLAUDEX_PARENT_ID || process.env.CLAUDEX_PARENT_TOKEN);
export const instructions = child ? 'Only send progress to the parent. Use the structured final response for a question or answer.' :
  'Use Claudex Subagents (claudex-subagents) when the user names it or asks for a Claude Code, Codex, Antigravity, DSH, OpenCode or registered harness worker or model. '+
  'A plain request for a subagent means the subagents built into this app. Delegate using run. Use refresh for available models. While running, call wait with the latest cursor. '+
  'Handle questions via message with reply_to, and a run that stops with status message without it. Relay the final text verbatim once in the main chat. Keep quota notices separate.';
export const definitions = child ? [
  make('message','Send a progress note to the orchestrator of this worker only.',{text},['text'])
] : [
  make('run','Delegate one task to provider/model[/effort] or a registered harness in the absolute cwd. Requests read access by default. '+
    'agy cannot list or search folders, so name the files it needs. '+
    'Use flags.max_turns for Claude, web_search for Codex or timeout_seconds for agy. Wait on this run_id until done.',
    {target:str('Examples: claude/opus5-6/xhigh, dsh, opencode',180),prompt:str('Complete task',256000),cwd:str('Absolute workspace'),
      access:choices(['read','workspace']),flags,wait_seconds,idempotency_key:str('Unique retry key',200)},['target','prompt','cwd']),
  make('wait','Wait for messages, questions or final answers. Use run_id with after, or run_ids with cursors. Relay final text once.',
    {run_id,run_ids:{type:'array',items:run_id,minItems:1,maxItems:32},after:number(0,1e9),
      cursors:{type:'object',additionalProperties:number(0,1e9)},wait_seconds},[],true),
  make('message','Steer Claude, Codex or Antigravity live, queue a follow-up for a resumable harness, answer a question or continue a session. Reuse message_id only for retries.',
    {run_id,text,message_id:str('Retry identifier',200),reply_to:number(1,1e9)},['run_id','text']),
  make('status','Inspect one local run with its provider session ID and folder, or check subscription limits and active runs without model calls or new sessions. Offline reads only the cache.',
    {run_id,provider,include_models:{type:'boolean'},offline:{type:'boolean'}},[],true),
  make('refresh','Refresh provider model catalogs or quota metadata without prompting a model.',
    {provider,scope:choices(['all','models','quota'])},[],true),
  make('cancel','Interrupt this run and retain its receipt.',{run_id},['run_id'])
];

function validate(value,spec,name) {
  function fail() { throw Error('Invalid '+name); }
  if (spec.type === 'object') {
    if (!value || Array.isArray(value) || typeof value !== 'object') fail();
    for (const key of spec.required || []) if (!Object.hasOwn(value,key)) throw Error('Missing '+key);
    for (const [k,v] of Object.entries(value)) {
      if (spec.properties && Object.hasOwn(spec.properties,k)) validate(v,spec.properties[k],k);
      else if (spec.additionalProperties && /^[0-9a-f]{32}$/.test(k)) validate(v,spec.additionalProperties,k);
      else throw Error('Unknown argument '+k);
    }
  } else if (spec.type === 'array') {
    if (!Array.isArray(value) || value.length<spec.minItems || value.length>spec.maxItems || new Set(value).size!==value.length) fail();
    for (const item of value) validate(item,spec.items,name);
  } else if (spec.type === 'integer') {
    if (!Number.isSafeInteger(value) || value<spec.minimum || value>spec.maximum) fail();
  } else if (typeof value !== spec.type) fail();
  else if (spec.type === 'string') {
    if (!value.trim() || value.includes('\0') || value.length > spec.maxLength ||
        (spec.pattern && !new RegExp(spec.pattern).test(value)) || (spec.enum && !spec.enum.includes(value))) fail();
  }
}

async function invoke(name,a,signal) {
  if (child) return childMessage(a);
  switch(name) {
    case 'run': {
      const id = await start(a,signal);
      return (await wait([id],0,a.wait_seconds ?? 15,signal))[0];
    }
    case 'wait': {
      if (!!a.run_id === !!a.run_ids) throw Error('Supply exactly one of run_id or run_ids');
      const rows = await wait(a.run_ids || [a.run_id],a.cursors || a.after || 0,a.wait_seconds ?? 20,signal);
      return a.run_id ? rows[0] : {runs:rows};
    }
    case 'message': return sendMessage(a);
    case 'cancel': return cancel(a.run_id);
    case 'status':
      if (a.run_id) return inspect(a.run_id);
      return {providers:await report(a),active:active()};
    case 'refresh': return {providers:await report({scope:a.scope || 'all',provider:a.provider})};
  }
}
function describeProvider(p) {
  const title = p.provider + ' · ' + (p.installed ? p.subscription : 'unavailable') +
    ' · ' + p.model_count + ' models' + (p.models_stale ? ' (refresh needed)' : '');
  const lines = [title];
  if (p.access) lines.push('  '+p.access.join(', ')+' · '+(p.resumable===null ? 'session support negotiated at launch' : p.resumable ? 'queued follow-ups' : 'single turn'));
  if (p.error) lines.push('  ' + p.error);
  if (!p.quota.length) lines.push('  Quota unknown (' + p.quota_source + ')');
  for (const w of p.quota) {
    const balance = w.disabled ? 'disabled' : w.remaining != null ? w.remaining+'% remaining' :
      w.remaining_count != null ? w.remaining_count+' remaining' : 'unknown' + (w.status ? ' ('+w.status+')' : '');
    lines.push('  ' + w.group+' '+w.window+' · '+balance+(w.resets_at ? ' · reset '+w.resets_at : '')+
      ' · '+w.source+' '+w.observed_at+(w.stale ? ' (stale)' : ''));
  }
  if (p.models) {
    for (const m of p.models) lines.push('  '+p.provider+'/'+m.id+
      (m.aliases.length ? ' ('+m.aliases.join(', ')+')' : '')+
      (m.efforts.length ? ' · '+m.efforts.join(', ') : ''));
    if (Object.keys(p.aliases).length) lines.push('  Pins '+JSON.stringify(p.aliases));
    if (p.flags.length) lines.push('  Flags '+p.flags.join(', '));
  }
  return lines.join('\n');
}
function format(row) {
  if (row.providers) return [...row.providers.map(describeProvider),...(row.active || []).map(format)].join('\n');
  const {events,...info} = row;
  const output = [JSON.stringify(info)];
  for (const event of events || []) output.push('['+event.seq+' '+event.kind+'] '+event.text);
  return output.join('\n');
}
export async function callTool(name,args,signal) {
  const tool = definitions.find(t=>t.name===name);
  if (!tool) throw Error('Unknown tool');
  validate(args,tool.inputSchema,'arguments');
  const data = await invoke(name,args,signal);
  const rows = data.providers || data.runs || [data];
  // A quota notice is optional. Never lose a run ID or an answer over one.
  const names = new Set(rows.map(r=>r.provider).filter(Boolean));
  const notices = names.size && !args.offline ? await takeNotices(names).catch(()=>[]) : [];
  const content = [];
  if (data.text && data.status === 'done') {
    content.push({type:'text',text:data.text});
    content.push({type:'text',text:'Claudex Subagents · done · '+data.run_id+' · cursor '+data.cursor+
      (data.confirmed_model ? ' · '+data.confirmed_model+(data.confirmed_effort ? '/'+data.confirmed_effort : '') : '')+
      (data.folder ? ' · session '+data.session_id+' · folder '+data.folder : '')});
    for (const e of data.events) if (e.kind==='message') content.push({type:'text',text:'Worker update · '+e.text});
  } else {
    content.push({type:'text',text:data.runs ? data.runs.map(format).join('\n') : format(data)});
  }
  for (const w of notices) content.push({type:'text',text:'Claudex Subagents · '+w.provider+' · '+w.group+' '+w.window+
    ' has '+w.remaining+'% remaining'+(w.resets_at ? '. Resets '+w.resets_at : '')});
  return {content,structuredContent:notices.length ? {...data,notices} : data,isError:data.status==='error'};
}
