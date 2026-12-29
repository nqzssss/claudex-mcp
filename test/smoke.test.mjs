import { test, after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer as httpServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { connect } from './client.mjs';
import { claudeLimits,codexLimits } from '../lib/quota.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'claudex-test-'));
const cwd = fs.realpathSync(tmp);
const mock = fileURLToPath(new URL('./mock-cli.mjs',import.meta.url));
const prefs = {path:mock};
const config = {providers:{claude:prefs,agy:prefs,codex:prefs},roots:[cwd]};
fs.writeFileSync(path.join(tmp,'providers.json'),JSON.stringify(config));
const env = {CLAUDEX_HOME:tmp};
const log = ()=>fs.readFileSync(path.join(tmp,'operations.txt'),'utf8').trim().split(/\r?\n/);
const task = {cwd,target:'claude/opus5-6/xhigh',prompt:'hello'};
let client;
before(async()=>{client=await connect(env);});
after(async()=>{
  await client?.close();
  try { fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}); }
  catch (e) { if (process.platform!=='win32') throw e; } // a stopped mock can still hold the folder
});
test('legacy and sessionless discovery expose the same six tools',async()=>{
  const names = ['run','wait','message','status','refresh','cancel'];
  assert.equal(client.welcome.protocolVersion,'2025-11-25');
  const {version}=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url)));
  assert.deepEqual(client.welcome.serverInfo,{name:'claudex-subagents',version});
  assert.match(client.welcome.instructions,/Claudex Subagents/);
  assert.deepEqual((await client.rpc('tools/list',{})).tools.map(t=>t.name),names);
  const _meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28'};
  for (const method of ['server/discover','tools/list']) {
    const r=await client.rpc(method,{_meta});
    assert.equal(r.cacheScope,'private');
    assert.equal(r.resultType,'complete');
    if (r.tools) assert.deepEqual(r.tools.map(t=>t.name),names);
  }
});
test('status only reads account metadata, never starts a session or calls a model',async()=>{
  const r = await client.tool('status');
  assert.deepEqual(log().filter(m=>m!=='initialized').sort(),['account/rateLimits/read','account/read','auth','initialize','usage']);
  assert.equal(r.providers[1].quota[0].remaining,28);
  assert.equal(r.providers[2].quota[1].remaining,null);
  assert.deepEqual(r.notices.map(n=>n.threshold),[50,25]);
  const again=await client.tool('status');
  assert.equal(again.notices,undefined);
  const before=log();
  await client.tool('status',{offline:true});
  assert.deepEqual(log(),before);
});
test('native model and alias discovery with effort validation',async()=>{
  const r=await client.tool('refresh',{scope:'models'});
  assert.equal(r.providers[0].models[0].id,'claude-opus-5-6');
  assert.deepEqual(r.providers[2].models[0].efforts,['low']);
  await assert.rejects(client.tool('run',{...task,target:'claude/opus/max'}),/Unavailable/);
  assert.ok(!log().includes('turn'));
});
test('rejects unknown flags, unsafe paths and empty batch calls',async()=>{
  await assert.rejects(client.tool('run',{...task,flags:{exec:'echo bad'}}),/Unknown/);
  await assert.rejects(client.tool('run',{...task,flags:{web_search:'live'}}),/Unsupported/);
  await assert.rejects(client.tool('run',{...task,cwd:path.dirname(cwd)}),/permitted/);
  await assert.rejects(client.tool('wait',{run_id:'../unsafe'}),/Invalid/);
  await assert.rejects(client.tool('wait',{run_ids:[]}),/Invalid/);
});
test('durable run, JSON and Unicode reply, idempotent retry, bounded replay',async()=>{
  const args={...task,prompt:'你好 🌍\n"hello" $HOME',idempotency_key:'first',wait_seconds:0};
  const {run_id}=await client.tool('run',args);
  await client.close();
  client=await connect(env);
  const r=await client.call('wait',{run_id});
  assert.equal(r.content[0].text,args.prompt);
  assert.equal(r.structuredContent.status,'done');
  assert.equal((await client.tool('run',args)).run_id,run_id);
  await assert.rejects(client.tool('run',{...args,prompt:'other'}),/already used/);
  const replay=await client.tool('wait',{run_id,after:r.structuredContent.cursor});
  assert.deepEqual(replay.events,[]);
  assert.equal(replay.text,undefined);
  assert.equal(log().filter(x=>x==='turn').length,1);
});
test('questions require the correct reply ID and retain the same session',async()=>{
  const q=await client.tool('run',{...task,prompt:'ask'});
  assert.equal(q.status,'question');
  const req={run_id:q.run_id,text:'green',message_id:'abc'};
  await assert.rejects(client.tool('message',{...req,reply_to:2}),/no longer pending/);
  const sent=await client.tool('message',{...req,reply_to:q.reply_to});
  assert.equal(sent.delivery,'resuming');
  assert.equal((await client.tool('message',{...req,reply_to:q.reply_to})).duplicate,true);
  const r=await client.tool('wait',{run_id:q.run_id,after:q.cursor});
  assert.equal(r.text,'resumed: green');
});
test('queued messages are applied in order and each turn gets a receipt',async()=>{
  const {run_id}=await client.tool('run',{...task,prompt:'delay',wait_seconds:0});
  assert.equal((await client.tool('message',{run_id,text:'next'})).delivery,'queued');
  let r;
  do { r=await client.tool('wait',{run_id,after:r?.cursor || 0}); } while(r.status==='running');
  assert.equal(r.text,'resumed: next');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp,'runs',run_id,'turn-1.json'))).text,'delay');
});
test('malformed provider output fails closed',async()=>{
  await assert.rejects(client.tool('run',{...task,prompt:'malformed'}),/structured answer/);
});
test('restricted child has no delegation tools',async()=>{
  const child=await connect({...env,CLAUDEX_PARENT_ID:'0'.repeat(32),CLAUDEX_PARENT_TOKEN:'wrong'});
  try {
    assert.deepEqual((await child.rpc('tools/list',{})).tools.map(t=>t.name),['message']);
    await assert.rejects(child.tool('run',task),/Unknown tool/);
    await assert.rejects(child.tool('message',{text:'hello'}));
  } finally {await child.close();}
});
test('cancellation is repeatable and batch results are independent',async()=>{
  const {run_id}=await client.tool('run',{...task,prompt:'hang',wait_seconds:0});
  await client.tool('cancel',{run_id});
  assert.equal((await client.tool('wait',{run_id})).status,'cancelled');
  assert.equal((await client.tool('cancel',{run_id})).status,'cancelled');
  const batch=await client.tool('wait',{run_ids:[run_id,'0'.repeat(32)]});
  assert.deepEqual(batch.runs.map(r=>r.status),['cancelled','error']);
});
test('concurrent retries start a single worker, even across independent MCP connections',async()=>{
  const second=await connect(env);
  try {
    const args={...task,idempotency_key:'shared-key',prompt:'shared worker'};
    const count=log().filter(x=>x==='turn').length;
    const [a,b]=await Promise.all([client.tool('run',args),second.tool('run',args)]);
    assert.equal(a.run_id,b.run_id);
    assert.equal(log().filter(x=>x==='turn').length,count+1);
  } finally {await second.close();}
});
test('a provider account change invalidates a cached reading',async()=>{
  const f=path.join(tmp,'quota.json');
  const cache=JSON.parse(fs.readFileSync(f));
  cache.claude={account:'other',windows:[{group:'claude',window:'weekly',remaining:52,alerted:[]}]};
  fs.writeFileSync(f,JSON.stringify(cache));
  const result=await client.tool('status',{provider:'claude'});
  assert.deepEqual(result.providers[0].quota,[]);
});
test('stale and expired windows never generate alerts or imply a fresh balance',async()=>{
  const f=path.join(tmp,'quota.json');
  const cache=JSON.parse(fs.readFileSync(f));
  const row={group:'claude',window:'weekly',remaining:2,alerted:[],observed_at:'2000-01-01T00:00:00Z'};
  cache.claude.windows=[row,{...row,window:'5h',resets_at:'2000-01-01T01:00:00Z'}];
  fs.writeFileSync(f,JSON.stringify(cache));
  const data=await client.tool('status',{provider:'claude'});
  assert.equal(data.providers[0].quota[0].stale,true);
  assert.equal(data.providers[0].quota[1].remaining,null);
  assert.equal(data.notices,undefined);
});
test('offline rollover ignores truncated JSON and never exposes rollout text',async()=>{
  const codeHome=path.join(tmp,'mock-home'),folder=path.join(codeHome,'sessions','2026','01','01');
  fs.mkdirSync(folder,{recursive:true});
  const event={timestamp:'2026-01-01T01:00:00Z',payload:{rate_limits:{primary:{used_percent:37,window_minutes:300}},text:'secret fixture'}};
  fs.writeFileSync(path.join(folder,'rollout-sample.jsonl'),JSON.stringify(event)+'\n{"rate_limits":');
  const f=path.join(tmp,'quota.json'),cache=JSON.parse(fs.readFileSync(f));
  delete cache.codex;
  fs.writeFileSync(f,JSON.stringify(cache));
  const offline=await connect({...env,CODEX_HOME:codeHome});
  try {
    const data=await offline.call('status',{provider:'codex',offline:true});
    const [window]=data.structuredContent.providers[0].quota;
    assert.equal(window.remaining,63);
    assert.equal(window.stale,true);
    assert.ok(!JSON.stringify(data).includes('secret fixture'));
  } finally {await offline.close();}
});
for (const [provider,target] of Object.entries({claude:task.target,codex:'codex/test/high',agy:'agy/gemini-test-low'})) {
  test(provider+' applies a live correction before the first turn finishes',{timeout:15000},async()=>{
    const root=fs.mkdtempSync(path.join(tmp,'steer-'));
    const executable=fileURLToPath(new URL('./steer-cli.mjs',import.meta.url));
    fs.writeFileSync(path.join(root,'providers.json'),JSON.stringify({providers:{[provider]:{path:executable}}}));
    const local=await connect({CLAUDEX_HOME:root,TEST_PROVIDER:provider,HOME:root,USERPROFILE:root});
    const trace=()=>fs.readFileSync(path.join(root,'trace'),'utf8');
    let run_id;
    try {
      ({run_id}=await local.tool('run',{...task,target,prompt:'Red',wait_seconds:0}));
      for (let i=0;i<150;i++) {
        if (fs.existsSync(path.join(root,'trace')) && trace().includes('ready')) break;
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.match(trace(),/ready/);
      const request={run_id,text:'BLUE',message_id:'color'};
      await local.tool('message',request);
      assert.ok((await local.tool('message',request)).duplicate);
      let r;
      const events=[];
      do {
        r=await local.tool('wait',{run_id,after:r?.cursor || 0,wait_seconds:3});
        events.push(...r.events);
        assert.ok(r.events.length || r.status!=='running','No live delivery before the original prompt ended');
      } while (r.status==='running');
      assert.equal(r.text,'BLUE');
      assert.equal(r.turn,1);
      assert.deepEqual(events.map(e=>e.kind),['delivered','final']);
      assert.equal(events[0].message_id,'color');
      assert.equal(trace().split('\n').filter(x=>x==='ready').length,1);
      if (provider==='agy') assert.equal(trace().split('\n').filter(x=>x==='session/prompt').length,2);
    } finally {
      if (run_id) await local.call('cancel',{run_id});
      await local.close();
    }
  });
}
test('a pending Claude acknowledgment cannot block cancellation',{timeout:10000},async()=>{
  const root=fs.mkdtempSync(path.join(tmp,'cancel-'));
  const executable=fileURLToPath(new URL('./steer-cli.mjs',import.meta.url));
  fs.writeFileSync(path.join(root,'providers.json'),JSON.stringify({providers:{claude:{path:executable}}}));
  const local=await connect({CLAUDEX_HOME:root,TEST_PROVIDER:'claude'});
  try {
    const {run_id}=await local.tool('run',{...task,wait_seconds:0});
    await local.tool('message',{run_id,text:'hold'});
    const trace=path.join(root,'trace');
    for (let i=0;i<150;i++) {
      if (fs.existsSync(trace) && fs.readFileSync(trace,'utf8').includes('live')) break;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    await local.tool('cancel',{run_id});
    assert.match(fs.readFileSync(trace,'utf8'),/live/);
    const result=await local.tool('wait',{run_id,wait_seconds:4});
    assert.equal(result.status,'cancelled');
    assert.ok(!result.events.some(e=>e.kind==='delivered'));
  } finally {await local.close();}
});

// Failure handling. Each case gets its own state directory.
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function isolated(executable,fn,extra={}) {
  const root=fs.mkdtempSync(path.join(tmp,'fail-'));
  const file=fileURLToPath(new URL(executable,import.meta.url));
  fs.writeFileSync(path.join(root,'providers.json'),JSON.stringify({providers:{claude:{path:file},codex:{path:file},agy:{path:file}},...extra.config}));
  const settings={CLAUDEX_HOME:root,...extra.env};
  const local=await connect(settings);
  const manifest=id=>path.join(root,'runs',id,'manifest.json');
  const seen=async(name,text)=>{
    for (let i=0;i<150;i++) {
      try { if (fs.readFileSync(path.join(root,name),'utf8').split('\n').includes(text)) return; } catch {}
      await sleep(20);
    }
    assert.fail('The mock never reported '+text);
  };
  try { await fn({root,local,settings,manifest,seen}); } finally { await local.close(); }
}
const finished=async(connection,run_id)=>{
  let r,after=0;
  do { r=(await connection.call('wait',{run_id,after,wait_seconds:5})).structuredContent; after=r.cursor; } while (r.status==='running');
  return r;
};
// Separate state makes these safe to run side by side.
describe('failure handling',{concurrency:4},()=>{
test('a killed worker is closed, refuses messages and expires',()=>isolated('./mock-cli.mjs',async({local,settings,manifest,seen})=>{
  const {run_id}=await local.tool('run',{...task,prompt:'hang',wait_seconds:0});
  await seen('operations.txt','turn');
  const state=()=>JSON.parse(fs.readFileSync(manifest(run_id)));
  process.kill(state().pid,'SIGKILL');
  while ((await local.call('status',{run_id})).structuredContent.status==='running') await sleep(20);
  await assert.rejects(local.tool('message',{run_id,text:'hello'}),/closed/);
  assert.equal((await local.call('cancel',{run_id})).structuredContent.status,'error');
  // A PID can be reused. An old record must not look alive or stay forever.
  const old={...state(),status:'running',pid:process.pid,updated_at:'2000-01-01T00:00:00Z'};
  fs.writeFileSync(manifest(run_id),JSON.stringify(old));
  assert.equal((await local.call('status',{run_id})).structuredContent.status,'error');
  await (await connect(settings)).close();
  assert.ok(!fs.existsSync(manifest(run_id)));
}));
test('a prompt cut short by a killed server never runs as a complete task',()=>isolated('./mock-cli.mjs',async({root,local,settings})=>{
  const prompt='\u4f60'.repeat(250000);
  local.rpc('tools/call',{name:'run',arguments:{...task,prompt,wait_seconds:0}}).catch(()=>{});
  const find=()=>fs.readdirSync(path.join(root,'runs')).find(n=>/^[0-9a-f]{32}$/.test(n) && fs.existsSync(path.join(root,'runs',n,'manifest.json')));
  while (!find()) await sleep(2);
  local.kill();
  const next=await connect(settings);
  try {
    const r=await finished(next,find());
    if (r.status==='done') assert.equal(r.text.length,prompt.length);
    else assert.match(r.error,/cut short/);
  } finally {await next.close();}
}));
test('a leftover process holding provider output cannot block the answer',{timeout:10000},()=>isolated('./mock-cli.mjs',async({local})=>{
  const {run_id}=await local.tool('run',{...task,prompt:'orphan',wait_seconds:0});
  assert.equal((await finished(local,run_id)).text,'orphan');
}));
test('a correction Codex refuses is delivered as the next turn',{timeout:10000},()=>isolated('./steer-cli.mjs',async({local,seen})=>{
  const {run_id}=await local.tool('run',{...task,target:'codex/test/high',wait_seconds:0});
  await seen('trace','ready');
  await local.tool('message',{run_id,text:'late'});
  const r=await finished(local,run_id);
  assert.equal(r.text,'late');
  assert.equal(r.turn,2);
},{env:{TEST_PROVIDER:'codex'}}));
test('a busy quota cache cannot hide a started run',{timeout:15000},()=>isolated('./mock-cli.mjs',async({root,local,seen})=>{
  const pending=local.tool('run',{...task,prompt:'pause',wait_seconds:5});
  await seen('operations.txt','turn');
  const lock=path.join(root,'quota.json.lock');
  fs.mkdirSync(lock);
  fs.utimesSync(lock,new Date(),new Date(Date.now()+60000)); // never expires here
  try { assert.equal((await pending).text,'pause'); } finally { fs.rmdirSync(lock); }
}));
test('requested effort wins and tokens stay out of the CLI',()=>isolated('./mock-cli.mjs',async({local})=>{
  assert.equal((await local.tool('run',{...task,prompt:'env'})).text,'xhigh none none none');
},{env:{CLAUDE_CODE_EFFORT_LEVEL:'low',CLAUDE_CODE_MESSAGING_TOKEN:'host',CODEX_API_KEY:'key'}}));
test('a missing root or an interrupted launch does not block other work',()=>isolated('./mock-cli.mjs',async({root,local})=>{
  const {createHash}=await import('node:crypto');
  fs.mkdirSync(path.join(root,'runs',createHash('sha256').update('run:k').digest('hex').slice(0,32)));
  assert.equal((await local.tool('run',{...task,idempotency_key:'k'})).text,'hello');
},{config:{roots:[path.join(tmp,'not-mounted'),cwd]}}));
test('usage above the limit counts as nothing remaining',()=>{
  assert.equal(claudeLimits({rateLimitType:'five_hour',utilization:1.02})[0].remaining,0);
  assert.equal(codexLimits({rateLimits:{primary:{usedPercent:101}}})[0].remaining,0);
});
test('the documented launcher and both previous launchers use the same entry point',()=>{
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url)));
  assert.equal(pkg.bin,'bin/claudex-subagents.mjs');
  for (const file of [pkg.bin,'bin/claudex-mcp.mjs','bin/promptskiff-mcp.mjs']) {
    const bin=fileURLToPath(new URL('../'+file,import.meta.url));
    const r=spawnSync(process.execPath,[bin,'--help'],{input:'',encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    assert.ok(r.stdout.startsWith(pkg.name+' '+pkg.version+' runs an MCP server'),file);
  }
});
test('unknown options fail instead of waiting for input',()=>{
  const bin=fileURLToPath(new URL('../bin/claudex-mcp.mjs',import.meta.url));
  const cli=(option,input='')=>spawnSync(process.execPath,[bin,option],{input,env:{...process.env,...env},encoding:'utf8'});
  assert.equal(cli('--unknown').status,2);
  const broken=cli('--statusline','{');
  assert.equal(broken.status,1);
  assert.equal(broken.stdout,'');
  assert.equal(broken.stderr.trim().split('\n').length,1);
});
test('status locates a run and the debug log is off by default',()=>isolated('./mock-cli.mjs',async({root,local})=>{
  const {run_id}=await local.tool('run',task);
  const r=await local.call('status',{run_id});
  assert.equal(r.structuredContent.session_id,'mock-session');
  assert.equal(r.structuredContent.folder,path.join(root,'runs',run_id));
  assert.match(r.content[1].text,/session mock-session · folder /);
  assert.ok(!fs.existsSync(path.join(r.structuredContent.folder,'debug.log')));
}));
test('the debug log records the exchange without tokens, accounts or CLI configuration',()=>isolated('./steer-cli.mjs',async({root,local,manifest})=>{
  const {run_id}=await local.tool('run',{...task,target:'codex/test/high',prompt:'late'});
  assert.equal(JSON.parse(fs.readFileSync(manifest(run_id))).status,'done');
  const file=path.join(root,'runs',run_id,'debug.log');
  const text=fs.readFileSync(file,'utf8');
  for (const part of ['Turn 1 with codex/test/high','send {"jsonrpc":"2.0","id":','"method":"turn/start"','"method":"turn/completed"','exit code 0']) assert.ok(text.includes(part),part);
  assert.ok(text.includes('"result":"[omitted]"'));
  assert.doesNotMatch(text,/secret-|CLAUDEX_PARENT_TOKEN":"(?!\[redacted\])/);
  if (process.platform!=='win32') assert.equal(fs.statSync(file).mode & 0o777,0o600);
},{env:{TEST_PROVIDER:'codex'},config:{debug:true}}));
test('the update command fast-forwards, keeps settings and protects local changes',()=>isolated('./mock-cli.mjs',async({root})=>{
  const repo=fileURLToPath(new URL('..',import.meta.url));
  const origin=path.join(root,'origin'),copy=path.join(root,'copy');
  const emptyConfig=path.join(root,'gitconfig');
  fs.writeFileSync(emptyConfig,'');
  const run=(command,args,cwd)=>spawnSync(command,args,{cwd,encoding:'utf8',env:{...process.env,CLAUDEX_HOME:root,GIT_CONFIG_GLOBAL:emptyConfig,GIT_CONFIG_NOSYSTEM:'1'}});
  const git=(cwd,...args)=>{
    const r=run('git',['-c','user.name=t','-c','user.email=t@example.invalid',...args],cwd);
    assert.equal(r.status,0,r.stderr);
  };
  const update=()=>run(process.execPath,['bin/claudex-subagents.mjs','--update'],copy);
  for (const item of ['bin','lib','package.json']) fs.cpSync(path.join(repo,item),path.join(origin,item),{recursive:true});
  assert.match(run(process.execPath,['bin/claudex-mcp.mjs','--update'],origin).stderr,/not a Git checkout/);
  git(origin,'init','-q');
  git(origin,'add','.');
  git(origin,'commit','-qm','first');
  git(root,'clone','-q',origin,copy);
  const current=update();
  assert.match(current.stdout,/Already up to date/,current.stderr);
  // A copy inside someone else's repository must not update that repository.
  const nested=path.join(copy,'vendor');
  for (const item of ['bin','lib','package.json']) fs.cpSync(path.join(repo,item),path.join(nested,item),{recursive:true});
  assert.match(run(process.execPath,['bin/claudex-mcp.mjs','--update'],nested).stderr,/not its own Git checkout/);
  const next=JSON.parse(fs.readFileSync(path.join(origin,'package.json')));
  next.version='99.0.0';
  fs.writeFileSync(path.join(origin,'package.json'),JSON.stringify(next));
  git(origin,'commit','-qam','second');
  const file=path.join(copy,'lib','tools.mjs'),original=fs.readFileSync(file);
  fs.appendFileSync(file,'// mine\n');
  const refused=update();
  assert.equal(refused.status,1);
  assert.match(refused.stderr,/local changes/);
  assert.match(fs.readFileSync(file,'utf8'),/mine/);
  fs.writeFileSync(file,original);
  const settings=fs.readFileSync(path.join(root,'providers.json'),'utf8');
  const updated=update();
  assert.match(updated.stdout,/to 99\.0\.0/,updated.stderr);
  assert.match(updated.stdout,/Restart your apps/);
  assert.equal(run(process.execPath,['bin/claudex-mcp.mjs','--version'],copy).stdout.trim(),'99.0.0');
  assert.equal(fs.readFileSync(path.join(root,'providers.json'),'utf8'),settings);
}));
test('quota problems never refuse a run',{timeout:25000},()=>isolated('./steer-cli.mjs',async({root,local})=>{
  await local.call('refresh',{scope:'models'});
  const lock=path.join(root,'quota.json.lock');
  fs.mkdirSync(lock);
  fs.utimesSync(lock,new Date(),new Date(Date.now()+60000));
  try {
    const started=await Promise.all(['claude/opus/low','codex/test/high','agy/gemini-test-low'].map(target=>
      local.tool('run',{...task,target,wait_seconds:0})));
    for (const {run_id} of started) {
      assert.match(run_id,/^[0-9a-f]{32}$/);
      await local.call('cancel',{run_id});
    }
  } finally { fs.rmdirSync(lock); }
},{env:{TEST_USAGE:'fail'}}));
test('a settings mistake is reported by the tools',()=>isolated('./mock-cli.mjs',async({root,settings})=>{
  fs.writeFileSync(path.join(root,'providers.json'),'{"debug": true "roots": []}');
  const next=await connect(settings);
  try { await assert.rejects(next.tool('status'),/Cannot read providers.json \(invalid JSON\)/); } finally { await next.close(); }
}));
test('a CLI that does not exit after answering cannot hold the answer',{timeout:15000},()=>isolated('./mock-cli.mjs',async({local})=>{
  const {run_id}=await local.tool('run',{...task,prompt:'linger',wait_seconds:0});
  assert.equal((await finished(local,run_id)).text,'linger');
}));
test('Antigravity explains a refused action, and old worker profiles are removed',()=>{
  const home=fs.mkdtempSync(path.join(tmp,'home-')),base=path.join(home,'.gemini','antigravity-cli');
  for (const name of ['claudex-old123','claudex-new123','claudex-notes']) fs.mkdirSync(path.join(base,name),{recursive:true});
  for (const name of ['claudex-old123','claudex-notes']) fs.utimesSync(path.join(base,name),new Date(0),new Date(0));
  return isolated('./steer-cli.mjs',async({local})=>{
    const {run_id}=await local.tool('run',{...task,target:'agy/gemini-test-low',prompt:'forbidden',wait_seconds:0});
    const r=await finished(local,run_id);
    assert.equal(r.text,'explained',r.error);
    assert.equal(r.turn,1);
    assert.deepEqual(fs.readdirSync(base).sort(),['claudex-new123','claudex-notes']);
  },{env:{TEST_PROVIDER:'agy',HOME:home,USERPROFILE:home}});
});
test('a CLI that needs Node starts under a minimal PATH',{skip:process.platform==='win32'},()=>{
  const script=path.join(tmp,'npm-style-cli');
  fs.writeFileSync(script,'#!/usr/bin/env node\nimport('+JSON.stringify(new URL('./mock-cli.mjs',import.meta.url).href)+');\n',{mode:0o755});
  return isolated('./mock-cli.mjs',async({local})=>{
    const r=await local.tool('status',{provider:'codex'});
    assert.equal(r.providers[0].subscription,'signed in',r.providers[0].error);
  },{env:{PATH:'/usr/bin:/bin'},config:{providers:{codex:{path:script}}}});
});
test('cancelling Antigravity during a correction does not report it as delivered',{timeout:15000},()=>{
  const home=fs.mkdtempSync(path.join(tmp,'home-'));
  return isolated('./steer-cli.mjs',async({local,seen})=>{
    const {run_id}=await local.tool('run',{...task,target:'agy/gemini-test-low',wait_seconds:0});
    await seen('trace','ready');
    await local.tool('message',{run_id,text:'hold'});
    await seen('trace','held');
    await local.tool('cancel',{run_id});
    await finished(local,run_id);
    const r=await local.tool('status',{run_id});
    assert.equal(r.status,'cancelled');
    assert.deepEqual(r.events.map(e=>e.kind),['rejected','cancelled']);
  },{env:{TEST_PROVIDER:'agy',HOME:home,USERPROFILE:home}});
});
test('a run cancelled before it starts launches no worker',()=>isolated('./mock-cli.mjs',async({root,local})=>{
  const pending=local.call('run',{...task,wait_seconds:0});
  local.abort();
  const r=await pending;
  assert.equal(r.isError,true);
  assert.match(r.content[0].text,/Cancelled before/);
  assert.deepEqual(fs.readdirSync(path.join(root,'runs')),[]);
}));
test('a Codex crash keeps its own error',()=>isolated('./steer-cli.mjs',async({local})=>{
  const {run_id}=await local.tool('run',{...task,target:'codex/test/high',prompt:'crash',wait_seconds:0});
  assert.match((await finished(local,run_id)).error,/disk full/);
},{env:{TEST_PROVIDER:'codex'}}));
test('notices fire again after a reset without a reset time',()=>isolated('./mock-cli.mjs',async({root,local})=>{
  const file=path.join(root,'quota.json');
  assert.deepEqual((await local.tool('status',{provider:'codex'})).notices.map(n=>n.threshold),[50]);
  const edit=fn=>{const c=JSON.parse(fs.readFileSync(file)); fn(c.codex.windows[0]); fs.writeFileSync(file,JSON.stringify(c));};
  // The mock always reports 28% left. Mark a lower level as already fired.
  edit(w=>{w.alerted=[50,25];});
  await local.tool('status',{provider:'codex'});
  edit(w=>assert.deepEqual(w.alerted,[50]));
}));
});

const harnessCLI = fileURLToPath(new URL('./harness-cli.mjs',import.meta.url));
const harnessTest = fn => isolated('./mock-cli.mjs',async ctx=>{
  const file = path.join(ctx.root,'harnesses.json');
  const log = path.join(ctx.root,'calls');
  const configure = harnesses => fs.writeFileSync(file,JSON.stringify({harnesses}));
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s)) : [];
  configure({dsh:{path:harnessCLI},opencode:{path:harnessCLI,models:['vendor/model']},
    review:{path:harnessCLI,read_args:['--safe','--model','{model}'],models:['large','small']}});
  await fn({...ctx,configure,calls});
},{env:{DEEPSEEK_API_KEY:'fake',OPENCODE_API_KEY:'fake'}});

