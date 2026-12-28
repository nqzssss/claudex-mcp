import { fs, home, path, locked, read, write, settings, now } from './store.mjs';

const file = path.join(home, 'quota.json');
// Providers can report slightly more than 100% used. That leaves zero.
const percent = n => Number.isFinite(n) && n <= 100 ? Math.round(Math.max(0,n) * 100) / 100 : null;
const date = v => v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const iso = seconds => Number.isFinite(seconds) ? date(new Date(seconds * 1000)) : null;
const windowName = minutes => minutes === 300 ? '5h' : minutes === 10080 ? 'weekly' : minutes + 'm';

export function codexLimits(data) {
  const limits = data.rateLimitsByLimitId ?? {codex:data.rateLimits};
  return Object.entries(limits).flatMap(([group, limit]) =>
    ['primary','secondary'].flatMap(key => {
      const w = limit?.[key];
      if (!w) return [];
      return [{group, window: w.windowDurationMins ? windowName(w.windowDurationMins) : key,
        remaining: Number.isFinite(w.usedPercent) ? percent(100 - w.usedPercent) : null,
        resets_at:iso(w.resetsAt)}];
    }));
}
export function agyLimits(data) {
  if (data.num_turns || data.conversation_id) throw Error('Unexpected Antigravity quota response');
  return (data.command?.data?.groups || []).flatMap(g => g.buckets.map(b => ({
    group:g.name, window:b.window, disabled:!!b.disabled,
    remaining: !b.disabled && Number.isFinite(b.remaining_fraction) ? percent(b.remaining_fraction * 100) : null,
    ...(Number.isFinite(b.remaining_count) ? {remaining_count:b.remaining_count} : {}),
    resets_at:date(b.reset_time)
  })));
}
function claudeWindow(key) {
  return ({five_hour:'5h',seven_day:'weekly'})[key] || key || 'unspecified';
}
export function claudeLimits(info) {
  if (!info) return [];
  return [{group:'claude', window:claudeWindow(info.rateLimitType ?? info.rate_limit_type),
    remaining:Number.isFinite(info.utilization) ? percent(100 * (1 - info.utilization)) : null,
    status:info.status, resets_at:iso(info.resetsAt ?? info.resets_at)}];
}
export function statusLineLimits(data) {
  return Object.entries(data.rate_limits || {}).flatMap(([name,w]) =>
    w && Number.isFinite(w.used_percentage) ? [{
      group:'claude', window:claudeWindow(name), remaining:percent(100 - w.used_percentage), resets_at:iso(w.resets_at)
    }] : []);
}
export async function observe(provider, windows, source, account, replace = false) {
  return locked(file, () => {
    const cache = read(file,{});
    let prior = cache[provider];
    if (account && prior?.account && prior.account !== account) prior = null;
    const next = {account:account || prior?.account, windows:replace ? [] : (prior?.windows || [])};
    for (const w of windows) {
      const same = row => row.group === w.group && row.window === w.window;
      const prev = prior?.windows.find(same);
      // A warning without utilization is useful, but it must not refresh an
      // earlier percentage or turn an absent reading into "100% remaining".
      if (w.remaining == null && !replace && prev?.remaining != null && prev.resets_at === w.resets_at) {
        const old = next.windows.find(same);
        if (old) old.status = w.status;
        continue;
      }
      // Keep fired notices within a window. Above a level again means a reset,
      // even if the provider gave no reset time.
      const carry = prev && (!prev.resets_at || Date.parse(prev.resets_at) > Date.now());
      next.windows = next.windows.filter(row => !same(row));
      next.windows.push({...w, source, observed_at:now(), alerted:carry ? prev.alerted.filter(t => w.remaining == null || t >= w.remaining) : []});
    }
    cache[provider] = next;
    write(file,cache);
  });
}
function display({alerted, ...row}) {
  const expired = row.resets_at && Date.parse(row.resets_at) <= Date.now();
  return {...row, ...(expired ? {remaining:null, remaining_count:undefined,status:'unknown'} : {}),
    stale:Boolean(expired || Date.now() - Date.parse(row.observed_at) > 300000)};
}
export function quota(provider) {
  return (read(file,{})[provider]?.windows || []).map(display);
}
export async function takeNotices(names) {
  return locked(file, () => {
    const cache = read(file,{}), config = settings(), notices = [];
    for (const provider of names) {
      const thresholds = config.providers?.[provider]?.thresholds ?? config.thresholds ?? [50,25];
      if (!Array.isArray(thresholds)) continue;
      for (const w of cache[provider]?.windows || []) {
        if (display(w).stale || w.disabled || w.remaining == null) continue;
        const crossed = thresholds.filter(t => Number.isFinite(t) && t <= 100 && t >= w.remaining && !w.alerted.includes(t));
        if (!crossed.length) continue;
        w.alerted.push(...crossed);
        notices.push({provider,group:w.group,window:w.window,threshold:Math.min(...crossed),
          remaining:w.remaining,resets_at:w.resets_at});
      }
    }
    if (notices.length) write(file,cache);
    return notices;
  });
}

// Offline recovery for a fresh install. Only inspect recent rollout tails.
// No transcript contents leave this function. The log may predate a login
// change, so never use this fallback to generate alerts or infer entitlement.
export function rolloutLimits(root) {
  let newest = 0, rows = [];
  const files = [];
  function descend(folder,depth) {
    let entries;
    try { entries = fs.readdirSync(folder,{withFileTypes:true}); } catch { return; }
    for (const e of entries) {
      const file = path.join(folder,e.name);
      if (e.isDirectory() && depth < 3 && /^\d+$/.test(e.name)) descend(file,depth+1);
      if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try { files.push({file,mtime:fs.statSync(file).mtimeMs}); } catch {}
      }
    }
  }
  descend(root,0);
  for (const {file} of files.sort((a,b)=>b.mtime-a.mtime).slice(0,8)) {
    let fd;
    try {
      fd = fs.openSync(file,'r');
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size,262144));
      const len = fs.readSync(fd,buffer,0,buffer.length,size-buffer.length);
      for (const line of buffer.toString('utf8',0,len).split('\n').reverse()) {
        if (!line.includes('"rate_limits"')) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const raw = event.payload?.rate_limits, stamp = Date.parse(event.timestamp);
        if (!raw || (raw.limit_id && raw.limit_id !== 'codex') || !(stamp > newest) || stamp > Date.now()+60000) continue;
        const window = w => w && {windowDurationMins:w.window_minutes,usedPercent:w.used_percent,resetsAt:w.resets_at};
        const limits = codexLimits({rateLimits:{primary:window(raw.primary),secondary:window(raw.secondary)}});
        if (!limits.length) continue;
        newest = stamp;
        rows = limits.map(w=>({...display({...w,observed_at:event.timestamp}),source:'local rollout, account unverified',stale:true}));
      }
    } catch { /* skip a file removed or rotated during the read */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return rows;
}
