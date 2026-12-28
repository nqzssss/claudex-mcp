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
function finish(text) {
  send({method:'item/completed',params:{threadId:sessionId,turnId:'t',item:{type:'agentMessage',text:JSON.stringify(answer(text))}}});
  send({method:'turn/completed',params:{threadId:sessionId,turn:{id:'t',status:'completed'}}});
}
if (acp || codex || args.includes('--input-format') && !args.includes('--no-session-persistence')) {
  let original;
  for await (const line of createInterface({input:process.stdin})) {
    const m=JSON.parse(line);
    if (m.id==='permission') send({jsonrpc:'2.0',id:original,result:{stopReason:'end_turn'}});
    else if (m.method) {
      const result = (value={},id=m.id) => send({jsonrpc:'2.0',id,result:value});
      if (m.method==='session/cancel') result({stopReason:'cancelled'},original);
      if (m.id == null) continue;
      log(m.method);
      if (m.method==='initialize') result({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}});
      else if (m.method==='account/read') result({account:{type:'chatgpt',email:'secret-email@example.invalid'}});
      else if (m.method==='account/rateLimits/read') result({rateLimits:{}});
      else if (m.method==='model/list') result({data:[{model:'test',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]});
      else if (m.method==='config/read') result({config:{mcp_servers:{other:{command:'x',args:['secret-arg'],env:{KEY:'secret-env'}},web:{url:'https://example.invalid/secret-url'}}}});
      else if (m.method==='thread/start' || m.method==='thread/resume') result({thread:{id:sessionId},model:'test',modelProvider:'openai',sandbox:{type:'readOnly'},cwd:process.cwd()});
      else if (m.method==='turn/start') {
        result({turn:{id:'t'}});
        incoming();
        if (m.params.input[0].text==='late') finish('late');
        if (m.params.input[0].text==='crash') { console.error('codex: disk full'); process.exit(3); }
      } else if (m.method==='turn/steer') {
        const text=m.params.input[0].text;
        if (text==='late') {
          // The turn is already ending when the correction arrives.
          send({jsonrpc:'2.0',id:m.id,error:{code:-32600,message:'no active turn to steer'}});
          setTimeout(finish,30,'original');
        } else {
          result({turnId:'t'});
          finish(text);
        }
      } else if (m.method==='session/new') {
        result({sessionId,models:{availableModels:[{modelId:'gemini-test-low'}]},modes:{currentModeId:'default'}});
      } else if (m.method==='session/prompt') {
        const text=m.params.prompt[0].text;
        const chunk = text => send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
        if (text.endsWith('forbidden')) {
          // The real CLI ends the turn without text once a request is refused.
          original=m.id;
          send({jsonrpc:'2.0',id:'permission',method:'session/request_permission',params:{sessionId,toolCall:{title:'File ../x'},options:[]}});
        } else if (text.includes('not permitted: File ../x')) {
          chunk(JSON.stringify(answer('explained')));
          result({stopReason:'end_turn'});
        } else if (text.endsWith('hold')) {
          log('held');
        } else if (!original) {
          original=m.id;
          incoming();
        } else {
          // ACP ends the superseded request while its replacement is still
          // open. Only the replacement's answer should reach the parent.
          chunk('{"kind":"final","text":"unfinis');
          result({stopReason:'end_turn'},original);
          chunk(JSON.stringify(answer(text.includes('BLUE') ? 'BLUE' : 'wrong')));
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
