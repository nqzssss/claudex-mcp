#!/usr/bin/env node
import { setup,cleanup,serverName,version } from '../lib/store.mjs';
import { child,callTool,definitions,instructions } from '../lib/tools.mjs';
import { observe,statusLineLimits } from '../lib/quota.mjs';
import { selfUpdate } from '../lib/update.mjs';

const usage = `${serverName} ${version} runs an MCP server over stdio. Your MCP host starts it.

  --version     Print the installed version
  --update      Update this checkout and keep your settings
  --statusline  Record quotas from Claude status line JSON on stdin
  --help        Show this help`;
if (process.argv[2] === '--statusline') {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try {
    setup();
    await observe('claude',statusLineLimits(JSON.parse(input)),'status-line');
  } catch (e) { console.error(serverName+': '+e.message); process.exitCode = 1; }
} else if (process.argv[2] === '--help') {
  console.log(usage);
} else if (process.argv[2] === '--version') {
  console.log(version);
} else if (process.argv[2] === '--update') {
  try { console.log(selfUpdate()); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
} else if (process.argv[2]) {
  console.error('Unknown option '+process.argv[2]+'\n'+usage);
  process.exitCode = 2;
} else {
  setup();
  // A settings mistake must reach the user as a tool error, not as a server
  // that never connects.
  if (!child) try { cleanup(); } catch {}
  serve();
}

function serve() {
  const serverInfo = {name:serverName,version};
  const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
  const modern = '2026-07-28';
  const hints = {ttlMs:60000,cacheScope:'private'};
  const controllers = new Map();
  let initialized = false,closed = false;
  function send(id,response) {
    if (!closed) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...response})+'\n');
  }
  async function handle(msg) {
    const {id,method,params={}} = msg || {};
    const error = (code,message,data) => send(id ?? null,{error:{code,message,data}});
    if (msg?.jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600,'Invalid request');
    if (id === undefined) {
      if (method === 'notifications/initialized') initialized = true;
      if (method === 'notifications/cancelled') controllers.get(params?.requestId)?.abort();
      return;
    }
    if (!['number','string'].includes(typeof id)) return send(null,{error:{code:-32600,message:'Invalid id'}});
    const version = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
    const result = payload => send(id,{result:version === modern ? {resultType:'complete',...payload,_meta:{'io.modelcontextprotocol/serverInfo':serverInfo}} : payload});
    if (version && version !== modern) return error(-32022,'Unsupported protocol version',{supported:[modern],requested:version});
    if (method === 'server/discover') return result({supportedVersions:[modern],capabilities:{tools:{}},instructions,...hints});
    if (method === 'initialize') return result({protocolVersion:versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities:{tools:{}},serverInfo,instructions});
    if (method === 'ping') return result({});
    if (!initialized && version !== modern) return error(-32000,'Initialize first');
    if (method === 'tools/list') return result({tools:definitions,...(version ? hints : {})});
    if (method !== 'tools/call') return error(-32601,'Method not found');
    if (controllers.has(id)) return error(-32600,'Duplicate request id');
    const controller = new AbortController();
    controllers.set(id,controller);
    try { result(await callTool(params?.name,params?.arguments ?? {},controller.signal)); }
    catch (e) { result({content:[{type:'text',text:e.message}],isError:true}); }
    finally { controllers.delete(id); }
  }
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data',chunk=>{
    buffer+=chunk;
    let pos;
    while ((pos=buffer.indexOf('\n'))>=0) {
      const line = buffer.slice(0,pos);
      buffer = buffer.slice(pos+1);
      if (!line.trim()) continue;
      try {
        if (line.length>2000000) throw Error();
        void handle(JSON.parse(line)).catch(()=>send(null,{error:{code:-32603,message:'Internal error'}}));
      } catch { send(null,{error:{code:-32700,message:'Invalid input'}}); }
    }
    if (buffer.length>2000000) { process.stdin.destroy(); shutdown(); }
  });
  function shutdown() {
    closed = true;
    for (const c of controllers.values()) c.abort();
    process.stdin.destroy();
  }
  process.stdin.on('end',shutdown);
  process.stdout.on('error',shutdown);
  process.on('SIGTERM',shutdown);
  process.on('SIGINT',shutdown);
}