describe('registered harness workers',{concurrency:3},()=>{
test('a fresh install finds both CLIs by name with a desktop PATH and no registry',async()=>{
  const home=fs.mkdtempSync(path.join(tmp,'cli-home-'));
  const fixture=new URL('./harness-cli.mjs',import.meta.url).href;
  for (const name of ['dsh','opencode']) {
    const bin=path.join(home,name==='dsh' ? '.local' : '.opencode','bin');
    fs.mkdirSync(bin,{recursive:true});
    if (process.platform==='win32') {
      fs.writeFileSync(path.join(bin,name+'.cmd'),'exit /b 1');
      const js=path.join(bin,'node_modules',name==='dsh' ? '@deepseek-ai/dsh/lib/bin.js' : '@opencode/cli/bin/opencode.cjs');
      fs.mkdirSync(path.dirname(js),{recursive:true});
      fs.writeFileSync(js,'import('+JSON.stringify(fixture)+');');
    } else {
      fs.writeFileSync(path.join(bin,name),'#!/usr/bin/env node\nimport('+JSON.stringify(fixture)+');\n',{mode:0o755});
    }
  }
  await isolated('./mock-cli.mjs',async({local,root})=>{
    const file=path.join(root,'harnesses.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),{harnesses:{}});
    fs.unlinkSync(file);
    for (const target of ['dsh','opencode']) {
      const {providers:[info]}=await local.tool('refresh',{provider:target});
      assert.equal(info.installed,true,target);
      assert.equal((await local.tool('run',{...task,target})).text,task.prompt);
    }
    fs.writeFileSync(file,JSON.stringify({harnesses:{dsh:{enabled:false}}}));
    await assert.rejects(local.tool('run',{...task,target:'dsh'}),/disabled/);
    assert.equal((await local.tool('run',{...task,target:'opencode'})).text,task.prompt);
  },{env:{HOME:home,USERPROFILE:home,PATH:home}});
});
test('registry changes are visible without restarting or invoking a worker',()=>harnessTest(async({local,calls,configure})=>{
  const r = await local.tool('status',{offline:true,include_models:true});
  assert.deepEqual(r.providers.map(p=>p.provider),['claude','codex','agy','dsh','opencode','review']);
  assert.deepEqual(r.providers.at(-1).access,['read']);
  assert.equal(r.providers.at(-1).resumable,false);
  const [p] = (await local.tool('refresh',{provider:'opencode'})).providers;
  assert.equal(p.installed,true);
  assert.equal(p.resumable,true);
  assert.equal(p.models[0].id,'vendor/model');
  assert.deepEqual(p.quota,[]);
  configure({dsh:{path:harnessCLI,enabled:false}});
  assert.equal((await local.tool('status',{provider:'dsh'})).providers[0].installed,false);
  await assert.rejects(local.tool('run',{...task,target:'dsh'}),/disabled/);
  await assert.rejects(local.tool('refresh',{provider:'review'}),/Unknown/);
  assert.deepEqual(calls(),[]);
}));
test('DSH uses account authentication, explicit access and the exact session for queued turns',()=>harnessTest(async({local,calls})=>{
  const {run_id} = await local.tool('run',{...task,target:'dsh',prompt:'delay',wait_seconds:0});
  assert.equal((await local.tool('message',{run_id,text:'again'})).delivery,'queued');
  const r=await finished(local,run_id);
  assert.equal(r.text,'resumed: again');
  assert.equal(r.turn,2);
  const [a,b]=calls();
  assert.equal(a.model,'deepseek-flash');
  assert.equal(a.args[0],'headless');
  assert.match(fs.readFileSync(a.args[2],'utf8'),/provider: deepseek-account/);
  assert.deepEqual(a.args.slice(3),['--json','--permission-mode','read-only','--approval-policy','never','-']);
  assert.deepEqual(b.args.slice(-3),['--session-id','session-123','-']);
  assert.equal((await local.tool('status',{run_id})).session_id,'session-123');
  await local.tool('run',{...task,target:'dsh/deepseek-flash',access:'workspace'});
  assert.ok(calls()[2].args.includes('workspace-write'));
}));
test('OpenCode keeps provider/model together and returns only the final step',()=>harnessTest(async({local,calls,configure})=>{
  const args={...task,target:'opencode/vendor/model',prompt:'你好\n--auto $HOME'};
  const r=await local.tool('run',args);
  assert.equal(r.text,args.prompt);
  assert.deepEqual(calls()[0].args,['run','--standalone','--format','json','--agent','plan','--model','vendor/model']);
  await local.tool('message',{run_id:r.run_id,text:'next'});
  assert.equal((await finished(local,r.run_id)).text,'resumed: next');
  assert.deepEqual(calls()[1].args.slice(-2),['--session','session-123']);
  configure({opencode:{path:harnessCLI}});
  await assert.rejects(local.tool('message',{run_id:r.run_id,text:'no'}),/changed/);
  await local.tool('run',{...args,target:'opencode',access:'workspace'});
  assert.deepEqual(calls()[2].args,['run','--standalone','--format','json','--agent','build']);
}));
test('a custom program gets exact stdin, fixed argv and only configured access',()=>harnessTest(async({local,calls})=>{
  const args={...task,target:'review/small',prompt:'--flag\n$(echo unsafe) "text" 🌍'};
  const r=await local.tool('run',args);
  assert.equal(r.text,args.prompt);
  assert.deepEqual(calls(),[{args:['--safe','--model','small'],cwd}]);
  await assert.rejects(local.tool('message',{run_id:r.run_id,text:'no'}),/one turn/);
  await assert.rejects(local.tool('run',{...args,access:'workspace'}),/does not support/);
  await assert.rejects(local.tool('run',{...args,target:'review/--flag'}),/configured model/);
  await assert.rejects(local.tool('run',{...args,flags:{max_turns:1}}),/Unsupported/);
  assert.equal(calls().length,1);
}));
test('unknown commands, reserved names, secrets and unsafe paths are rejected',()=>harnessTest(async({local,calls,configure})=>{
  for (const target of ['node','constructor','../review','review/large/extra']) {
    await assert.rejects(local.tool('run',{...task,target}));
  }
  for (const rows of [{claude:{}},{constructor:{}},{dsh:{api_key:'fake'}},{dsh:{path:'./dsh'}},
    {review:{path:harnessCLI}},{review:{read_args:'shell'}},{review:{read_args:['{model}']}}]) {
    configure(rows);
    await assert.rejects(local.tool('status',{offline:true}),/harnesses.json/);
  }
  assert.deepEqual(calls(),[]);
}));
test('failed or incomplete output and a mismatched session never become answers',()=>harnessTest(async({local})=>{
  for (const target of ['dsh','opencode']) {
    for (const prompt of ['fail','partial','malformed']) {
      const r=await local.call('run',{...task,target,prompt});
      assert.equal(r.structuredContent.status,'error');
      assert.doesNotMatch(JSON.stringify(r),/private diagnostic/);
    }
    const {run_id}=await local.tool('run',{...task,target});
    await local.tool('message',{run_id,text:'change'});
    assert.match((await finished(local,run_id)).error,/different conversation/);
  }
}));
test('cancel stops a harness and rejects queued follow-ups',()=>harnessTest(async({local,calls})=>{
  const {run_id}=await local.tool('run',{...task,target:'dsh',prompt:'hang',wait_seconds:0});
  for(let i=0;i<100 && !calls().length;i++) await sleep(20);
  await local.tool('message',{run_id,text:'never'});
  await local.tool('cancel',{run_id});
  const r=await finished(local,run_id);
  assert.equal(r.status,'cancelled');
  assert.equal(calls().length,1);
}));
});

const examples=JSON.parse(fs.readFileSync(new URL('../examples/harnesses.json',import.meta.url))).harnesses;
const protocolCLI=fileURLToPath(new URL('./protocol-cli.mjs',import.meta.url));
function protocolTest(protocol,fn) {
  return harnessTest(ctx=>{
    const example=examples[protocol+'-demo'];
    const register=(changes={})=>ctx.configure({demo:{...example,enabled:true,path:protocolCLI,...changes}});
    register();
    const run=(prompt,extra={})=>ctx.local.tool('run',{...task,target:'demo',prompt,...extra});
    const trace=()=>fs.readFileSync(path.join(ctx.root,'trace'),'utf8').trim().split('\n');
    return fn({...ctx,run,register,trace});
  });
}
describe('configurable worker protocols',{concurrency:3},()=>{
test('JSONL example reports progress before exit and queues follow-ups in the original session',()=>protocolTest('jsonl',async({local,run,trace})=>{
  const first=await run('delay');
  assert.equal(first.status,'running');
  assert.equal(first.events[0].text,'reading');
  const {run_id}=first;
  assert.equal((await local.tool('message',{run_id,text:'more'})).delivery,'queued');
  assert.equal((await finished(local,run_id)).text,'next: more');
  assert.deepEqual(JSON.parse(trace()[1]).slice(-2),['--resume','session-42']);
  const status=await local.tool('status',{run_id});
  assert.equal(status.session_id,'session-42');
  assert.doesNotMatch(JSON.stringify(status),/private/);
}));
test('JSONL questions resume and changed field mappings block further replies',()=>protocolTest('jsonl',async({run,local,register})=>{
  const q=await run('ask');
  assert.equal(q.status,'question');
  await local.tool('message',{run_id:q.run_id,text:'green',reply_to:q.reply_to});
  assert.equal((await finished(local,q.run_id)).text,'next: green');
  register({response_field:'other'});
  await assert.rejects(local.tool('message',{run_id:q.run_id,text:'no'}),/changed/);
}));
test('model commands use the registered executable, cache only IDs and keep status offline',()=>protocolTest('jsonl',async({run,local,register,trace,root})=>{
  register({models_command:['models','--json'],model_args:['--model','{model}'],efforts:['high'],effort_args:['--effort','{effort}']});
  const args={provider:'demo'};
  await local.tool('status',{...args,include_models:true});
  await local.tool('refresh',{...args,scope:'quota'});
  assert.equal(fs.existsSync(path.join(root,'trace')),false);
  assert.equal((await local.tool('refresh',args)).providers[0].models[0].id,'vendor/model');
  assert.deepEqual((await local.tool('status',{...args,offline:true,include_models:true})).providers[0].models[0].efforts,['high']);
  assert.equal((await run('ok',{target:'demo/vendor/model/high'})).text,'ok');
  assert.deepEqual(JSON.parse(trace()[1]).slice(-4),['--model','vendor/model','--effort','high']);
  register({models_command:['models','bad'],model_args:['--model','{model}']});
  await assert.rejects(run('no'),/models_command/);
  assert.equal(trace().length,3);
}));
test('one-shot JSONL can read one JSON request and assemble deltas on a final event',()=>protocolTest('jsonl',async({local,configure,run})=>{
  configure({demo:{protocol:'jsonl',path:protocolCLI,args:['request'],prompt_field:'prompt'}});
  const r=await run('a\nb 😃');
  assert.equal(r.text,'hello a\nb 😃');
  await assert.rejects(local.tool('message',{run_id:r.run_id,text:'next'}),/one turn/);
  await assert.rejects(run('no',{access:'workspace'}),/does not support/);
}));
test('JSONL rejects unsafe session IDs, errors, bad frames and incomplete or duplicate answers',()=>protocolTest('jsonl',async({run})=>{
  for (const prompt of ['unsafe','missing','malformed','error','partial','twice','exit']) {
    await assert.rejects(run(prompt),e=>/JSONL/.test(e.message) && !e.message.includes('private'));
  }
}));
test('ACP example learns models without a separate probe and resumes without replay',()=>protocolTest('acp',async({run,local,trace})=>{
  const r=await run('first');
  assert.equal(r.text,'answer: first');
  assert.equal(r.confirmed_model,'vendor/model');
  assert.equal(r.resumable,true);
  const info=(await local.tool('refresh',{provider:'demo'})).providers[0];
  assert.deepEqual(info.models.map(m=>m.id),['default','vendor/model','alternate']);
  assert.deepEqual(trace().slice(1),['initialize','session/new','session/prompt','session/close']);
  await local.tool('message',{run_id:r.run_id,text:'second'});
  assert.equal((await finished(local,r.run_id)).text,'next: second');
  assert.ok(trace().includes('session/resume'));
}));
test('ACP load ignores replay and uses the selected mode, model and effort',()=>protocolTest('acp',async({local,run,register,trace})=>{
  register({workspace_args:['acp','load'],workspace_mode:'edit',models:['alternate'],efforts:['high']});
  const r=await run('progress',{access:'workspace',target:'demo/alternate/high'});
  assert.equal(r.events[0].text,'Reading a file');
  const {run_id}=r;
  await local.tool('message',{run_id,text:'again'});
  const result=await finished(local,run_id);
  assert.equal(result.text,'next: again');
  assert.equal(result.confirmed_model,'alternate');
  assert.equal(result.confirmed_effort,'high');
  assert.ok(trace().includes('session/load'));
  for (const value of ['mode=edit','model=alternate','thought_level=high']) {
    assert.equal(trace().filter(t=>t===value).length,2);
  }
  assert.doesNotMatch(JSON.stringify(await local.tool('status',{run_id})),/other-session|private|working|replayed/);
}));
test('ACP uses legacy selectors, refuses extra permissions and exposes single-turn agents',()=>protocolTest('acp',async({run,register,trace,local})=>{
  register({read_args:['acp','single','legacy'],read_mode:'edit',models:['alternate']});
  const {run_id}=await run('deny');
  const r=await local.tool('status',{run_id});
  assert.equal(r.text,'denied');
  assert.equal(r.resumable,false);
  assert.deepEqual(trace().slice(3,5),['session/set_mode','session/set_model']);
  await assert.rejects(local.tool('message',{run_id,text:'next'}),/one turn/);
}));
test('ACP rejects unsupported versions, modes and failed turns without leaking stderr',()=>protocolTest('acp',async({run,register,trace})=>{
  register({read_args:['acp','bad']});
  await assert.rejects(run('no'),/version/);
  register({read_mode:'absent'});
  await assert.rejects(run('no'),/Unavailable/);
  register({read_args:['acp','reset'],read_mode:'plan',models:['alternate']});
  await assert.rejects(run('no'),/requested mode/);
  assert.ok(!trace().includes('session/prompt'));
  register();
  for (const prompt of ['partial','malformed','crash']) {
    await assert.rejects(run(prompt),e=>/ACP|JSONL/.test(e.message) && !e.message.includes('private'));
  }
}));
for (const protocol of ['acp','jsonl']) test(protocol+' cancels an active process',()=>protocolTest(protocol,async({run,local,seen,trace})=>{
  const {run_id}=await run('hang',{wait_seconds:0});
  await seen('trace',protocol==='acp'?'session/prompt':JSON.stringify(examples['jsonl-demo'].read_args));
  await local.tool('cancel',{run_id});
  assert.equal((await finished(local,run_id)).status,'cancelled');
  if (protocol==='acp') assert.ok(trace().includes('session/cancel'));
}));
test('invalid protocol settings fail before launching a CLI',()=>protocolTest('jsonl',async({run,register,root})=>{
  for (const changes of [{protocol:'custom'},{resume_args:['--resume']},{prompt_field:'a.b'},
    {final_event:'error'},{response_field:42},{models_command:'models'},{command:'node --eval'},
    {protocol:'acp',read_mode:42},{read_args:['{session}']},{api_key:'private'}]) {
    register(changes);
    await assert.rejects(run('no'),/harnesses.json/);
  }
  assert.equal(fs.existsSync(path.join(root,'trace')),false);
}));
});

// Use real loopback connections and the normal MCP entry points. Even a
// failed assertion must release a peer waiting for a follow-up or cancel.
async function listening(server,fn) {
  const sockets=new Set();
  server.on('connection',socket=>{
    sockets.add(socket);
    socket.on('error',()=>{});
    socket.on('close',()=>sockets.delete(socket));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address='127.0.0.1:'+server.address().port;
  try { await fn(address); }
  finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve=>server.close(resolve));
  }
}
const listenLines=(receive,fn)=>listening(tcpServer(socket=>{
  const lines=createInterface({input:socket});
  lines.on('error',()=>{});
  lines.on('line',line=>receive(JSON.parse(line),socket,object=>socket.write(JSON.stringify(object)+'\n')));
}),fn);
const networkTask={...task,target:'lab'};

describe('IP workers',{concurrency:3},()=>{
test('bare address discovers HTTP models, caches IDs and continues only this conversation',()=>harnessTest(async({local,configure,root})=>{
  const requests=[];
  await listening(httpServer(async(req,res)=>{
    let data='';
    for await (const chunk of req) data+=chunk;
    requests.push({url:req.url,method:req.method,body:data && JSON.parse(data),auth:req.headers.authorization});
    if (req.url==='/v1/models') return res.end(JSON.stringify({data:[{id:'a/b',secret:'private'},{id:'small'}]}));
    res.end(JSON.stringify({model:'resolved',provider:{name:'example'},choices:[{message:{content:'answer'},finish_reason:'stop'}]}));
  }),async address=>{
    configure({lab:{address}});
    const info={provider:'lab'};
    assert.equal((await local.tool('status',{...info,include_models:true})).providers[0].models_stale,true);
    await local.tool('refresh',{...info,scope:'quota'});
    await assert.rejects(local.tool('run',{...networkTask,access:'workspace'}),/does not support/);
    assert.deepEqual(requests,[]);
    const first=await local.tool('run',{...networkTask,prompt:'first prompt'});
    assert.equal(first.text,'answer');
    assert.equal(first.model,'a/b');
    assert.equal(first.confirmed_model,'resolved');
    assert.equal(first.reported_provider,'example');
    const listed=(await local.tool('status',{...info,offline:true,include_models:true})).providers[0];
    assert.deepEqual(listed.models.map(m=>m.id),['a/b','small']);
    assert.doesNotMatch(fs.readFileSync(path.join(root,'catalog.json'),'utf8'),/private/);
    assert.doesNotMatch(JSON.stringify(await local.tool('status',{run_id:first.run_id})),/first prompt/);
    await local.tool('message',{run_id:first.run_id,text:'second'});
    assert.equal((await finished(local,first.run_id)).turn,2);
    const initial={role:'user',content:'first prompt'};
    assert.deepEqual(requests,[
      {url:'/v1/models',method:'GET',body:'',auth:undefined},
      {url:'/v1/chat/completions',method:'POST',auth:undefined,body:{model:'a/b',stream:false,messages:[initial]}},
      {url:'/v1/chat/completions',method:'POST',auth:undefined,body:{model:'a/b',stream:false,
        messages:[initial,{role:'assistant',content:'answer'},{role:'user',content:'second'}]}}
    ]);
    assert.equal((await local.tool('refresh',info)).providers[0].model_count,2);
    assert.equal(requests.length,4);
    configure({lab:{address:'127.0.0.1:1',models:['a/b']}});
    await assert.rejects(local.tool('message',{run_id:first.run_id,text:'third'}),/changed/);
  });
}));
test('HTTP discovery retains the last valid list only for the original address',()=>harnessTest(async({local,configure})=>{
  let count=0;
  await listening(httpServer((req,res)=>{
    if (++count===1) res.end(JSON.stringify({data:[{id:'cached'}]}));
    else res.writeHead(500).end('private');
  }),async address=>{
    configure({lab:{address}});
    const refresh=async()=>(await local.tool('refresh',{provider:'lab'})).providers[0];
    assert.equal((await refresh()).models_stale,false);
    const stale=await refresh();
    assert.equal(stale.models_stale,true);
    assert.equal(stale.models[0].id,'cached');
    assert.doesNotMatch(stale.error,/private/);
    await listening(httpServer((req,res)=>res.end('{"data":[]}')),async other=>{
      configure({lab:{address:other}});
      const empty=await refresh();
      assert.deepEqual(empty.models,[]);
      await assert.rejects(local.tool('run',networkTask),/model discovery/);
    });
  });
}));
test('fixed HTTP models bypass discovery and reject redirects, invalid JSON and truncated answers',()=>harnessTest(async({local,configure})=>{
  const paths=[];
  await listening(httpServer((req,res)=>{
    paths.push(req.url);
    req.resume();
    if (paths.length===1) res.writeHead(307,{Location:'/untrusted'});
    if (paths.length<=2) return res.end('private');
    res.end(JSON.stringify({choices:[{message:{content:'private'},finish_reason:'length'}]}));
  }),async address=>{
    configure({lab:{address,models:['fixed']}});
    assert.equal((await local.tool('refresh',{provider:'lab'})).providers[0].model_count,1);
    for (const pattern of [/HTTP 307/,/Invalid JSON/,/complete/]) {
      await assert.rejects(local.tool('run',networkTask),e=>pattern.test(e.message) && !e.message.includes('private'));
    }
    assert.deepEqual(paths,Array(3).fill('/v1/chat/completions'));
  });
}));
test('TCP JSONL frames multiline input, streams progress and resumes on a fresh socket',()=>harnessTest(async({configure,local})=>{
  const frames=[];
  let finish;
  await listenLines((frame,socket,send)=>{
    frames.push(frame);
    if (frames.length===1) {
      send({type:'progress',text:'reading',session_id:'s1'});
      finish=()=>{
        socket.write('{"type":"del');
        setImmediate(()=>socket.write('ta","text":"ok"}\n{"type":"final"}\n'));
      };
    } else send({type:'final',text:'done',session_id:'s1'});
  },async address=>{
    configure({lab:{address,protocol:'jsonl',resume_field:'resume',models:['fast']}});
    const r=await local.tool('run',{...networkTask,prompt:'a\nb'});
    assert.equal(r.events[0].text,'reading');
    assert.equal((await local.tool('message',{run_id:r.run_id,text:'next'})).delivery,'queued');
    finish();
    assert.equal((await finished(local,r.run_id)).text,'done');
    assert.deepEqual(frames,[{prompt:'a\nb',model:'fast'},{prompt:'next',model:'fast',resume:'s1'}]);
    assert.equal((await local.tool('status',{run_id:r.run_id})).events.find(e=>e.kind==='intermediate').text,'ok');
  });
}));
test('interrupted TCP turns fail without exposing partial replies or falling back to a CLI',()=>harnessTest(async({configure,local,calls})=>{
  await listenLines((frame,socket)=>{
    if (frame.method) socket.end();
    else socket.end('{"type":"delta","text":"private"}\n');
  },async address=>{
    for (const protocol of ['jsonl','acp']) {
      configure({lab:{address,protocol}});
      await assert.rejects(local.tool('run',networkTask),e=>/JSONL|ACP/.test(e.message) && !e.message.includes('private'));
    }
    assert.deepEqual(calls(),[]);
  });
}));
test('TCP ACP negotiates models and loads a remote session in the configured directory',()=>harnessTest(async({configure,local})=>{
  const calls=[];
  await listenLines(({id,method,params},socket,send)=>{
    calls.push({method,params});
    const reply=result=>send({jsonrpc:'2.0',id,result});
    if (method==='initialize') return reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
    if (method==='session/prompt') {
      send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'acp-1',
        update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'answer '+params.prompt[0].text}}}});
      return reply({stopReason:'end_turn'});
    }
    reply({sessionId:'acp-1',models:{currentModelId:'fast',availableModels:[{modelId:'fast'}]}});
  },async address=>{
    configure({lab:{address,protocol:'acp',remote_cwd:'/work'}});
    await local.tool('refresh',{provider:'lab'});
    assert.deepEqual(calls,[]);
    const r=await local.tool('run',networkTask);
    assert.equal(r.confirmed_model,'fast');
    assert.equal(r.text,'answer hello');
    await local.tool('message',{run_id:r.run_id,text:'again'});
    assert.equal((await finished(local,r.run_id)).text,'answer again');
    assert.deepEqual(calls.map(c=>c.method),['initialize','session/new','session/prompt','initialize','session/load','session/prompt']);
    assert.deepEqual(calls[4].params,{sessionId:'acp-1',cwd:'/work',mcpServers:[]});
  });
}));
test('plain TCP sends raw UTF-8 through EOF and supports a single turn',()=>harnessTest(async({local,configure})=>{
  await listening(tcpServer({allowHalfOpen:true},socket=>{
    let text='';
    socket.setEncoding('utf8');
    socket.on('data',chunk=>{text+=chunk;});
    socket.on('end',()=>socket.end('received '+text));
  }),async address=>{
    configure({lab:{address,protocol:'text'}});
    const r=await local.tool('run',{...networkTask,prompt:'first\nsecond 🍐'});
    assert.equal(r.text,'received first\nsecond 🍐');
    assert.equal(r.resumable,false);
  });
}));
test('invalid addresses, mixed settings and disabled registrations never connect',()=>harnessTest(async({local,configure})=>{
  let connections=0;
  await listening(tcpServer(socket=>{connections++;socket.destroy();}),async address=>{
    for (const invalid of ['example.com:12','127.1:12','127.0.0.1:0','127.0.0.1:65536','::1:80','[1.2.3.4]:8',
      'http://'+address,'user@'+address,address+'/path',null,42,'']) {
      configure({lab:{address:invalid}});
      await assert.rejects(local.tool('run',networkTask),/address/);
    }
    for (const bad of [{command:'node'},{args:[]},{path:mock},{api_key:'private'},{protocol:'other'},
      {protocol:'jsonl',resume_args:['{session}']},{protocol:'jsonl',resume_field:'prompt'},
      {protocol:'acp',remote_cwd:'relative'}]) {
      configure({lab:{address,...bad}});
      await assert.rejects(local.tool('run',networkTask),/harnesses.json/);
    }
    configure({lab:{address,enabled:false},ipv6:{address:'[::1]:8080'}});
    assert.equal((await local.tool('refresh',{provider:'lab'})).providers[0].installed,false);
    assert.equal((await local.tool('status',{provider:'ipv6',offline:true})).providers[0].installed,true);
    await assert.rejects(local.tool('run',networkTask),/disabled/);
    await assert.rejects(local.tool('run',{...task,target:address}),/Unknown/);
    assert.equal(connections,0);
  });
}));
for (const protocol of ['openai','jsonl']) test(protocol+' cancellation closes the active connection',{timeout:15000},()=>harnessTest(async({configure,local})=>{
  const ready=Promise.withResolvers(),closed=Promise.withResolvers();
  const accept=socket=>{
    socket.once('close',()=>closed.resolve());
    socket.resume();
    ready.resolve();
  };
  await listening(protocol==='openai' ? httpServer(req=>{req.resume();accept(req.socket);}) :
    tcpServer(socket=>socket.once('data',()=>accept(socket))),async address=>{
    configure({lab:{address,protocol,models:['fixed']}});
    const {run_id}=await local.tool('run',{...networkTask,wait_seconds:0});
    await ready.promise;
    await local.tool('cancel',{run_id});
    assert.equal((await finished(local,run_id)).status,'cancelled');
    await closed.promise;
  });
}));
});
