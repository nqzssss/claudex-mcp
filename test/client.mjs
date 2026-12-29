import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export async function connect(env={}) {
  const cmd = fileURLToPath(new URL('../bin/claudex-subagents.mjs',import.meta.url));
  const child = spawn(process.execPath,[cmd],{env:{...process.env,...env},stdio:['pipe','pipe','inherit']});
  let id = 0;
  const pending = new Map();
  const send = msg => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  const closed = new Promise(resolve=>child.on('close',resolve));
  // Fail open requests with the server. Their timers would delay the exit.
  closed.then(()=>{
    for (const finish of pending.values()) finish({error:{message:'Server stopped'}});
    pending.clear();
  });
  function rpc(method,params) {
    return new Promise((resolve,reject)=>{
      const key = ++id;
      const timer = setTimeout(()=>{child.kill();reject(Error(method+' timed out'));},75000);
      pending.set(key,msg=>{
        clearTimeout(timer);
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result);
      });
      send({id:key,method,params});
    });
  }
  createInterface({input:child.stdout}).on('line',line=>{
    const msg = JSON.parse(line);
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  });
  const welcome = await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'smoke',version:'1'}});
  send({method:'notifications/initialized'});
  const call = (name,args={})=>rpc('tools/call',{name,arguments:args});
  async function tool(name,args) {
    const response = await call(name,args);
    if (response.isError) throw Error(response.structuredContent?.error || response.content[0].text);
    return response.structuredContent;
  }
  // Cancels the request sent last, as a host does when the user presses Esc.
  const abort = ()=>send({method:'notifications/cancelled',params:{requestId:id}});
  return {rpc,welcome,call,tool,abort,kill:()=>child.kill('SIGKILL'),async close(){child.stdin.end();await closed;}};
}
