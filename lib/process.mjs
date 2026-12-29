import os from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fs, home, path, providers, settings, version } from './store.mjs';

export function binary(provider, prefs = settings().providers?.[provider] || {}) {
  if (prefs.enabled === false) return null;
  if (prefs.path && !path.isAbsolute(prefs.path)) throw Error('Provider paths must be absolute');
  const dirs = [...(process.env.PATH || '').split(path.delimiter),
    path.join(os.homedir(), '.local', 'bin'),
    ...(provider === 'opencode' ? [path.join(os.homedir(), '.opencode', 'bin')] : []),
    ...(process.platform==='win32' && process.env.APPDATA ? [path.join(process.env.APPDATA,'npm')] : []),
    path.dirname(process.execPath),
    '/usr/local/bin', '/opt/homebrew/bin'].filter(p => path.isAbsolute(p));
  const names = process.platform === 'win32' ? [provider + '.exe', provider + '.cmd'] : [provider];
  const files = prefs.path ? [prefs.path] : dirs.flatMap(d => names.map(n => path.join(d,n)));
  for (const file of files) {
    try {
      if (prefs.path && /\.[cm]?js$/.test(file) && fs.statSync(file).isFile()) return [process.execPath, file];
      fs.accessSync(file, fs.constants.X_OK);
      const real = fs.realpathSync(file);
      if (!fs.statSync(real).isFile()) continue;
      if (real.toLowerCase().endsWith('.cmd')) {
        // Use the installed package's Node entry point. Never run cmd.exe.
        const entry = {codex:'@openai/codex/bin/codex.js',dsh:'@deepseek-ai/dsh/lib/bin.js',
          opencode:'@opencode/cli/bin/opencode.cjs'}[provider];
        if (!entry) continue;
        const js = path.join(path.dirname(real),'node_modules',entry);
        if (fs.statSync(js).isFile()) return [process.execPath,js];
        continue;
      }
      return [file];
    } catch {}
  }
  return null;
}

export function envFor(provider, extra = {}) {
  const env = { ...process.env };
  // Keep the installed CLIs in charge of login. An API key inherited from a
  // parent harness must never silently change the worker's billing source.
  // The host's session identity and messaging token stay with the host.
  for (const key of Object.keys(env)) {
    if (!providers.includes(provider) && /(_API_KEY$|^OPENCODE_(CONFIG_CONTENT|SERVER_PASSWORD)$)/i.test(key)) delete env[key];
    if (/^(ANTHROPIC_|OPENAI_|AZURE_OPENAI_|GOOGLE_API_KEY|GEMINI_API_KEY|CLAUDE_CODE_(USE_|MESSAGING_|SESSION_ID|CHILD_|LAUNCHED_BY_)|CLAUDECODE$|CODEX_(API_KEY|MCP_|THREAD_ID|SESSION_ID|TOOL_CALL_ID|INTERNAL_|APP_|CI$)|CLAUDEX_PARENT)/.test(key)) delete env[key];
  }
  // A CLI installed through npm starts with "env node". Apps launched from the
  // desktop often have a PATH without Node, so add the one running Claudex Subagents.
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
  env[key] = [env[key],path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);
  return { ...env, ...extra };
}

export function launch(provider, args, { cwd = home, env, executable = binary(provider) } = {}) {
  if (!executable) throw Error(provider + ' is disabled or not installed');
  const [cmd, ...prefix] = executable;
  const child = spawn(cmd, [...prefix, ...args], {
    cwd, env: envFor(provider, env), stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true, detached: process.platform !== 'win32', shell: false
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  child.stdin.on('error', () => {});
  const closed = new Promise(resolve => {
    child.once('error', err => resolve({ code: -1, error: err.message }));
    child.once('close', (code, signal) => resolve({ code, signal, error: diagnostics.trim().slice(-600) }));
  });
  let finished = false;
  closed.then(() => { finished = true; });
  function kill(signal) {
    if (!child.pid || finished) return;
    try {
      if (process.platform === 'win32') {
        if (child.exitCode !== null) return;
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
      } else process.kill(-child.pid, signal);
    } catch { child.kill(signal); }
  }
  function stop() {
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1500);
    timer.unref();
    closed.then(() => clearTimeout(timer));
  }
  // A process the CLI started can outlive it and keep its output open. Then
  // "close" never fires, so end the leftover group and release the pipes.
  child.once('exit', () => {
    const timer = setTimeout(() => { stop(); child.stdout.destroy(); child.stderr.destroy(); }, 1000);
    closed.then(() => clearTimeout(timer));
  });
  return { child, closed, stop, send: data => child.stdin.write(JSON.stringify(data) + '\n') };
}

export async function capture(provider, args, input = '', timeout = 12000, options) {
  const p = launch(provider, args, options);
  let text = '', failure;
  const timer = setTimeout(() => { failure = provider + ' metadata timed out'; p.stop(); }, timeout);
  p.child.stdout.setEncoding('utf8');
  p.child.stdout.on('data', chunk => {
    if (text.length+chunk.length > 4_000_000) { failure = 'Metadata too large'; p.stop(); }
    else text += chunk;
  });
  p.child.stdin.end(input);
  const result = await p.closed;
  clearTimeout(timer);
  if (failure || result.code !== 0) throw Error(failure || result.error || provider + ' metadata unavailable');
  return text.trim();
}

export function lines(p, callback) {
  const rl = createInterface({ input: p.child.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    callback(msg);
  });
}

// The app-server account and model methods need only initialize. Never open
// a thread to inspect rate limits, even when the account isn't signed in.
export async function codexSession(options, work) {
  const p = launch('codex', ['app-server', '--stdio'], options);
  const pending = new Map();
  let next = 0, ended = false;
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (ended) return reject(Error('Codex app server stopped'));
      const id = ++next;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timeout')); }, options.rpcTimeout || 15000);
      pending.set(id, msg => {
        clearTimeout(timer);
        if (msg.error) reject(Object.assign(Error(msg.error.message),{code:msg.error.code}));
        else resolve(msg.result);
      });
      p.send({jsonrpc:'2.0', id, method, params});
    });
  }
  lines(p, msg => {
    if (msg.method && msg.id != null) {
      // Never approve permission requests on behalf of the main chat.
      const result = msg.method.endsWith('/requestApproval') ? {decision:'decline'} : null;
      p.send({jsonrpc:'2.0', id:msg.id, ...(result ? {result} :
        {error:{code:-32601,message:'Unsupported worker request'}})});
    } else if (msg.method) options.notify?.(msg.method, msg.params || {});
    else { pending.get(msg.id)?.(msg); pending.delete(msg.id); }
  });
  p.closed.then(result => {
    ended = true;
    for (const finish of pending.values()) finish({error:{message:result.error || 'Codex app server stopped'}});
    pending.clear();
  });
  try {
    options.process?.(p);
    await call('initialize',{clientInfo:{name:'claudex_mcp',title:'Claudex Subagents',version}});
    p.send({jsonrpc:'2.0',method:'initialized'});
    return await work(call, p);
  } finally {
    p.child.stdin.end();
    const timer = setTimeout(p.stop, 800);
    await p.closed;
    clearTimeout(timer);
  }
}
