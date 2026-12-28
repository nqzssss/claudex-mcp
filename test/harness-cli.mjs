import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
const args = process.argv.slice(2);
const env = process.env;
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
if (env.CLAUDEX_PARENT_TOKEN || !env.CLAUDEX_PARENT_ID || env.DEEPSEEK_API_KEY || env.OPENCODE_API_KEY) process.exit(2);
fs.appendFileSync(path.join(env.CLAUDEX_HOME,'calls'),JSON.stringify({args,model:env.PROMPTSKIFF_DSH_MODEL,cwd:process.cwd()})+'\n');
if (input === 'delay') await sleep(350);
if (input === 'hang') await sleep(30000);
if (input === 'fail') { console.error('private diagnostic'); process.exit(1); }
if (input === 'malformed') { console.log('invalid'); process.exit(0); }
const session = input === 'change' ? 'other' : 'session-123';
const text = (args.includes('session-123') ? 'resumed: ' : '') + input;
const emit = row => console.log(JSON.stringify(row));
if (args[0] === 'headless') {
  emit({type:'session',sessionId:session});
  emit({type:'thinking',text:'private'});
  emit({type:'final',sessionId:session,reason:{kind:input === 'partial' ? 'error' : 'completed'},text});
} else if (args[0] === 'run') {
  const event = (type,part) => emit({sessionID:session,type,part});
  event('step_start');
  event('text',{text:'intermediate'});
  event('step_finish',{reason:'tool-calls'});
  event('step_start');
  event('reasoning',{text:'private'});
  event('text',{text});
  if (input !== 'partial') event('step_finish',{reason:'stop'});
} else console.log(text);
