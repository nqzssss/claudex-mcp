import os from 'node:os';
import { fs, path, home, now, read, write, settings, hash, locked, providers } from './store.mjs';
import { binary, capture, codexSession } from './process.mjs';
import { harnesses, harnessReport, resolveHarness } from './harnesses.mjs';
import { agyLimits, codexLimits, observe, quota, rolloutLimits } from './quota.mjs';

const file = path.join(home, 'catalog.json');
const flights = new Map();
const efforts = ['none','minimal','low','medium','high','xhigh','max','ultra','persistent'];
export function shared(key, fn) {
  if (!flights.has(key)) flights.set(key,fn().finally(() => flights.delete(key)));
  return flights.get(key);
}
export async function claudeAccount() {
  const a = JSON.parse(await capture('claude',['auth','status','--json']));
  if (!a.loggedIn || a.authMethod !== 'claude.ai' || a.apiProvider !== 'firstParty') throw Error('Sign in with a Claude subscription');
  return hash([a.email,a.orgId,a.subscriptionType].join('|'));
}
export async function codexAccount(call) {
  const {account:a} = await call('account/read',{refreshToken:false});
  if (a?.type !== 'chatgpt') throw Error('Sign in to Codex with ChatGPT');
  return hash([a.email,a.planType].join('|'));
}
export function parseAgyModels(text) {
  return text.split(/\r?\n/).flatMap(line => {
    const [id, label] = line.trim().split('\t');
    if (!label || !/^[\w.-]+$/.test(id)) return [];
    const suffix = id.split('-').at(-1);
    const effort = efforts.includes(suffix) ? suffix : null;
    const base = effort ? id.slice(0,-1-suffix.length) : id;
    const short = label.replace(/\s*\([^)]*\)$/,'').replace(/^Gemini /,'').replace(/\s/g,'').toLowerCase();
    return [{id,aliases:[...new Set([base,short].filter(a => a !== id))],efforts:effort ? [effort] : []}];
  });
}
export function parseClaudeModels(entries) {
  const models = new Map();
  for (const row of entries || []) {
    const id = row.resolvedModel || row.value;
    if (!id || id === 'default') continue;
    const short = id.replace(/^claude-/,'').replace(/^([a-z]+)-(\d)/,'$1$2');
    const aliases = [...new Set([...(models.get(id)?.aliases || []),row.value,short].filter(a => a && a !== id))];
    models.set(id,{id,aliases,efforts:row.supportedEffortLevels || []});
  }
  return [...models.values()];
}

// A run needs the account and the models. Its quota reading is a bonus, so a
// dispatch passes strict = false and goes on without one.
async function probe(provider, models, limits, strict) {
  const data = {};
  const reading = work => strict ? work() : work().catch(() => {});
  if (provider === 'codex') {
    await codexSession({}, async call => {
      data.account = await codexAccount(call);
      if (limits) await reading(async () => {
        data.windows = codexLimits(await call('account/rateLimits/read'));
      });
      if (models) {
        data.models = [];
        let cursor;
        do {
          const page = await call('model/list',{cursor,limit:100,includeHidden:false});
          for (const m of page.data) data.models.push({id:m.model,aliases:m.isDefault ? ['default'] : [],
            efforts:m.supportedReasoningEfforts.map(e => e.reasoningEffort)});
          cursor = page.nextCursor;
        } while (cursor);
      }
    });
  } else if (provider === 'agy') {
    if (limits) await reading(async () => {
      const result = JSON.parse(await capture('agy',['usage','--json']));
      if (result.status !== 'SUCCESS') throw Error('Antigravity usage unavailable');
      data.windows = agyLimits(result);
    });
    if (models) data.models = parseAgyModels(await capture('agy',['models']));
  } else {
    data.account = await claudeAccount();
    if (models) {
      // This is a version-sensitive CLI control handshake. No user messages
      // or session persistence. Quota-only checks never enter print mode.
      const init = {type:'control_request',request_id:'models',request:{subtype:'initialize'}};
      const text = await capture('claude',['--print','--safe-mode','--strict-mcp-config','--no-session-persistence',
        '--verbose','--input-format','stream-json','--output-format','stream-json'],JSON.stringify(init)+'\n');
      const message = text.split('\n').map(line=>JSON.parse(line)).find(m=>m.type === 'control_response');
      data.models = parseClaudeModels(message?.response?.response?.models);
    }
  }
  if (models && !data.models?.length) throw Error(provider + ' returned no recognizable models');
  if (data.windows || data.account) await reading(() =>
    observe(provider,data.windows || [],'account',data.account,!!data.windows));
  return data;
}
export function catalog(provider) {
  return read(file,{})[provider] || {};
}
function signature(cmd) {
  return hash(JSON.stringify(cmd.map(f=>[f,fs.statSync(f).mtimeMs])));
}
function expired(entry, cmd) {
  const ttl = settings().model_ttl_seconds ?? 21600;
  return !entry.models_at || entry.version !== signature(cmd) || Date.now()-Date.parse(entry.models_at) > ttl*1000;
}
async function refreshOne(provider, models, limits, strict = true) {
  const cmd = binary(provider);
  if (!cmd) throw Error('Disabled or not installed');
  const data = await shared([provider,models,limits,strict].join(),()=>probe(provider, models, limits, strict));
  await locked(file, () => {
    const all = read(file,{}), old = all[provider] || {};
    const changed = old.account && data.account && old.account !== data.account;
    const entry = changed ? {} : old;
    if (models) Object.assign(entry,{models:data.models,models_at:now(),version:signature(cmd)});
    Object.assign(entry,{account:data.account,checked_at:now()});
    all[provider] = entry;
    write(file,all);
  });
}

