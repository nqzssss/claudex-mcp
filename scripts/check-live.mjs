// Intentionally outside test/ so automatic test discovery cannot bill a turn.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { connect } from '../test/client.mjs';

const targets = process.argv.slice(2);
if (!targets.length) {
  console.error('Supply one or more provider/model[/effort] targets. Live checks use your subscriptions.');
  process.exitCode = 2;
}
async function terminal(client,run_id,after) {
  for (let i=0;i<12;i++) {
    const row = await client.tool('wait',{run_id,after,wait_seconds:15});
    after = row.cursor;
    if (row.status !== 'running') return row;
  }
  throw Error('Timed out waiting for the worker');
}
async function verify(target) {
  const cwd = fs.mkdtempSync(path.join(process.env.CLAUDEX_TEST_DIR || os.tmpdir(),'claudex-live-'));
  const code = 'R'+randomUUID().slice(0,6);
  let client,run_id;
  try {
    client = await connect();
    const prompt = 'This is a conversation test. Remember the identifier '+code+
      '. You must ask for the missing color before finishing. Return kind question with text "Which color?" now.'+
      ' In your next turn return kind final with text consisting of only the identifier followed by a space followed by the color in uppercase. No other words. Use no tools.';
    const row = await client.tool('run',{target,prompt,cwd,access:'read',wait_seconds:0});
    run_id = row.run_id;
    await client.close();
    client = await connect();
    const question = await terminal(client,run_id,0);
    assert.equal(question.status,'question');
    const sent = await client.tool('message',{run_id,text:'GREEN',reply_to:question.reply_to,message_id:'answer1'});
    const answer = await terminal(client,run_id,sent.cursor);
    assert.equal(answer.status,'done');
    assert.equal(answer.text,code+' GREEN');
    assert.equal(answer.turn,2);
    console.log('PASS',target,answer.confirmed_model || '(model unconfirmed)',run_id);
  } catch (e) {
    if (run_id) await client.call('cancel',{run_id}).catch(()=>{});
    console.error('FAIL',target,e.message);
    process.exitCode = 1;
  } finally {
    await client?.close();
    fs.rmSync(cwd,{recursive:true,force:true});
  }
}
for (const target of targets) await verify(target);
