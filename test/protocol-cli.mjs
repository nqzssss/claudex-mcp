// Offline counterparts for the fictional CLIs in examples/harnesses.json.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
const args=process.argv.slice(2);
const trace=text=>fs.appendFileSync(path.join(process.env.CLAUDEX_HOME,'trace'),text+'\n');
const emit=value=>console.log(JSON.stringify(value));
const sessionId='session-42';
if (process.env.CLAUDEX_PARENT_TOKEN || !process.env.CLAUDEX_PARENT_ID || process.env.DEEPSEEK_API_KEY) process.exit(2);
trace(JSON.stringify(args));
if (args[0]==='models') {
  emit({data:[{id:args.includes('bad')?'--unsafe':'vendor/model'}]});
} else if (args[0]!=='acp') {
  let input='';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input+=chunk;
  const task=args.includes('request') ? JSON.parse(input).prompt : input;
  if (args[0]==='run') {
    const resumed=args.includes('--resume');
    if (resumed && args.at(-1)!==sessionId) process.exit(3);
    if (task!=='missing') emit({type:'init',session:{id:task==='unsafe'?'--inject':sessionId}});
    emit({type:'thought',text:'private'});
    if (task==='delay' || task==='hang') {
      emit({type:'progress',text:'reading'});
      await sleep(task==='delay' ? 600 : 30000);
    }
    if (task==='malformed') console.log('invalid');
    if (task==='error') emit({type:'error',text:'private'});
    if (task==='partial') process.exit(0);
    const answer={text:resumed ? 'next: '+task : task};
    emit({type:task==='ask'?'question':'result',answer});
    if (task==='twice') emit({type:'result',answer});
    if (task==='exit') process.exitCode=1;
  } else {
    emit({type:'delta',text:'hello '});
    emit({type:'delta',text:task});
    emit({type:'final'});
  }
} else {
  const single=args.includes('single'), load=args.includes('load'), legacy=args.includes('legacy');
  const choices={mode:['plan','edit'],model:['vendor/model','alternate'],thought_level:['low','high']};
  const current={mode:'plan',model:'vendor/model',thought_level:'low'};
  const options=()=>Object.entries(choices).map(([category,values])=>({
    category,type:'select',id:'opt-'+category,currentValue:current[category],
    options:[{group:'test',options:values.map(value=>({value}))}]
  }));
  const send=data=>emit({jsonrpc:'2.0',...data});
  const reply=(id,result)=>send({id,result});
  const update=(update,id=sessionId)=>send({method:'session/update',params:{sessionId:id,update}});
  const chunk=(text,id)=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}},id);
  let pending,resumed=false;
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params,result,error}=JSON.parse(line);
    if (method) trace(method);
    if (method==='initialize') {
      if (params.protocolVersion!==1 || Object.keys(params.clientCapabilities).length) process.exit(4);
      reply(id,{protocolVersion:args.includes('bad')?2:1,agentCapabilities:{
        loadSession:load,sessionCapabilities:{close:{},...(!single && !load && {resume:{}})}
      }});
    } else if (['session/new','session/resume','session/load'].includes(method)) {
      resumed=method!=='session/new';
      if (params.cwd!==process.cwd() || params.mcpServers.length) process.exit(5);
      if (resumed && (single || params.sessionId!==sessionId || load!==(method==='session/load'))) process.exit(6);
      if (resumed && load) chunk('replayed');
      const settings=legacy ? {models:{availableModels:[{modelId:'alternate'}]},
        modes:{currentModeId:'plan',availableModes:[{id:'edit'}]}} : {configOptions:options()};
      reply(id,{...settings,...(!resumed && {sessionId})});
    } else if (method==='session/set_config_option') {
      const key=params.configId.slice(4);
      current[key]=params.value;
      if (args.includes('reset') && key==='model') current.mode='edit';
      trace(key+'='+params.value);
      reply(id,{configOptions:options()});
    } else if (method==='session/set_model' || method==='session/set_mode' || method==='session/close') {
      reply(id,{});
    } else if (method==='session/prompt') {
      pending=id;
      const input=params.prompt[0].text;
      if (params.sessionId!==sessionId) process.exit(7);
      if (input==='hang') continue;
      if (input==='deny') {
        send({method:'session/request_permission',id:'ask',params:{sessionId,options:[]}});
        continue;
      }
      if (input==='malformed') { console.log('not json'); continue; }
      if (input==='crash') { console.error('private diagnostic'); process.exit(1); }
      if (input==='progress') {
        chunk('working');
        update({sessionUpdate:'tool_call',title:'Reading a file'});
        await sleep(350);
      }
      chunk('other','other-session');
      update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private'}});
      chunk(resumed ? 'next: ' : 'answer: ');
      chunk(input);
      reply(id,{stopReason:input==='partial'?'max_tokens':'end_turn'});
    } else if (method==='session/cancel') reply(pending,{stopReason:'cancelled'});
    else if (id==='ask' && result?.outcome?.outcome==='cancelled') {
      send({id:'read',method:'fs/read_text_file',params:{sessionId,path:'/private'}});
    } else if (id==='read' && error?.code===-32601) {
      chunk('denied');
      reply(pending,{stopReason:'end_turn'});
    } else process.exit(8);
  }
}