export async function report({provider,include_models=false,offline=false,scope='quota'} = {}) {
  const rows = providers.includes(provider) ? {} : harnesses();
  const selected = provider ? [provider] : [...providers,...Object.keys(rows)];
  return Promise.all(selected.map(async name => {
    if (!providers.includes(name)) return harnessReport(name,rows,include_models || scope !== 'quota',!offline && scope !== 'quota');
    const cmd = binary(name);
    let error;
    if (!offline && cmd) {
      try {
        const models = scope !== 'quota' || (include_models && expired(catalog(name),cmd));
        await refreshOne(name,models,scope !== 'models');
      }
      catch (e) { error = e.message; }
    }
    const entry = catalog(name);
    const result = {provider:name,installed:!!cmd,
      subscription: !cmd ? 'unavailable' : error || !entry.checked_at ? 'unknown' : offline ? 'last verified' : 'signed in',
      ...(error ? {error}:{}),quota:quota(name),quota_source:name === 'claude' ? 'reported events only' :
        (offline || error || scope === 'models') ? 'cache' : 'account',
      model_count:entry.models?.length || 0, models_at:entry.models_at, models_stale:!cmd || expired(entry,cmd) || Boolean(error && scope !== 'quota')};
    if (name === 'codex' && offline && !result.quota.length) {
      const root = process.env.CODEX_HOME || path.join(os.homedir(),'.codex');
      result.quota = rolloutLimits(path.join(root,'sessions'));
      if (result.quota.length) result.quota_source = 'local rollout, account unverified';
    }
    if (include_models || scope !== 'quota') {
      result.models = entry.models || [];
      result.aliases = settings().providers?.[name]?.aliases || {};
      result.flags = {claude:['max_turns'],codex:['web_search'],agy:['timeout_seconds']}[name];
    }
    return result;
  }));
}

export function select(models, requested, effort, aliases={}) {
  const pin = Object.hasOwn(aliases,requested) ? aliases[requested] : requested;
  let found = models.filter(m=>m.id === pin);
  if (!found.length) found = models.filter(m=>m.aliases.includes(pin));
  if (effort) found = found.filter(m=>m.efforts.includes(effort));
  if (found.length !== 1) throw Error((found.length ? 'Ambiguous' : 'Unavailable') +
    ' model or effort. Choose one of: ' + models.map(m=>m.id).join(', '));
  return found[0].id;
}
export async function resolveTarget(target,access) {
  const [provider,model,effort,...rest] = target.split('/');
  if (!providers.includes(provider)) return resolveHarness(target,access);
  if (!model || rest.length || effort === '' || (effort && !efforts.includes(effort))) {
    throw Error('Expected provider/model[/effort] for claude, codex or agy');
  }
  const cmd = binary(provider);
  if (!cmd) throw Error(provider + ' is disabled or not installed');
  let entry = catalog(provider);
  const stale = expired(entry,cmd);
  // Check sign-in before every dispatch. An account change invalidates the
  // model list without discarding the user's aliases or silently rerouting.
  await refreshOne(provider,stale,provider !== 'claude',false);
  entry = catalog(provider);
  const choose = () => select(entry.models || [],model,effort,settings().providers?.[provider]?.aliases);
  let id;
  try { id = choose(); } catch (e) {
    if (stale) throw e;
    await refreshOne(provider,true,false,false);
    entry = catalog(provider);
    id = choose();
  }
  return {provider,model:id,effort,account:entry.account,executable:cmd};
}
