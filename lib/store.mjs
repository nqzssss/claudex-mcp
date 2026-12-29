import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export { fs, path, randomUUID, sleep };
export const providers = ['claude', 'codex', 'agy'];
export const home = process.env.CLAUDEX_HOME || path.join(os.homedir(), '.claudex');
if (!path.isAbsolute(home)) throw Error('CLAUDEX_HOME must be absolute');
export const runs = path.join(home, 'runs');
export const root = path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const now = () => new Date().toISOString();
export const hash = value => createHash('sha256').update(value).digest('hex');
export const dir = file => fs.mkdirSync(file, { recursive: true, mode: 0o700 });
// Windows refuses to open, replace or create a file for a moment while another
// process is using it. Other systems never report these codes for that reason.
const busy = e => process.platform === 'win32' && ['EPERM','EACCES','EBUSY'].includes(e.code);
function patiently(work) {
  for (let left = 100; ; left--) {
    try { return work(); }
    catch (e) {
      if (!busy(e) || !left) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    }
  }
}
export function read(file, fallback) {
  try { return JSON.parse(patiently(() => fs.readFileSync(file, 'utf8'))); }
  catch (e) {
    if (e.code === 'ENOENT' && arguments.length > 1) return fallback;
    throw Error('Cannot read ' + path.basename(file) + (e.code ? ' (' + e.code + ')' : ' (invalid JSON)'));
  }
}
export const {name:serverName,version} = read(path.join(root,'package.json'));
export function write(file, value) {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  patiently(() => fs.renameSync(temp, file));
}
export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Critical sections are short and synchronous. Never hold a lock while waiting
// on a provider or on a second lock. Separate stdio clients share this store.
// A killed process can leave its lock behind. It expires before waiters give
// up, so a finishing worker can still save its answer.
export async function locked(file, fn) {
  const lock = file + '.lock';
  const until = Date.now() + 5000;
  while (true) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
    catch (e) {
      if (e.code !== 'EEXIST' && !busy(e)) throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 3000) fs.rmdirSync(lock);
      } catch {}
      if (Date.now() > until) throw Error('State busy, retry');
      await sleep(20);
    }
  }
  try { return fn(); } finally { try { patiently(() => fs.rmdirSync(lock)); } catch {} }
}
export function setup() {
  dir(runs);
  createConfig('providers.json',{
    providers: { claude: {}, codex: {}, agy: {} },
    thresholds: [50, 25], model_ttl_seconds: 21600, retention_days: 14
  });
  createConfig('harnesses.json',{harnesses:{}});
}
function createConfig(name,value) {
  try {
    fs.writeFileSync(path.join(home,name), JSON.stringify(value,null,2)+'\n', { mode: 0o600, flag: 'wx' });
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
export const settings = () => read(path.join(home, 'providers.json'));
export function runDir(id) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw Error('Invalid run_id');
  return path.join(runs, id);
}
export const manifest = id => path.join(runDir(id), 'manifest.json');
export const load = id => read(manifest(id));
export function update(id, fn) {
  return locked(manifest(id), () => {
    const state = load(id);
    const value = fn(state);
    state.updated_at = now();
    write(manifest(id), state);
    return value;
  });
}
export function listRuns() {
  return fs.readdirSync(runs).filter(id => /^[0-9a-f]{32}$/.test(id));
}
export function cleanup() {
  const days = settings().retention_days ?? 14;
  if (!Number.isInteger(days) || days < 1) return;
  for (const id of listRuns()) {
    try {
      const state = load(id);
      // Turns stop after an hour, so a run this old is inactive even if a
      // crash left it marked as running.
      if (Date.parse(state.updated_at) < Date.now() - days * 86400000) {
        fs.rmSync(runDir(id), { recursive: true, force: true });
      }
    } catch { /* a concurrent creator may not have published a manifest yet */ }
  }
}
