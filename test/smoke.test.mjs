import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from './client.mjs';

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
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});
});
test('legacy and sessionless discovery expose the same six tools',async()=>{
  const names = ['run','wait','message','status','refresh','cancel'];
  assert.equal(client.welcome.protocolVersion,'2025-11-25');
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
