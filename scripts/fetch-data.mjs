// Fetch Taskmarket public stats and build a compact data.json for the dashboard.
// Runs in GitHub Actions (hourly) and locally. Read-only, no keys.
// Endpoints (all public, https://api.taskmarket.dev):
//   /api/market/stats, /api/stats/breakdowns, /api/stats/platform-time-series,
//   /api/stats/activity-heatmap, /api/stats/activity-feed, /api/tasks
// Note (verified 2026-11-25): platform-time-series returns the same platform-wide
// series for chainId 4217 and 8453, so it is fetched once and shown once.
//
// Degradation (2026-12-29, after 02:11 HTTP 500 + 03:08/05:08 HTTP 429 on
// activity-heatmap killed three whole hourly refreshes): a single endpoint
// failing no longer fails the run. HTTP 429 is a hard stop for that endpoint
// (no retry this run); any other failure gets at most one backoff retry.
// A failed endpoint falls back to the corresponding field of the previous
// data.json, the rest refreshes normally, and the run only fails (exit 1,
// data.json untouched) when every endpoint failed.
import { readFileSync, writeFileSync } from 'node:fs';

const API = 'https://api.taskmarket.dev';
const CHAINS = [4217, 8453];
const WEEK_MS = 7 * 24 * 3600 * 1000;
const SPACING_MS = 6000;
const RETRY_BACKOFF_MS = 15000;

