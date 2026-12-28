// An opt-in integration check. Run from a signed-in host, outside test/.
// The replacement value doesn't exist when the provider starts working.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from '../test/client.mjs';

async function verify(target) {
  const cwd = fs.mkdtempSync(path.join(process.env.CLAUDEX_TEST_DIR || os.tmpdir(),'claudex-steer-'));
  const client = await connect();
  let run_id;
  try {
    for (let i=1;i<=5;i++) fs.writeFileSync(path.join(cwd,'step-'+i+'.txt'),String(i));
    const prompt = 'Read step-1.txt through step-5.txt using five sequential file reads, one file at a time. '+
      'Do not use shell commands. After the fifth file, return kind final and text ORIGINAL.';
    ({run_id}=await client.tool('run',{target,prompt,cwd,access:'read',wait_seconds:0}));
    const deadline=Date.now()+90000;
    let state;
    do {
      await sleep(100);
      state=await client.tool('status',{run_id});
      assert.equal(state.status,'running','Worker finished before the live check');
      assert.ok(Date.now()<deadline,'Timed out waiting for a confirmed model');
    } while (!state.confirmed_model);
    const code = 'CORRECTED-'+randomUUID().slice(0,8);
    const message_id=randomUUID();
    await client.tool('message',{run_id,message_id,text:
      'Correction: stop reading now. Replace your original answer. Return kind final and text exactly '+code+'.'});
    const events=[];
    let cursor=0;
    do {
      state=await client.tool('wait',{run_id,after:cursor,wait_seconds:10});
      events.push(...state.events);
      cursor=state.cursor;
      assert.ok(Date.now()<deadline,'Timed out waiting for the correction');
    } while (state.status==='running');
    assert.equal(state.status,'done');
    assert.equal(state.turn,1,'Worker restarted instead of steering the active turn');
    assert.equal(state.text,code);
    assert.deepEqual(events.filter(e=>e.kind==='delivered').map(e=>e.message_id),[message_id]);
    assert.deepEqual(events.filter(e=>['intermediate','final'].includes(e.kind)).map(e=>e.text),[code]);
    console.log('PASS',target,'one turn, one acknowledged correction, one final answer');
  } catch (e) {
    if (run_id) await client.call('cancel',{run_id}).catch(()=>{});
    console.error('FAIL',target,e.message);
    process.exitCode=1;
  } finally {
    await client.close();
    fs.rmSync(cwd,{recursive:true,force:true});
  }
}
if (!process.argv[2]) {
  console.error('Supply one or more provider/model[/effort] targets. Live checks use your subscriptions.');
  process.exitCode=2;
}
for (const target of process.argv.slice(2)) await verify(target);
