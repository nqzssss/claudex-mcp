// An isolated executable for the smoke tests. Never call a real provider.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
const args = process.argv.slice(2);
const emit = obj => console.log(JSON.stringify(obj));
const note = op => fs.appendFileSync(path.join(process.env.CLAUDEX_HOME,'operations.txt'),op+'\n');
const session = 'mock-session';
if (args[0]==='auth') {
  note('auth');
  emit({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email:'mock@example.invalid'});
} else if (args[0]==='usage') {
  note('usage');
  if (process.env.TEST_USAGE==='fail') process.exit(1);
  emit({status:'SUCCESS',num_turns:0,conversation_id:'',command:{data:{groups:[
    {name:'Gemini',buckets:[{window:'5h',remaining_fraction:0.19},{window:'weekly',disabled:true,remaining_fraction:1}]}
  ]}}});
} else if (args[0]==='models') {
  note('models');
  console.log('gemini-test-low\tGemini Test (Low)');
} else {
  for await (const line of createInterface({input:process.stdin})) {
    const m = JSON.parse(line);
    if (m.method) {
      note(m.method);
      const data = {
        initialize:{},'account/read':{account:{type:'chatgpt'}},
        'account/rateLimits/read':{rateLimits:{primary:{usedPercent:72,windowDurationMins:300}}},
        'model/list':{data:[{model:'test',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]}
      };
      if (m.id) emit({id:m.id,result:data[m.method]});
    } else if (m.type==='control_request') {
      note('catalog');
      emit({type:'control_response',response:{response:{models:[
        {value:'opus',resolvedModel:'claude-opus-5-6',supportedEffortLevels:['low','xhigh']}
      ]}}});
    } else {
      note('turn');
      const text = m.message.content;
      if (args.includes('--resume') && args[args.indexOf('--resume')+1] !== session) process.exit(2);
      // Simulate a provider returning init and the terminal answer together.
      // Messages that arrived before startup must still resume exactly once.
      const init = {type:'system',subtype:'init',model:'claude-opus-5-6',session_id:session};
      if (text==='delay') {
        await sleep(600);
        // One write, so nothing can be sent between the two lines.
        process.stdout.write([init,{type:'result',subtype:'success',structured_output:{kind:'final',text}}]
          .map(row=>JSON.stringify(row)+'\n').join(''));
        continue;
      }
      emit(init);
      if (text==='hang') await sleep(30000);
      if (text==='pause') await sleep(700);
      if (text==='orphan') {
        // Leave a process behind that keeps this CLI's output open.
        spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{cwd:os.tmpdir(),stdio:['ignore','inherit','inherit']}).unref();
        emit({type:'result',subtype:'success',structured_output:{kind:'final',text}});
        process.exit(0);
      }
      if (text==='linger') {
        // Answer, then ignore the end of input.
        setInterval(()=>{},1000);
        emit({type:'result',subtype:'success',structured_output:{kind:'final',text}});
        continue;
      }
      if (text==='env') {
        const {CLAUDE_CODE_EFFORT_LEVEL:effort,CLAUDE_CODE_MESSAGING_TOKEN:token='none',
          CLAUDEX_PARENT_TOKEN:parent='none',CODEX_API_KEY:key='none'}=process.env;
        emit({type:'result',subtype:'success',structured_output:{kind:'final',text:[effort,token,parent,key].join(' ')}});
        continue;
      }
      if (text==='malformed') emit({type:'result',subtype:'success',result:'plain text'});
      else emit({type:'result',subtype:'success',structured_output:
        text==='ask' ? {kind:'question',text:'Color?'} :
          {kind:'final',text:args.includes('--resume') ? 'resumed: '+text : text}});
    }
  }
}
