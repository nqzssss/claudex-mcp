// A correction can arrive only after the test has observed the first
// request. Closing stdin or starting a second process cannot pass that test.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const home = process.env.CLAUDEX_HOME;
const provider = process.env.TEST_PROVIDER;
const sessionId = 'live-session';
const send = data => console.log(JSON.stringify(data));
const log = op => fs.appendFileSync(path.join(home,'trace'),op+'\n');
const acp = args[0]==='acp', codex = args[0]==='app-server';
const answer = text => ({kind:'final',text});
const incoming = () => log('ready');
if (acp || codex || args.includes('--input-format') && !args.includes('--no-session-persistence')) {
  let original;
  for await (const line of createInterface({input:process.stdin})) {
    const m=JSON.parse(line);
    if (m.method) {
      const result = (value={},id=m.id) => send({jsonrpc:'2.0',id,result:value});
      if (m.id == null) continue;
      log(m.method);
      if (m.method==='initialize') result({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}});
      else if (m.method==='account/read') result({account:{type:'chatgpt'}});
      else if (m.method==='account/rateLimits/read') result({rateLimits:{}});
      else if (m.method==='model/list') result({data:[{model:'test',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]});
      else if (m.method==='config/read') result({config:{}});
      else if (m.method==='thread/start') result({thread:{id:sessionId},model:'test',modelProvider:'openai',sandbox:{type:'readOnly'},cwd:process.cwd()});
      else if (m.method==='turn/start') {result({turn:{id:'t'}});incoming();}
      else if (m.method==='turn/steer') {
        result({turnId:'t'});
        const text=m.params.input[0].text;
        send({method:'item/completed',params:{threadId:sessionId,turnId:'t',item:{type:'agentMessage',text:JSON.stringify(answer(text))}}});
        send({method:'turn/completed',params:{threadId:sessionId,turn:{id:'t',status:'completed'}}});
      } else if (m.method==='session/new') {
        result({sessionId,models:{availableModels:[{modelId:'gemini-test-low'}]},modes:{currentModeId:'default'}});
      } else if (m.method==='session/prompt') {
        if (!original) {
          original=m.id;
          incoming();
        } else {
          // ACP ends the superseded request while its replacement is still
          // open. Only the replacement's answer should reach the parent.
          result({stopReason:'end_turn'},original);
          send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',
            text:JSON.stringify(answer(m.params.prompt[0].text.includes('BLUE') ? 'BLUE' : 'wrong'))}}}});
          result({stopReason:'end_turn'});
        }
      } else result();
    } else if (provider==='claude') {
      if (!original) {
        original=true;
        send({type:'system',subtype:'init',model:'claude-opus-5-6',session_id:sessionId});
        incoming();
      } else {
        log('live');
        if (m.message.content==='hold') continue;
        send({type:'result',subtype:'success',structured_output:answer('superseded')});
        send({type:'user',uuid:m.uuid,isReplay:true,message:m.message});
        send({type:'result',subtype:'success',structured_output:answer(m.message.content)});
      }
    } else {
      send({event:'init',conversation_id:sessionId,init:{model:'gemini-test-low'}});
      incoming();
    }
  }
} else await import('./mock-cli.mjs');
