import { createInterface } from 'node:readline';
import { fs, now, path, runDir, settings } from './store.mjs';

// Replies that describe the user's account or whole CLI configuration, which
// can hold keys for unrelated services. Their contents never reach the log.
const sensitive = ['account/read','config/read'];
const limit = 20_000_000;

// The optional record of one run: what Claudex Subagents sent to the CLI and what came
// back, including tool calls. Off unless providers.json sets "debug": true.
export function recorder(id, token) {
  try { if (settings().debug !== true) return null; } catch { return null; }
  const file = path.join(runDir(id),'debug.log');
  const methods = new Map();
  let size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  function log(kind, text) {
    if (size > limit) return;
    let line = now()+' '+kind+' '+String(text).replaceAll(token,'[redacted]')+'\n';
    size += Buffer.byteLength(line);
    if (size > limit) line = now()+' claudex Log limit reached\n';
    // A full disk or a removed folder must not end the run.
    try { fs.appendFileSync(file,line,{mode:0o600}); } catch {}
  }
  function message(kind, line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return log(kind,line); }
    if (kind === 'send' && msg?.method && msg.id != null) methods.set(msg.id,msg.method);
    if (kind === 'recv' && msg?.id != null && !msg.method) {
      const method = methods.get(msg.id);
      methods.delete(msg.id);
      if (sensitive.includes(method) && msg.result) msg.result = '[omitted]';
    }
    if (msg?.params?.config) msg.params.config = '[omitted]';
    log(kind,JSON.stringify(msg));
  }
  function attach(p) {
    log('start',JSON.stringify(p.child.spawnargs));
    const send = p.send;
    p.send = data => { message('send',JSON.stringify(data)); return send(data); };
    createInterface({input:p.child.stdout}).on('line',line=>message('recv',line));
    createInterface({input:p.child.stderr}).on('line',line=>log('stderr',line));
    p.closed.then(end=>log('exit','code '+end.code+(end.signal ? ' signal '+end.signal : '')));
  }
  return {log,attach};
}
