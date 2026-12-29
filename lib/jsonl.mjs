// Both JSONL workers and ACP use one JSON object per line. Parse incrementally
// so progress is visible before exit and a broken stream cannot hang a turn.
export function objects(p,receive,fail) {
  let buffer = '', failed = false;
  function read(chunk,last=false) {
    if (failed) return;
    try {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = last ? '' : lines.pop();
      if (buffer.length > 8_000_000) throw Error('Harness line too large');
      for (const line of lines) {
        if (line.length > 8_000_000) throw Error('Harness line too large');
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { throw Error('Invalid JSONL output'); }
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw Error('Expected a JSONL object');
        receive(event);
      }
    } catch (e) {
      failed = true;
      fail(e);
      p.stop();
    }
  }
  const stdout=p.stream || p.child.stdout;
  stdout.setEncoding('utf8');
  stdout.on('data',read);
  stdout.on('end',()=>read('',true));
}

const events = {final_event:'final',progress_event:'progress',delta_event:'delta',error_event:'error',question_event:'question'};
const fields = ['event_field','response_field','progress_field','delta_field','session_field','prompt_field'];
export const jsonlKeys = [...Object.keys(events),...fields];
export function validateJsonl(row,invalid) {
  const names = Object.entries(events).map(([key,fallback])=>row[key] === undefined ? fallback : row[key]);
  if (new Set(names).size !== names.length || names.some(n=>typeof n !== 'string' || !n.trim())) invalid();
  for (const key of fields) {
    const value = row[key];
    if (value !== undefined && (typeof value !== 'string' || !/^[\w-]+(?:\.[\w-]+)*$/.test(value) ||
        (key==='prompt_field' && value.includes('.')))) invalid();
  }
  if (row.address) {
    const keys=[row.prompt_field || 'prompt'];
    if (row.models) keys.push('model');
    if (row.resume_field!==undefined) keys.push(row.resume_field);
    if (keys.some(key=>typeof key!=='string' || !/^[\w-]+$/.test(key)) || new Set(keys).size!==keys.length) {
      invalid('Choose distinct, top-level request fields');
    }
  }
}

function field(event,path) {
  let value = event;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value,key)) return;
    value = value[key];
  }
  return value;
}

export async function jsonl(ctx,p,prompt,row) {
  const {event_field='type',response_field='text',session_field='session_id',
    progress_field='text',delta_field='text',prompt_field} = row;
  const types = {...events,...row};
  let session, answer, failure, chunks = '';
  objects(p,event=>{
    const type = field(event,event_field);
    if (type === types.error_event || event.error || event.is_error === true) throw Error('JSONL worker reported an error');
    const id = field(event,session_field);
    if (ctx.state.resumable && id !== undefined) {
      // Session IDs become a single argv value on the next invocation.
      if (typeof id !== 'string' || !/^[\w][\w.:@+/-]{0,255}$/.test(id) ||
          (session && id !== session) || (ctx.state.session && id !== ctx.state.session)) throw Error('Invalid JSONL session');
      if (!session) ctx.started(id);
      session = id;
    }
    if (type === types.progress_event) ctx.progress(field(event,progress_field));
    if (type === types.delta_event) {
      const delta = field(event,delta_field);
      if (answer || typeof delta !== 'string' || chunks.length+delta.length > 8_000_000) throw Error('Invalid JSONL delta');
      chunks += delta;
    }
    if (type !== types.final_event && type !== types.question_event) return;
    const question = type === types.question_event;
    const text = field(event,response_field) ?? chunks;
    if (answer || typeof text !== 'string' || !text.trim()) throw Error('Invalid JSONL answer');
    if (question && !ctx.state.resumable) throw Error('JSONL questions require resume_args or resume_field');
    answer = {kind:question ? 'question' : 'final',text};
    // A TCP peer may keep listening after a terminal frame.
    if (p.stream) p.stop();
  },e=>{failure=e;});
  if (p.stream) {
    const request={[prompt_field || 'prompt']:prompt};
    if (row.models) request.model=ctx.state.model;
    if (ctx.state.session) request[row.resume_field]=ctx.state.session;
    p.send(request);
  } else {
    if (prompt_field) p.send({[prompt_field]:prompt});
    p.child.stdin.end(prompt_field ? '' : prompt);
  }
  const {code} = await p.closed;
  if (failure) throw failure;
  if (p.stream && code!==0) throw Error('TCP worker connection failed');
  if (code !== 0 || !answer) throw Error('JSONL worker did not complete successfully');
  if (ctx.state.resumable && !session) throw Error('Missing JSONL session ID');
  return answer;
}