// Previous data.json supplies per-field fallbacks for degraded endpoints.
let prev = null;
try {
  prev = JSON.parse(readFileSync(new URL('../data.json', import.meta.url), 'utf8'));
} catch {
  prev = null;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Serialize requests with spacing: parallel bursts hit HTTP 429 (2026-12-24);
// 1.5s spacing still 429'd on 2026-12-25, widened to 6s. Spacing now applies
// after failures too, so one error cannot cascade into the next request.
let queue = Promise.resolve();
function getRaw(path) {
  const run = queue.then(async () => {
    try {
      const r = await fetch(API + path, {
        headers: { 'user-agent': 'taskmarket-visualizer/1.0 (+https://taskmarket.dev)' },
        signal: AbortSignal.timeout(30000),
      });
      if (!r.ok) {
        const err = new Error(`${path} -> HTTP ${r.status}`);
        err.status = r.status;
        throw err;
      }
      return await r.json();
    } finally {
      await sleep(SPACING_MS);
    }
  });
  queue = run.catch(() => {});
  return run;
}

let successes = 0;
const failures = [];

// Fetch one endpoint; on failure return `fallback` (previous data) instead of
// throwing. 429: no retry. Other errors: one retry after backoff.
async function getOrFallback(path, fallback) {
  try {
    const value = await getRaw(path);
    successes++;
    return { ok: true, value };
  } catch (err) {
    if (err.status !== 429) {
      await sleep(RETRY_BACKOFF_MS);
      try {
        const value = await getRaw(path);
        successes++;
        return { ok: true, value };
      } catch (err2) {
        failures.push(`${path} -> ${err2.message}`);
        console.warn(`degraded: ${err2.message}; using previous data for this field`);
        return { ok: false, value: fallback };
      }
    }
    failures.push(`${path} -> ${err.message}`);
    console.warn(`degraded: ${err.message}; rate-limited, not retrying, using previous data for this field`);
    return { ok: false, value: fallback };
  }
}

const trunc = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const out = { generatedAt: new Date().toISOString(), chains: {}, series: {}, postersWeek: {}, topPosters: {}, insights: {} };

for (const chain of CHAINS) {
  const prevChain = prev?.chains?.[chain] || {};
  const [statsR, breakdownsR, heatModeR, heatHourR, feedR, tasksR] = await Promise.all([
    getOrFallback(`/api/market/stats?chainId=${chain}`, prevChain.stats ?? {}),
    getOrFallback(`/api/stats/breakdowns?chainId=${chain}`, prevChain.breakdowns ?? { status: [] }),
    getOrFallback(`/api/stats/activity-heatmap?chainId=${chain}&range=30d&dimension=mode`, prevChain.heatmapMode ?? {}),
    getOrFallback(`/api/stats/activity-heatmap?chainId=${chain}&range=30d&dimension=hourOfWeek`, prevChain.heatmapHour ?? {}),
    // prev feed is already in the transformed shape written to data.json.
    getOrFallback(`/api/stats/activity-feed?chainId=${chain}&limit=20`, null),
    getOrFallback(`/api/tasks?chainId=${chain}&sort=newest&limit=100`, null),
  ]);
  const stats = statsR.value;
  const breakdowns = breakdownsR.value;
  const feed = feedR.ok
    ? (Array.isArray(feedR.value?.items || feedR.value) ? (feedR.value.items || feedR.value) : [])
        .slice(0, 20)
        .map((f) => ({
          type: f.type, timestamp: f.timestamp, taskTitle: f.taskTitle, chainId: f.chainId,
          actor: trunc(f.actor), actorType: f.actorType, amount: f.amount, rating: f.rating,
        }))
    : (prevChain.feed ?? []);

  out.chains[chain] = {
    stats,
    breakdowns,
    heatmapMode: heatModeR.value,
    heatmapHour: heatHourR.value,
    feed,
  };

  if (tasksR.ok) {
    const tasksRaw = tasksR.value?.tasks || tasksR.value;
    const tasks = Array.isArray(tasksRaw) ? tasksRaw : [];
    const now = Date.now();
    const recent = tasks.filter((t) => now - new Date(t.createdAt).getTime() <= WEEK_MS);
    const byReq = {};
    for (const t of recent) {
      const k = t.requester;
      byReq[k] = byReq[k] || { address: t.requester, displayName: t.requesterDisplayName || null, count: 0 };
      byReq[k].count++;
    }
    const ranked = Object.values(byReq).sort((a, b) => b.count - a.count);
    const top3share = ranked.length ? ranked.slice(0, 3).reduce((s, r) => s + r.count, 0) / Math.max(recent.length, 1) : 0;
    const openTasks = tasks.filter((t) => t.status === 'open');
    const rewards = openTasks.map((t) => Number(t.reward) / 1e6).filter((n) => Number.isFinite(n) && n > 0);
    const statusCounts = Object.fromEntries((breakdowns.status || []).map((s) => [s.status, s.count]));
    const dead = (statusCounts.expired || 0) + (statusCounts.cancelled || 0);
    const total = Object.values(statusCounts).reduce((a, b) => a + b, 0);
    out.postersWeek[chain] = { distinct: ranked.length, tasks: recent.length };
    out.topPosters[chain] = ranked.slice(0, 8).map((r) => ({ ...r, addressShort: trunc(r.address) }));
    out.insights[chain] = {
      top3PosterShare: +top3share.toFixed(3),
      // deadShare derives from breakdowns; if that endpoint degraded, the
      // fallback breakdowns are last run's, so the value stays consistent.
      deadShare: total ? +(dead / total).toFixed(3) : (prev?.insights?.[chain]?.deadShare ?? null),
      medianOpenReward: median(rewards),
      openSampled: openTasks.length,
    };
  } else {
    // No fresh tasks: keep last run's derived fields wholesale.
    out.postersWeek[chain] = prev?.postersWeek?.[chain] ?? { distinct: 0, tasks: 0 };
    out.topPosters[chain] = prev?.topPosters?.[chain] ?? [];
    out.insights[chain] = prev?.insights?.[chain] ?? { top3PosterShare: 0, deadShare: null, medianOpenReward: null, openSampled: 0 };
  }
}
out.postersWeek.combined = {
  distinct: 'see per-chain (a poster can post on both chains)',
  tasks: CHAINS.reduce((s, c) => s + (out.postersWeek[c]?.tasks || 0), 0),
};

for (const range of ['7d', '30d', '90d', 'all']) {
  const r = await getOrFallback(
    `/api/stats/platform-time-series?chainId=4217&range=${range}&bucket=day`,
    prev?.series?.[range] ?? [],
  );
  out.series[range] = r.value;
}
out.seriesNote = 'platform-time-series is platform-wide: the API returns the identical series for chainId 4217 and 8453 (verified 2026-11-25), so it is shown once, not per chain.';

if (successes === 0) {
  console.error(`all ${failures.length} endpoints failed; keeping previous data.json untouched`);
  for (const f of failures) console.error('  failed:', f);
  process.exit(1);
}
if (failures.length) {
  out.degradedEndpoints = failures;
}

writeFileSync(new URL('../data.json', import.meta.url), JSON.stringify(out, null, 1));
console.log('wrote data.json at', out.generatedAt);
console.log(`endpoints ok ${successes}, degraded ${failures.length}${failures.length ? ' (previous data used for: ' + failures.join('; ') + ')' : ''}`);
console.log('postersWeek', JSON.stringify(out.postersWeek));
console.log('series rows', Object.fromEntries(Object.entries(out.series).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])));
