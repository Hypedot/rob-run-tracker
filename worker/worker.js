const BASE = "https://metaforge.app" + "/api/rob-run/servers";
const PLAYERS_URL = "https://metaforge.app" + "/api/rob-run/players";
const ENDPOINTS = {
  "EU (First-Timers)": { key: "eu_first_timers", url: `${BASE}?region=eu&type=first-timers`, region: "EU", color: 3447003 },
  "EU (Veterans)": { key: "eu_veterans", url: `${BASE}?region=eu&type=veterans`, region: "EU", color: 3447003 },
  "EC/NA (First-Timers)": { key: "ec_first_timers", url: `${BASE}?region=na&type=first-timers`, region: "EC", color: 15158332 },
  "EC/NA (Veterans)": { key: "ec_veterans", url: `${BASE}?region=na&type=veterans`, region: "EC", color: 15158332 },
};
const DISCORD_REGION_ROLES = {
  EU: "1580905936258859050",
  EC: "1580906060665983107",
};
const DISCORD_ROLES = {
  "EU (First-Timers)": "1580738017792884888",
  "EU (Veterans)": "1580903803765391400",
  "EC/NA (First-Timers)": "1580738314632175738",
  "EC/NA (Veterans)": "1580903978432991252",
};
const ADMIN_ROLE_IDS = [
  "1581016020573749308",
];
const ADMIN_USER_ID = "1550848225970487339";
const NTFY_ALL = "https://ntfy.sh" + "/robrun4223";
const NTFY_REGIONS = {
  EU: "https://ntfy.sh" + "/robrun4223-eu",
  EC: "https://ntfy.sh" + "/robrun4223-ec",
};
const UPDATE_WINDOW_SECONDS = 2 * 3600; // live-edit alerts for 2h (occupancy + FULL marking)
// --- DROP RADAR settings ---
const DROP_HISTORY_SECONDS = 7 * 86400; // learn from the last 7 days
const DROP_HISTORY_MAX = 800; // per mode, keeps the KV value small
const DROP_BURST_SECONDS = 90; // servers opening within 90s of each other = one "drop" (kept small: first-timers drop ~every 15 min at peak)
const DROP_GAP_MAX = 8 * 3600; // gaps longer than 8h (night / maintenance) are not learned from
const DROP_REGIME_SECONDS = 3 * 3600; // statistical ETA first uses only gaps that started in the last 3h (same "regime")
const DROP_TOD_WINDOW = 5400; // fallback: gaps that started within ±90 min of the same time of day
const DROP_POOL_MIN = 3; // minimum gaps needed for a statistical ETA
const SEEN_TTL_SECONDS = 6 * 3600; // how long a server stays "already alerted"
// --- Self-scoring / calibration ---
const LIVE_DROP_MAX_AGE = 1800; // only drops seen within 30 min of opening are scored (not silent seeding)
const SCORE_HISTORY_MAX = 50; // scores kept per mode in meta.scores
const CAP_LOG_MAX = 50; // (newestFiveHighCount, gap) samples kept per mode in meta.cap_log
const SCORE_MAX_AGE = 14 * 86400; // scores / capacity samples older than this are pruned
const CAL_WINDOW = 20; // calibration stats use the last 20 scored drops
const COVERAGE_LO = 0.75; // below this in-window rate -> widen the window
const COVERAGE_HI = 0.90; // above this in-window rate -> narrow the window
const SPREAD_MIN = 0.5;
const SPREAD_MAX = 4;
const MIN_HALF_WINDOW = 180; // statistical window is never narrower than ±3 min
const OVERDUE_GRACE_SECONDS = 900; // how long a missed prediction stays "overdue" before it goes "quiet"
// --- Veterans grid + daily wave ---
const GRID_MODES = new Set(["eu_veterans", "ec_veterans"]); // modes that run the fixed-cycle (grid) detector
const SCHED_PERIODS = [3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400]; // all divide 86400 (UTC-aligned)
const SCHED_TOL = 150; // ±2.5 min counts as "on the grid"
const SCHED_LOOKBACK = 36 * 3600; // phase can shift day to day -> fit on the last 36h only
const SCHED_MIN_HIT = 0.6; // grid must have fired in >= 60% of its past slots
const SCHED_MIN_INLIERS = 4;
const SCHED_MIN_SLOTS = 4;
// The site states a daily wave at 17:00 (rendered in UTC). UTC and London are identical in winter; if the
// game schedule turns out to follow London time, this needs a DST-aware value in late March.
const DAILY_WAVE_UTC_SECONDS = 17 * 3600;
const WAVE_LEARN_WINDOW = 1200; // veterans: learn the real wave offset from drops within ±20 min of 17:00
const WAVE_DEFAULT_HALF = 600; // default wave window ±10 min (observed 16:55-17:07)
const WAVE_LOOKAHEAD = DROP_GAP_MAX; // wave only counts as a candidate when it is within 8h
const OCC_MAP = { 0: "🟢 Empty", 1: "🟡 Low / Medium", 2: "🔴 High" };
const OCC_LABEL = { 0: "empty", 1: "low_medium", 2: "high" };
const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" };
// =====================================================================
// DROP RADAR: learns from every real server drop and predicts the next one per mode
//   - first-timers: weighted recent-gap model (time-of-day aware)
//   - veterans: fixed-cycle "grid" detector replaces the statistical ETA when it locks on
//   - all modes: the earlier of the base ETA and the next daily wave
//   - every live drop scores the forecast that was made for it; the window width self-calibrates
// =====================================================================
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
// Circular distance on a cycle of length `mod` (seconds). Used for time-of-day and grid-phase matching.
function circDist(a, b, mod = 86400) {
  const d = Math.abs(a - b) % mod;
  return Math.min(d, mod - d);
}
// Circular mean of (t mod P) -> phase in [0, P)
function circMean(ts, P) {
  let sx = 0, sy = 0;
  for (const t of ts) {
    const a = (2 * Math.PI * (t % P)) / P;
    sx += Math.cos(a);
    sy += Math.sin(a);
  }
  return (((Math.atan2(sy, sx) / (2 * Math.PI)) * P) + P) % P;
}
// Weighted quantile over [{ v, w }]
function wQuantile(items, q) {
  const s = [...items].sort((a, b) => a.v - b.v);
  const total = s.reduce((a, x) => a + x.w, 0);
  let acc = 0;
  for (const x of s) {
    acc += x.w;
    if (acc >= q * total) return x.v;
  }
  return s[s.length - 1].v;
}
// Several servers opening within DROP_BURST_SECONDS of the cluster's first one count as ONE drop.
// `raw` must be sorted ascending. Returns the cluster start times.
function mergeBursts(raw) {
  const drops = [];
  let clusterStart = 0;
  for (const t of raw) {
    if (!drops.length || t - clusterStart > DROP_BURST_SECONDS) {
      drops.push(t);
      clusterStart = t;
    }
  }
  return drops;
}
// How many of the 5 newest servers that existed BEFORE the drop at `ts` were at High occupancy.
// Logged for later analysis only; it never changes the ETA.
function highCountBefore(servers, ts) {
  if (!Array.isArray(servers)) return null;
  const older = servers
    .filter(s => s.startTs && Math.floor(s.startTs / 1000) < ts - DROP_BURST_SECONDS)
    .sort((a, b) => b.startTs - a.startTs)
    .slice(0, 5);
  if (older.length < 5) return null;
  return { high: older.filter(s => s.occupancy === 2).length };
}
// Records a server start time. Returns false if it was already known (duplicate).
// When the new timestamp is a genuinely NEW, LIVE drop (newest after burst merging), it also scores the
// forecast that was made for it and logs the capacity sample.
function recordDrop(meta, endpointKey, ts, opts = {}) {
  if (!meta.drops) meta.drops = {};
  const list = meta.drops[endpointKey] || (meta.drops[endpointKey] = []);
  if (list.includes(ts)) return false;
  list.push(ts);
  list.sort((a, b) => a - b);
  if (list.length > DROP_HISTORY_MAX) list.splice(0, list.length - DROP_HISTORY_MAX);
  if (opts.now && opts.now - ts <= LIVE_DROP_MAX_AGE) {
    const merged = mergeBursts(list);
    if (merged.length >= 2 && merged[merged.length - 1] === ts) {
      logDropOutcome(meta, endpointKey, ts, merged[merged.length - 2], opts.servers);
    }
  }
  return true;
}
// Scores the frozen forecast (meta.last_pred) against the real drop, logs (newestFiveHigh, gap),
// and nudges the per-mode window spread. Uses RAW (unclamped) forecast values only.
function logDropOutcome(meta, key, ts, prevDrop, servers) {
  const gap = ts - prevDrop;
  if (gap <= 0 || gap > DROP_GAP_MAX) return; // outage / overnight gap: not a fair sample
  // 1) capacity sample (analysis only, does NOT feed the ETA)
  const five = highCountBefore(servers, ts);
  if (five) {
    if (!meta.cap_log) meta.cap_log = {};
    const log = meta.cap_log[key] || (meta.cap_log[key] = []);
    log.push([five.high, gap, ts]);
    if (log.length > CAP_LOG_MAX) log.splice(0, log.length - CAP_LOG_MAX);
  }
  // 2) score the forecast made right after the previous drop
  const pred = meta.last_pred?.[key];
  if (pred && pred.for_last === prevDrop && Number.isFinite(pred.raw_eta)) {
    if (!meta.scores) meta.scores = {};
    const arr = meta.scores[key] || (meta.scores[key] = []);
    arr.push({
      t: ts,
      e: ts - pred.raw_eta, // error in seconds (positive = drop came later than predicted)
      w: ts >= pred.raw_lo && ts <= pred.raw_hi ? 1 : 0, // inside the predicted window?
      s: pred.src,
    });
    if (arr.length > SCORE_HISTORY_MAX) arr.splice(0, arr.length - SCORE_HISTORY_MAX);
    if (pred.src === "stat") adjustSpread(meta, key);
    delete meta.last_pred[key]; // a forecast is scored exactly once
  }
}
// Auto-calibration: target 75-90% in-window coverage. Only statistical forecasts steer the spread
// (grid / wave windows are fixed tolerances).
function adjustSpread(meta, key) {
  const recent = (meta.scores?.[key] || []).filter(s => s.s === "stat").slice(-CAL_WINDOW);
  if (recent.length < 10) return;
  const coverage = recent.reduce((a, s) => a + s.w, 0) / recent.length;
  if (!meta.spread) meta.spread = {};
  let sp = meta.spread[key] || 1;
  if (coverage < COVERAGE_LO) sp *= 1.12;
  else if (coverage > COVERAGE_HI) sp *= 0.93;
  meta.spread[key] = Math.round(Math.min(SPREAD_MAX, Math.max(SPREAD_MIN, sp)) * 100) / 100;
}
function pruneDrops(meta, now) {
  let changed = false;
  for (const k of Object.keys(meta.drops || {})) {
    const kept = meta.drops[k].filter(t => now - t <= DROP_HISTORY_SECONDS);
    if (kept.length !== meta.drops[k].length) { meta.drops[k] = kept; changed = true; }
  }
  return changed;
}
// Keeps the radar's extra state inside seen._meta small and clean.
function pruneMetaState(meta, now) {
  let changed = false;
  const validKeys = new Set(Object.values(ENDPOINTS).map(i => i.key));
  const listCaps = { scores: SCORE_HISTORY_MAX, cap_log: CAP_LOG_MAX };
  for (const field of Object.keys(listCaps)) {
    if (!meta[field] || typeof meta[field] !== "object") continue;
    for (const k of Object.keys(meta[field])) {
      const arr = meta[field][k];
      if (!validKeys.has(k) || !Array.isArray(arr)) { delete meta[field][k]; changed = true; continue; }
      const ts = e => (Array.isArray(e) ? e[2] : e?.t);
      let kept = arr.filter(e => Number.isFinite(ts(e)) && now - ts(e) <= SCORE_MAX_AGE);
      if (kept.length > listCaps[field]) kept = kept.slice(-listCaps[field]);
      if (kept.length !== arr.length) { meta[field][k] = kept; changed = true; }
    }
  }
  for (const field of ["last_pred", "spread"]) {
    if (!meta[field] || typeof meta[field] !== "object") continue;
    for (const k of Object.keys(meta[field])) {
      if (!validKeys.has(k)) { delete meta[field][k]; changed = true; }
    }
  }
  return changed;
}
// Freezes the forecast made right after each drop (raw, unclamped) so it can be scored later.
// It is only replaced when a new drop changes `for_last`, so the score reflects the original forecast.
function snapshotPredictions(meta, radar, now) {
  let changed = false;
  if (!meta.last_pred) meta.last_pred = {};
  for (const info of Object.values(ENDPOINTS)) {
    const r = radar[info.key];
    if (!r || r.raw_eta == null || r.last_drop == null) continue;
    const p = meta.last_pred[info.key];
    if (p && p.for_last === r.last_drop) continue;
    meta.last_pred[info.key] = {
      for_last: r.last_drop,
      raw_eta: r.raw_eta,
      raw_lo: r.raw_lo,
      raw_hi: r.raw_hi,
      src: r.source,
      made_at: now,
    };
    changed = true;
  }
  return changed;
}
// Statistical forecast: weighted quantiles of recent same-regime gaps (newest weigh more).
// Falls back to same-time-of-day gaps from earlier days when the last 3h hold too few gaps.
// Returns RAW values (never clamped to "now").
function predictNext(drops, spread = 1) {
  if (drops.length < DROP_POOL_MIN + 1) return null;
  const last = drops[drops.length - 1];
  const gaps = [];
  for (let i = 1; i < drops.length; i++) {
    const g = drops[i] - drops[i - 1];
    if (g > 0 && g <= DROP_GAP_MAX) gaps.push({ start: drops[i - 1], g });
  }
  let pool = gaps.filter(x => last - x.start <= DROP_REGIME_SECONDS);
  if (pool.length < 4) {
    pool = gaps.filter(x => circDist(x.start % 86400, last % 86400) <= DROP_TOD_WINDOW).slice(-12);
  }
  if (pool.length < DROP_POOL_MIN) return null;
  const items = pool.map((x, i) => ({ v: x.g, w: 1 + i * 0.5 })); // pool is chronological
  const mid = wQuantile(items, 0.5);
  const q1 = wQuantile(items, 0.25);
  const q3 = wQuantile(items, 0.75);
  const loHalf = Math.max(MIN_HALF_WINDOW, (mid - q1) * spread);
  const hiHalf = Math.max(MIN_HALF_WINDOW, (q3 - mid) * spread);
  return { eta: last + mid, lo: last + mid - loHalf, hi: last + mid + hiHalf, mid, n: pool.length };
}
// Veterans grid detector: finds a period (1h..24h) where drops keep landing at the same minute,
// ignores demand-driven extras, and checks how often past grid slots really fired.
function detectSchedule(drops, now) {
  const pts = drops.filter(t => now - t <= SCHED_LOOKBACK);
  if (pts.length < SCHED_MIN_INLIERS) return null;
  let best = null;
  for (const P of SCHED_PERIODS) {
    let phase = circMean(pts, P);
    for (let i = 0; i < 3; i++) { // refit on inliers only, so extras don't drag the phase
      const inl = pts.filter(t => circDist(t % P, phase, P) <= SCHED_TOL * 2);
      if (inl.length < 3) break;
      phase = circMean(inl, P);
    }
    const inliers = pts.filter(t => circDist(t % P, phase, P) <= SCHED_TOL);
    if (inliers.length < SCHED_MIN_INLIERS) continue;
    let slots = 0, hits = 0;
    for (let s = phase + Math.round((inliers[0] - phase) / P) * P; s <= now - SCHED_TOL; s += P) {
      slots++;
      if (pts.some(t => Math.abs(t - s) <= SCHED_TOL)) hits++;
    }
    if (slots < SCHED_MIN_SLOTS) continue;
    const hitRate = hits / slots;
    const score = hitRate * (inliers.length / pts.length);
    if (hitRate >= SCHED_MIN_HIT && (!best || score > best.score)) best = { P, phase, hitRate, score };
  }
  if (!best) return null;
  const { P, phase } = best;
  const slot = phase + Math.floor((now - phase) / P) * P; // latest slot <= now
  const fired = pts.some(t => t >= slot - SCHED_TOL && t <= now);
  // slot just passed and nothing yet -> keep it as the (possibly overdue) target, else roll to the next slot
  const next = !fired && now - slot <= SCHED_TOL + OVERDUE_GRACE_SECONDS ? slot : slot + P;
  return { period: P, hit_rate: best.hitRate, next_slot: Math.round(next) };
}
// Daily wave (17:00 UTC). For veterans the real offset is learned from history (the wave lands
// around 16:55-17:07); first-timers use the default window because demand drops would pollute the fit.
function waveInfo(drops, now, learn) {
  const W = DAILY_WAVE_UTC_SECONDS;
  let center = W;
  let half = WAVE_DEFAULT_HALF;
  if (learn) {
    const offs = [];
    for (const t of drops) {
      if (now - t > DROP_HISTORY_SECONDS) continue;
      const d = (t % 86400) - W;
      if (Math.abs(d) <= WAVE_LEARN_WINDOW) offs.push(d);
    }
    if (offs.length >= 3) {
      const m = median(offs);
      const mad = median(offs.map(o => Math.abs(o - m)));
      center = W + m;
      half = Math.min(900, Math.max(300, Math.round(mad * 2.5)));
    }
  }
  const dayStart = Math.floor(now / 86400) * 86400;
  let eta = dayStart + center;
  if (now > eta + half + OVERDUE_GRACE_SECONDS) eta += 86400; // today's wave is fully behind us -> tomorrow's
  return { eta: Math.round(eta), lo: Math.round(eta - half), hi: Math.round(eta + half) };
}
// Calibration over the last CAL_WINDOW scored drops: hits in window + median absolute error (seconds)
function calStats(scores) {
  const recent = (scores || []).slice(-CAL_WINDOW);
  if (!recent.length) return { n: 0, hits: 0, coverage: null, mae: null };
  const hits = recent.reduce((a, s) => a + (s.w ? 1 : 0), 0);
  return {
    n: recent.length,
    hits,
    coverage: Math.round((hits / recent.length) * 100) / 100,
    mae: Math.round(median(recent.map(s => Math.abs(s.e)))),
  };
}
function confidenceLevel(n, cal) {
  if (cal.n >= 10) return cal.coverage >= 0.8 ? "high" : cal.coverage >= 0.6 ? "medium" : "low";
  return n >= 8 ? "medium" : "low";
}
function computeRadar(meta, now, hotLabels = []) {
  const out = {};
  for (const [label, info] of Object.entries(ENDPOINTS)) {
    const key = info.key;
    const raw = (meta.drops?.[key] || []).filter(t => now - t <= DROP_HISTORY_SECONDS);
    // merge bursts: several servers opening together count as one drop
    const drops = mergeBursts(raw);
    const last = drops.length ? drops[drops.length - 1] : null;
    const isVet = GRID_MODES.has(key);
    const cal = calStats(meta.scores?.[key]);
    const spread = meta.spread?.[key] || 1;
    // 24 buckets (UTC hour) of drops over the history -> "busiest hours" chart
    const hourly = new Array(24).fill(0);
    for (const t of drops) hourly[new Date(t * 1000).getUTCHours()]++;
    const days = drops.length ? Math.max(1, (now - drops[0]) / 86400) : 1;
    // --- candidates (all RAW / unclamped) ---
    const stat = last ? predictNext(drops, spread) : null;
    const grid = isVet ? detectSchedule(drops, now) : null;
    const wave = waveInfo(drops, now, isVet);
    const cands = [];
    if (grid) {
      // a locked-on fixed cycle REPLACES the statistical ETA (the median of mixed gaps is wrong for it)
      cands.push({ src: "grid", eta: grid.next_slot, lo: grid.next_slot - SCHED_TOL, hi: grid.next_slot + SCHED_TOL, grace: OVERDUE_GRACE_SECONDS });
    } else if (stat) {
      cands.push({ src: "stat", eta: stat.eta, lo: stat.lo, hi: stat.hi, grace: Math.max(OVERDUE_GRACE_SECONDS, Math.round(stat.mid)) });
    }
    if (wave.eta - now <= WAVE_LOOKAHEAD) {
      cands.push({ src: "wave", eta: wave.eta, lo: wave.lo, hi: wave.hi, grace: OVERDUE_GRACE_SECONDS });
    }
    // earliest candidate that has not expired (expired = past its window + grace)
    const live = cands.filter(c => now <= c.hi + c.grace).sort((a, b) => a.eta - b.eta);
    const best = live[0] || null;
    // --- status transitions (pure function of history + now, so it can never get stuck) ---
    //   learning : not enough data and nothing scheduled
    //   on_track : now <= best.hi
    //   overdue  : now > best.hi (raw upper bound) and still inside the grace period
    //   quiet    : every candidate expired
    //   imminent : capacity signal (newest 5 all High) overrides on_track / overdue / quiet
    let status;
    if (best) status = now <= best.hi ? "on_track" : "overdue";
    else if (stat || grid || drops.length >= 5) status = "quiet";
    else status = "learning";
    if (hotLabels.includes(label) && status !== "learning") status = "imminent";
    const confidence = best?.src === "grid"
      ? (grid.hit_rate >= 0.8 ? "high" : "medium")
      : confidenceLevel(stat ? stat.n : 0, cal);
    out[key] = {
      label,
      status,
      source: best ? best.src : null, // "stat" | "grid" | "wave"
      confidence,
      samples: stat ? stat.n : Math.max(0, drops.length - 1),
      last_drop: last,
      typical_gap: stat ? Math.round(stat.mid) : null,
      // display values (clamped so they never point into the past)
      next_eta: best ? Math.round(Math.max(best.eta, now + 60)) : null,
      window_lo: best ? Math.round(Math.max(best.lo, now)) : null,
      window_hi: best ? Math.round(Math.max(best.hi, now + 120)) : null,
      // raw values (unclamped) - used for self-scoring
      raw_eta: best ? Math.round(best.eta) : null,
      raw_lo: best ? Math.round(best.lo) : null,
      raw_hi: best ? Math.round(best.hi) : null,
      spread,
      calibration: cal,
      schedule: grid ? { period: grid.period, hit_rate: Math.round(grid.hit_rate * 100) / 100 } : null,
      wave_eta: wave.eta,
      drops_1h: drops.filter(t => now - t <= 3600).length,
      drops_24h: drops.filter(t => now - t <= 86400).length,
      hourly_avg: hourly.map(c => Math.round((c / days) * 10) / 10), // avg drops per UTC hour per day
    };
  }
  return out;
}
function fmtGap(sec) {
  if (!sec) return "?";
  return sec < 3600 ? `${Math.round(sec / 60)}m` : `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
}
function waveLabel() {
  return `${String(Math.floor(DAILY_WAVE_UTC_SECONDS / 3600)).padStart(2, "0")}:00 UTC`;
}
// What produced the ETA. Returns null when nothing applies, and never shows "Collecting data…".
function sourceText(r) {
  if (r.source === "wave") return `📅 Daily wave (${waveLabel()})`;
  if (r.source === "grid" && r.schedule?.period) return `📐 Every ${fmtGap(r.schedule.period)} cycle`;
  if (r.typical_gap) return `Every ~${fmtGap(r.typical_gap)}`;
  return null;
}
// e.g. "last 20: 16 in window, ±6m" (null until at least 5 drops were scored)
function calText(r) {
  const c = r?.calibration;
  if (!c || c.n < 5 || c.mae == null) return null;
  return `last ${c.n}: ${c.hits} in window, ±${Math.max(1, Math.round(c.mae / 60))}m`;
}
// compact = true gives a single line (used by the status board, which has a 1024-char field limit)
function radarLine(r, now = Math.floor(Date.now() / 1000), compact = false) {
  if (!r) return "—";
  if (r.status === "learning") {
    return `📚 Collecting data… (${Math.min(r.samples || 0, 3)}/3 gaps logged)`;
  }
  const conf = { high: "🟢", medium: "🟡", low: "🟠" }[r.confidence] || "";
  let head;
  switch (r.status) {
    case "imminent":
      head = `🔥 **Imminent** — capacity maxed, ${r.next_eta && r.next_eta > now ? `due <t:${r.next_eta}:R>` : "any moment"} ${conf}`;
      break;
    case "on_track":
      head = `⏱ Next **<t:${r.next_eta}:R>** ${conf}`;
      break;
    case "overdue":
      head = `⚠️ **Overdue** (was due <t:${r.raw_eta}:R>) — any moment ${conf}`;
      break;
    default:
      return `💤 Quiet — last drop ${r.last_drop ? `<t:${r.last_drop}:R>` : "unknown"}${r.wave_eta ? ` · daily wave <t:${r.wave_eta}:R>` : ""}`;
  }
  // Discord renders <t:...:t> in each viewer's own timezone, so this IS local time for everyone
  const windowText = r.status === "on_track" && r.window_lo && r.window_hi
    ? `<t:${r.window_lo}:t> – <t:${r.window_hi}:t>`
    : null;
  const meta = [sourceText(r), calText(r)].filter(Boolean);
  if (compact) {
    return head + (windowText ? ` · ${windowText}` : "") + (meta.length ? ` · ${meta.join(" · ")}` : "");
  }
  const lines = [head];
  if (windowText) lines.push(`🕐 ${windowText}`);
  if (meta.length) lines.push(meta.join(" · "));
  return lines.join("\n");
}
function busiestHoursText(r) {
  if (!r?.hourly_avg?.some(v => v > 0)) return null;
  return r.hourly_avg
    .map((v, h) => ({ v, h }))
    .sort((a, b) => b.v - a.v)
    .slice(0, 3)
    .map(x => `${String(x.h).padStart(2, "0")}:00`)
    .join(", ") + " UTC";
}
function buildRadarEmbed(radar, updatedAt) {
  const now = updatedAt || Math.floor(Date.now() / 1000);
  const fields = Object.values(ENDPOINTS).map(info => {
    const r = radar?.[info.key];
    const extra = r && r.last_drop && r.status !== "learning"
      ? `\nLast drop <t:${r.last_drop}:R> · ${r.drops_1h} in last hour · ${r.drops_24h} in 24h` +
        (busiestHoursText(r) ? `\nBusiest: ${busiestHoursText(r)}` : "")
      : "";
    return { name: r?.label || info.key, value: (radarLine(r, now) + extra).slice(0, 1024), inline: false };
  });
  return {
    title: "🎯 Drop Radar — Next Server Predictions",
    description: "Learned from every real server drop over the last 7 days and scored against each new drop.\n🟢 high · 🟡 medium · 🟠 low confidence\n📊 \"last 20\" = predictions that landed inside their time window, ± median error",
    color: 10181046,
    fields,
    footer: { text: "Hyped ROB RUN Tracker • Drop Radar" },
    ...(updatedAt ? { timestamp: new Date(updatedAt * 1000).toISOString() } : {}),
  };
}
// =====================================================================
// VISITOR TRACKING (GLOBAL, KV-backed)
// =====================================================================
// All data lives in ONE KV key (`active_visitors_v1`) as a compact JSON map:
//   { "_ts": <last global write, ms>, "<16-hex hash of IP+UA>": <last seen, ms>, ... }
//
// KV free-tier write protection (layered):
//   1. Each isolate buffers visitors in memory (visitorBuffer) and flushes at most once per
//      VISITOR_SYNC_INTERVAL_MS (2 min), and only if the buffer is non-empty (idle = 0 writes).
//   2. Before writing, the flush re-reads the key and checks the global `_ts`: if ANY isolate
//      wrote less than 2 min ago, this isolate skips the write and keeps its buffer for next time.
//      This is what keeps many isolates / colos from multiplying the write rate.
//   3. /visitors forces a flush so the admin sees fresh numbers, but never writes more than
//      once per VISITOR_FORCE_MIN_GAP_MS (KV allows 1 write/sec per key).
//
// Known / accepted limitations (rough live counter, not exact analytics):
//   - Read-merge-write is last-write-wins: two isolates writing at the same instant can drop each
//     other's newest entries until their next ping (every 30s from the website).
//   - KV is eventually consistent: a read in another colo can lag by up to ~60s.
//   - Visitors are identified by IP + User-Agent, so two people behind the same NAT with the same
//     browser count as one. Only a hash is stored, never the raw IP.
const VISITORS_KV_KEY = "active_visitors_v1";
const VISITOR_WINDOW_MS = 180000; // visitor counts as active for 3 min after last ping
const VISITOR_SYNC_INTERVAL_MS = 120000; // max 1 KV write per 2 min (per isolate AND globally via _ts)
const VISITOR_FORCE_MIN_GAP_MS = 5000; // /visitors may write sooner, but never more often than this
const VISITOR_MAX_ENTRIES = 5000; // guard against the map growing without limit
const VISITOR_KV_TTL_SECONDS = 600; // key self-cleans if nobody visits (must be > the 3 min window)
const VISITOR_HASH_RE = /^[0-9a-f]{16}$/;
const visitorBuffer = new Map(); // hash -> last seen (ms), local to this isolate
let lastVisitorSync = 0; // when this isolate last claimed a sync slot
let visitorSyncPromise = null; // single-flight guard inside one isolate
async function hashVisitor(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ua = request.headers.get("User-Agent") || "unknown";
  const data = new TextEncoder().encode(`${env.VISITOR_SALT || ""}|${ip}|${ua}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest).slice(0, 8)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function pruneVisitorBuffer(nowMs) {
  const minTs = nowMs - VISITOR_WINDOW_MS;
  for (const [h, ts] of visitorBuffer) {
    if (ts < minTs) visitorBuffer.delete(h);
  }
}
// Removes expired / malformed entries (keeps "_ts"). Mutates and returns the map.
function pruneVisitorMap(map, nowMs) {
  const minTs = nowMs - VISITOR_WINDOW_MS;
  const maxTs = nowMs + 60000; // tolerate small clock skew, drop absurd future values
  for (const k of Object.keys(map)) {
    if (k === "_ts") continue;
    const v = map[k];
    if (!VISITOR_HASH_RE.test(k) || typeof v !== "number" || !Number.isFinite(v) || v < minTs || v > maxTs) {
      delete map[k];
    }
  }
  return map;
}
function capVisitorMap(map) {
  const keys = Object.keys(map).filter(k => k !== "_ts");
  if (keys.length <= VISITOR_MAX_ENTRIES) return;
  keys.sort((a, b) => map[a] - map[b]); // oldest first
  for (const k of keys.slice(0, keys.length - VISITOR_MAX_ENTRIES)) delete map[k];
}
function countVisitors(map) {
  return Object.keys(map).filter(k => k !== "_ts").length;
}
// Throws if KV itself fails (callers decide on the fallback). A corrupt value is treated as empty.
async function readVisitorsKV(env) {
  const raw = await env.STATE_KV.get(VISITORS_KV_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
// Read KV -> merge this isolate's buffer -> prune -> (maybe) write back.
// Returns { map, written } where `map` is the merged global view (used for the count).
async function syncVisitors(env, force) {
  const snapshot = [...visitorBuffer];
  const map = await readVisitorsKV(env); // may throw -> buffer is kept untouched
  const nowMs = Date.now();
  for (const [h, ts] of snapshot) {
    if (typeof map[h] !== "number" || map[h] < ts) map[h] = ts;
  }
  let lastGlobal = typeof map._ts === "number" && Number.isFinite(map._ts) ? map._ts : 0;
  if (lastGlobal > nowMs + 60000) lastGlobal = 0; // bogus future stamp must never block writes
  pruneVisitorMap(map, nowMs);
  capVisitorMap(map);
  const minGap = force ? VISITOR_FORCE_MIN_GAP_MS : VISITOR_SYNC_INTERVAL_MS;
  let written = false;
  if (snapshot.length > 0 && nowMs - lastGlobal >= minGap) {
    map._ts = nowMs;
    try {
      await env.STATE_KV.put(VISITORS_KV_KEY, JSON.stringify(map), { expirationTtl: VISITOR_KV_TTL_SECONDS });
      written = true;
      // Drop only what we flushed; entries refreshed meanwhile (newer ts) stay for the next flush
      for (const [h, ts] of snapshot) {
        if (visitorBuffer.get(h) === ts) visitorBuffer.delete(h);
      }
    } catch (err) {
      console.log("Visitor KV write failed:", err?.message || String(err));
      // buffer kept, will retry on the next slot
    }
  }
  return { map, written };
}
// Single-flight wrapper: never two syncs at once inside one isolate.
async function runVisitorSync(env, force) {
  while (visitorSyncPromise) {
    await visitorSyncPromise.catch(() => {});
  }
  const p = syncVisitors(env, force);
  visitorSyncPromise = p;
  try {
    return await p;
  } finally {
    if (visitorSyncPromise === p) visitorSyncPromise = null;
  }
}
// Called for every website /status request that carries a valid ?ping= id.
// Only touches memory; a KV flush is scheduled via ctx.waitUntil at most once per 2 min.
async function trackVisitor(request, env, ctx, pingId) {
  if (!pingId || !/^[a-zA-Z0-9_-]{6,40}$/.test(pingId)) return;
  const nowMs = Date.now();
  const hash = await hashVisitor(request, env);
  if (!visitorBuffer.has(hash) && visitorBuffer.size >= VISITOR_MAX_ENTRIES) {
    pruneVisitorBuffer(nowMs);
    if (visitorBuffer.size >= VISITOR_MAX_ENTRIES) return; // still full: refreshes are fine, new IDs are not
  }
  visitorBuffer.set(hash, nowMs);
  if (visitorBuffer.size > 0 && nowMs - lastVisitorSync >= VISITOR_SYNC_INTERVAL_MS) {
    lastVisitorSync = nowMs; // claim the slot before the async work so concurrent requests don't double-flush
    ctx.waitUntil(
      runVisitorSync(env, false).catch(err => console.log("Visitor flush failed:", err?.message || String(err)))
    );
  }
}
// Used by /visitors: force-merge the local buffer, then count the global active visitors.
// Falls back to this isolate's local count if KV is unreachable.
async function getGlobalVisitorCount(env) {
  try {
    const { map, written } = await runVisitorSync(env, true);
    if (written) lastVisitorSync = Date.now();
    return { count: countVisitors(map), degraded: false };
  } catch (err) {
    console.log("Visitor KV read failed:", err?.message || String(err));
    pruneVisitorBuffer(Date.now());
    return { count: visitorBuffer.size, degraded: true };
  }
}
// Constant-time string comparison for the registration token
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
function getPingText(label, regionCode) {
  const mentions = [];
  const reg = DISCORD_REGION_ROLES[regionCode];
  const spec = DISCORD_ROLES[label];
  if (reg) mentions.push(`<@&${reg}>`);
  if (spec && spec !== reg) mentions.push(`<@&${spec}>`);
  return mentions.join(" ");
}
function buildEmbed(label, color, srv, isUpdated = false) {
  const occupancy = OCC_MAP[srv.occupancy] || "Unknown";
  const uptimeText = srv.startTs
    ? `<t:${Math.floor(srv.startTs / 1000)}:R>`
    : "Just now";
  // FULL as soon as occupancy is High, also on the very first post (a server can open already full)
  const isFull = srv.occupancy === 2;
  return {
    title: isFull
      ? `🔴 FULL — ${srv.name || `ID-${srv.id}`}`
      : `🚨 New ROB RUN Server Open — ${srv.name || `ID-${srv.id}`}`,
    color: isFull ? 9807270 : color, // grey out full servers so the channel shows what is still joinable
    fields: [
      { name: "Region & Mode", value: label, inline: true },
      { name: "Server ID", value: `\`${srv.id}\``, inline: true },
      { name: "Occupancy", value: occupancy, inline: true },
      { name: "Server Uptime", value: uptimeText, inline: true },
    ],
    footer: { text: isUpdated ? "ROB RUN Live Server Tracker • Pop updated live" : "ROB RUN Live Server Tracker" },
  };
}
async function sendDropLikelyAlert(env, label, regionCode, color, radarEntry = null, now = Math.floor(Date.now() / 1000)) {
  let msg = `Newest 5 **${label}** servers are at **High Capacity** — **LIKELY to drop a new server in the next 10 min!**`;
  if (radarEntry && radarEntry.status !== "learning") {
    msg += `\n\n🎯 **Drop Radar:** ${radarLine(radarEntry, now)}`;
  }
  if (env.DISCORD_WEBHOOK) {
    await notify(env.DISCORD_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: getPingText(label, regionCode),
        embeds: [{
          title: `⏳ New ${label} Server Drop Incoming!`,
          description: `${msg}\n\nKeep the live tracker open: https://hyped-rob-run-tracker.pages.dev/`,
          color: 16753920,
          timestamp: new Date().toISOString(),
          footer: { text: "Hyped ROB RUN Tracker • Capacity Predictor" },
        }],
      }),
    }).catch(() => {});
  }
  await Promise.allSettled(
    [NTFY_ALL, NTFY_REGIONS[regionCode]].filter(Boolean).map(url =>
      notify(url, {
        method: "POST",
        body: `[${label}] Last 5 servers High Capacity - LIKELY to drop a new server in the next 10 min!`,
        headers: { Title: `${label} Drop Likely (under 10m)`, Priority: "high" },
      })
    )
  );
}
async function sendAdminDiscordAlert(env, { isDown, strikes = 0, failedEndpoints = [] }) {
  if (!env.ADMIN_WEBHOOK) return;
  const payload = isDown
    ? {
        content: `<@${ADMIN_USER_ID}> 🚨 **Tracker Data Fetch Failed!**`,
        embeds: [{
          title: "⚠️ MetaForge API Health Alert",
          description: `Failed **${strikes}** consecutive runs:\n\n${failedEndpoints.join("\n")}`.slice(0, 4000),
          color: 15158332,
          timestamp: new Date().toISOString(),
          footer: { text: "Hyped ROB RUN Tracker • Admin Health Monitor" },
        }],
      }
    : {
        embeds: [{
          title: "✅ MetaForge API Recovered",
          description: "All 4 ROB RUN endpoints are responding normally again.",
          color: 3066993,
          timestamp: new Date().toISOString(),
          footer: { text: "Hyped ROB RUN Tracker • Admin Health Monitor" },
        }],
      };
  await notify(env.ADMIN_WEBHOOK, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}
async function sendAlerts(env, label, regionCode, color, srv) {
  let messageId = null;
  if (env.DISCORD_WEBHOOK) {
    try {
      const resp = await notify(`${env.DISCORD_WEBHOOK}?wait=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: getPingText(label, regionCode),
          embeds: [buildEmbed(label, color, srv, false)],
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        messageId = data.id || null;
      }
    } catch {}
  }
  const pushText = `[${label}] ${srv.name || `ID-${srv.id}`} (ID: ${srv.id}) is now UP!`;
  await Promise.allSettled(
    [NTFY_ALL, NTFY_REGIONS[regionCode]].filter(Boolean).map(url =>
      notify(url, {
        method: "POST",
        body: pushText,
        headers: { Title: `New ${regionCode} Server Open!`, Priority: "high" },
      })
    )
  );
  return messageId;
}
async function updateDiscordAlert(env, messageId, label, regionCode, color, srv) {
  if (!env.DISCORD_WEBHOOK || !messageId) return;
  await notify(`${env.DISCORD_WEBHOOK}/messages/${messageId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: getPingText(label, regionCode),
      embeds: [buildEmbed(label, color, srv, true)],
    }),
  }).catch(() => {});
}
async function sendMaintenanceAlert(env, isActive, notice) {
  const pingText = `<@&${DISCORD_REGION_ROLES.EU}> <@&${DISCORD_REGION_ROLES.EC}>`;
  const title = isActive ? "🛠️ ROB RUN Maintenance / Update Started" : "✅ ROB RUN Servers Are Back Online!";
  const desc = isActive
    ? (notice || "ROB RUN servers are currently offline for maintenance or a game update.")
    : "Maintenance has ended and servers are back online.";
  const color = isActive ? 16753920 : 3066993;
  if (env.DISCORD_WEBHOOK) {
    await notify(env.DISCORD_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: pingText,
        embeds: [{ title, description: desc, color, footer: { text: "ROB RUN Live Server Tracker" } }],
      }),
    }).catch(() => {});
  }
  await notify(NTFY_ALL, {
    method: "POST",
    body: isActive ? `Maintenance is active! ${desc}` : "Maintenance is over! Servers are back online.",
    headers: { Title: isActive ? "ROB RUN Maintenance Started" : "ROB RUN Servers Back Online!", Priority: "high" },
  }).catch(() => {});
}
async function updateStatusBoard(env, meta, okCount, maintInfo, counts, nowTs, radar = null) {
  if (!env.STATUS_WEBHOOK) return;
  const isMaint = Boolean(maintInfo?.active);
  const gameStatus = isMaint
    ? `🛠️ Maintenance Active${maintInfo.notice ? ` (${maintInfo.notice})` : ""}`
    : okCount === 0 ? "⚠️ MetaForge API Unreachable" : "🟢 Online & Operational";
  const color = isMaint ? 16753920 : okCount === 0 ? 15158332 : 3066993;
  const trackerStatus = okCount > 0 ? `🟢 Active (${okCount}/4 endpoints OK)` : `🔴 Retrying (Strike ${meta.fail_streak || 1}/3)`;
  const embed = {
    title: "📡 Hyped — ROB RUN Live Status Board",
    color,
    fields: [
      { name: "Tracker Health", value: trackerStatus, inline: true },
      { name: "Game Servers", value: gameStatus, inline: true },
      {
        name: "Players In-Game",
        value: typeof meta.online_players === "number" && meta.online_players > 0
          ? `🎮 **${meta.online_players.toLocaleString()}**`
          : "🎮 *API Offline*",
        inline: true,
      },
      { name: "Last Checked", value: `<t:${nowTs}:R>`, inline: true },
      { name: "EU Open Servers", value: `First-Timers: **${counts.eu_first_timers}**\nVeterans: **${counts.eu_veterans}**`, inline: true },
      { name: "EC/NA Open Servers", value: `First-Timers: **${counts.ec_first_timers}**\nVeterans: **${counts.ec_veterans}**`, inline: true },
      ...(radar
        ? [{
            name: "🎯 Drop Radar",
            value: Object.values(ENDPOINTS).map(i => `**${radar[i.key]?.label}:** ${radarLine(radar[i.key], nowTs, true)}`).join("\n").slice(0, 1024),
            inline: false,
          }]
        : []),
    ],
    footer: { text: "Auto-updates every 60 seconds • Hyped ROB RUN Tracker" },
  };
  if (meta.status_message_id) {
    const resp = await notify(`${env.STATUS_WEBHOOK}/messages/${meta.status_message_id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    }).catch(() => null);
    if (resp && resp.ok) return;
  }
  const postResp = await notify(`${env.STATUS_WEBHOOK}?wait=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds: [embed] }),
  }).catch(() => null);
  if (postResp && postResp.ok) {
    // FIX: a malformed body here used to throw out of runScan before "seen" was saved
    const data = await postResp.json().catch(() => null);
    if (data?.id) meta.status_message_id = data.id;
  }
}
// The 5 newest servers by start time (the API's own order is not by age).
// Used by both the drop predictor and /testdrop so they always agree.
function newestFive(servers) {
  return [...(servers || [])].sort((a, b) => (b.startTs || 0) - (a.startTs || 0)).slice(0, 5);
}
// Cache-busted MetaForge fetch: unique ?t= on every call + no-cache headers + no-store,
// so no edge cache can serve a stale list during the 15-second polling loop.
function mfFetch(env, url, timeoutMs) {
  const u = new URL(url);
  u.searchParams.set("t", Date.now().toString());
  return fetch(u.toString(), {
    headers: { ...mfHeaders(env), "Cache-Control": "no-cache", Pragma: "no-cache" },
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
}
// Discord / ntfy calls with a hard 5s timeout, so one hung request can't stretch a scan
// past the overlap guard (fetch has no timeout by default).
function notify(url, init = {}) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
}
function mfHeaders(env) {
  const h = { "User-Agent": "HypedRobRunTracker/1.0" };
  if (env.METAFORGE_API_KEY) h["X-API-Key"] = env.METAFORGE_API_KEY;
  return h;
}
let isScanning = false; // lock: a second scan in this isolate returns instead of overlapping
async function runScan(env, fetchPlayers = false) {
  if (isScanning) return;
  isScanning = true;
  try {
    const rawSeen = await env.STATE_KV.get("seen");
    // FIX: a corrupt "seen" value used to crash every scan forever (and spam the admin alert).
    // Now it falls back to an empty state and runs silently (firstRun) instead.
    let seen = {};
    if (rawSeen) {
      try {
        const parsed = JSON.parse(rawSeen);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) seen = parsed;
        else console.log("seen was not an object - starting fresh");
      } catch (err) {
        console.log("seen JSON corrupt - starting fresh:", err?.message || String(err));
      }
    }
    const meta = seen._meta || (seen._meta = { fail_streak: 0, alerted: false });
    // Silent run on first start OR when migrating from the old key format (prevents a burst of re-alerts on deploy)
    const firstRun = !rawSeen || meta.key_version !== 2;
    meta.key_version = 2;
    const now = Math.floor(Date.now() / 1000);
    let okCount = 0;
    const failedEndpoints = [];
    let maintInfo = null;
    let seenChanged = false;
    const counts = { eu_first_timers: 0, eu_veterans: 0, ec_first_timers: 0, ec_veterans: 0 };
    const endpointsOut = {};
    const dropWatchActive = [];
    const pendingDropAlerts = [];
    if (!meta.drop_cooldowns) meta.drop_cooldowns = {};
    // Phase 1: fetch all 4 endpoints concurrently (network only, no shared state touched).
    // Each fetch catches its own error so Promise.all never rejects.
    const fetched = await Promise.all(
      Object.entries(ENDPOINTS).map(async ([label, info]) => {
        try {
          const resp = await mfFetch(env, info.url, 8000);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const res = await resp.json();
          if (!Array.isArray(res.servers)) throw new Error("Invalid JSON payload");
          return { label, info, res };
        } catch (err) {
          return { label, info, err };
        }
      })
    );
    if (fetchPlayers) {
      const pResp = await mfFetch(env, PLAYERS_URL, 5000).catch(() => null);
      const pData = pResp?.ok ? await pResp.json().catch(() => null) : null;
      const rawPlayers = pData?.current ?? pData?.online ?? pData?.players ?? pData?.count ?? pData?.total ?? pData?.playerCount ?? (typeof pData === "number" ? pData : null);
      const totalPlayers = Number(rawPlayers);
      if (Number.isFinite(totalPlayers) && totalPlayers > 0 && meta.online_players !== totalPlayers) {
        meta.online_players = totalPlayers;
        seenChanged = true;
      }
    }
    // Phase 2: process results sequentially, in the original endpoint order,
    // so shared state (seen, counts, alerts) is mutated without races.
    for (const { label, info, res, err: fetchErr } of fetched) {
      if (fetchErr) {
        failedEndpoints.push(`• **${label}**: \`${fetchErr.name === "TimeoutError" ? "Timeout (8s)" : fetchErr.message}\``);
        continue;
      }
      try {
        if (!maintInfo && res.maintenance) maintInfo = res.maintenance;
        const servers = res.servers;
        counts[info.key] = res.total ?? servers.length;
        endpointsOut[info.key] = {
          total: counts[info.key],
          servers: servers.map(s => ({
            id: s.id,
            name: s.name,
            occupancy: s.occupancy,
            occupancy_label: OCC_LABEL[s.occupancy] || "unknown",
            wipe_ts: s.startTs ? Math.floor(s.startTs / 1000) + 7 * 86400 : null,
          })),
        };
        // Check if last 5 servers in this region/mode are High occupancy (occupancy === 2)
        if (servers.length >= 5) {
          // FIX: the API order is not by age -> take the 5 newest by start time
          const lastFive = newestFive(servers);
          const allHigh = lastFive.every(s => s.occupancy === 2);
          if (allHigh) {
            dropWatchActive.push(label);
            const lastAlert = meta.drop_cooldowns[info.key] || 0;
            if (now - lastAlert >= 900) { // 15-minute cooldown
              meta.drop_cooldowns[info.key] = now;
              seenChanged = true;
              pendingDropAlerts.push({ label, info }); // sent after the radar is computed (adds ETA)
            }
          }
        }
        // Oldest first: drops are recorded in chronological order, so the newest one of a burst is
        // always the one that is scored, and alerts go out oldest -> newest.
        const ordered = [...servers].sort((a, b) => (a.startTs || 0) - (b.startTs || 0));
        for (const srv of ordered) {
          // FIX: key = endpoint + server id ONLY. startTs is stored in the entry, not in the key,
          // so a flickering/missing startTs can no longer create a "new" server.
          const uKey = `${info.key}:${srv.id}`;
          const startSec = srv.startTs ? Math.floor(srv.startTs / 1000) : null;
          const isTrulyNew = !startSec || (now - startSec) <= 1800; // Only alert if <= 30 mins old
          const isSeedable = startSec && (now - startSec) <= 86400; // servers < 24h old also feed Drop Radar (silently)
          // Same id but a genuinely different server (id reused after a wipe) -> treat as new
          if (seen[uKey] && startSec && seen[uKey].start && Math.abs(seen[uKey].start - startSec) > 3600) {
            delete seen[uKey];
          }
          if (!seen[uKey]) {
            // DROP RADAR: log every genuinely new server (also on silent runs, so learning starts at once).
            // Live new drops also score the previous forecast (see recordDrop / logDropOutcome).
            if ((isTrulyNew || isSeedable) && recordDrop(meta, info.key, startSec || now, { now, servers })) seenChanged = true;
            let msgId = null;
            if (!firstRun && isTrulyNew) {
              msgId = await sendAlerts(env, label, info.region, info.color, srv);
            }
            seen[uKey] = { first_seen: now, start: startSec, message_id: msgId, last_occ: srv.occupancy };
            seenChanged = true;
          } else {
            const entry = seen[uKey];
            if (entry.message_id && (now - entry.first_seen) <= UPDATE_WINDOW_SECONDS && srv.occupancy !== entry.last_occ) {
              await updateDiscordAlert(env, entry.message_id, label, info.region, info.color, srv);
              entry.last_occ = srv.occupancy;
              seenChanged = true;
            }
          }
        }
        // Only mark the endpoint as "fully processed" once everything above finished without throwing
        // FIX: okCount used to be incremented BEFORE processing, so an endpoint that threw mid-way was
        // counted as OK (and as failed) at the same time, which could trigger a false maintenance/health result.
        okCount++;
      } catch (err) {
        failedEndpoints.push(`• **${label}**: \`${err.name === "TimeoutError" ? "Timeout (8s)" : err.message}\``);
      }
    }
    // DROP RADAR: prune old history/state, compute predictions, freeze new forecasts for scoring,
    // then send any pending "drop incoming" alerts
    if (pruneDrops(meta, now)) seenChanged = true;
    if (pruneMetaState(meta, now)) seenChanged = true;
    const radar = computeRadar(meta, now, dropWatchActive);
    if (snapshotPredictions(meta, radar, now)) seenChanged = true;
    for (const { label, info } of pendingDropAlerts) {
      await sendDropLikelyAlert(env, label, info.region, info.color, radar[info.key], now);
    }
    // Maintenance start/end check: only when ALL endpoints responded
    if (okCount === Object.keys(ENDPOINTS).length) {
      const isMaint = Boolean(maintInfo?.active);
      const wasMaint = Boolean(meta.maintenance_active);
      if (isMaint && !wasMaint) await sendMaintenanceAlert(env, true, maintInfo?.notice);
      else if (!isMaint && wasMaint) await sendMaintenanceAlert(env, false);
      if (meta.maintenance_active !== isMaint) {
        meta.maintenance_active = isMaint;
        seenChanged = true;
      }
    }
    if (okCount < Object.keys(ENDPOINTS).length) {
      meta.fail_streak = (meta.fail_streak || 0) + 1;
      seenChanged = true;
      if (meta.fail_streak >= 3 && !meta.alerted) {
        await sendAdminDiscordAlert(env, {
          isDown: true,
          strikes: meta.fail_streak,
          failedEndpoints,
        });
        meta.alerted = true;
      }
    } else {
      if (meta.alerted) {
        await sendAdminDiscordAlert(env, { isDown: false });
      }
      if (meta.fail_streak !== 0 || meta.alerted) {
        meta.fail_streak = 0;
        meta.alerted = false;
        seenChanged = true;
      }
    }
    // FIX: the API only returns a 25-server window per endpoint (total can be 300+), so servers
    // constantly slide in and out of view. Deleting a key just because it is missing from this
    // window made the same server look "new" when it slid back in -> duplicate alert.
    // Now entries expire by AGE only. Alerts only fire for servers <= 30 min old, so 6h is plenty.
    for (const k of Object.keys(seen)) {
      if (k === "_meta") continue;
      const e = seen[k];
      const oldFormat = !k.includes(":"); // keys from the old `${label}-${id}-${ts}` format
      const expired = !e || typeof e.first_seen !== "number" || (now - e.first_seen) > SEEN_TTL_SECONDS;
      if (oldFormat || expired) {
        delete seen[k];
        seenChanged = true;
      }
    }
    const prevBoardId = meta.status_message_id;
    await updateStatusBoard(env, meta, okCount, maintInfo, counts, now, radar);
    if (meta.status_message_id !== prevBoardId) seenChanged = true;
    if (okCount > 0) {
      const lastStatusWrite = meta.last_status_write || 0;
      if (seenChanged || (now - lastStatusWrite) >= 300) {
        const statusPayload = {
          schema_version: 1,
          updated_at: now,
          maintenance: { active: Boolean(maintInfo?.active), notice: maintInfo?.notice || null },
          counts,
          drop_watch: dropWatchActive,
          drop_radar: radar,
          online_players: meta.online_players ?? null,
          endpoints: endpointsOut,
        };
        // FIX: if this put threw (e.g. KV write limit), "seen" below was never saved even though alerts
        // had already been sent -> the same servers were re-alerted on the next scan. Now isolated.
        try {
          await env.STATE_KV.put("status", JSON.stringify(statusPayload));
          meta.last_status_write = now;
          seenChanged = true;
        } catch (err) {
          console.log("status KV write failed:", err?.message || String(err));
        }
      }
    }
    if (seenChanged || !rawSeen) {
      const payload = JSON.stringify(seen);
      try {
        await env.STATE_KV.put("seen", payload);
      } catch (err) {
        // one retry: losing this write means duplicate alerts on the next scan
        console.log("seen KV write failed, retrying once:", err?.message || String(err));
        await new Promise(r => setTimeout(r, 500));
        await env.STATE_KV.put("seen", payload);
      }
    }
  } finally {
    isScanning = false;
  }
}
// --- SLASH COMMAND & TRACKER STATUS HELPERS ---
function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}
async function verifyDiscordRequest(request, publicKey) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const rawBody = await request.text();
  if (!signature || !timestamp || !publicKey) return { isValid: false, body: null };
  // FIX: a malformed signature / key or non-JSON body used to throw -> unhandled 500 instead of a clean 401
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      hexToBytes(publicKey),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const isValid = await crypto.subtle.verify(
      "Ed25519",
      key,
      hexToBytes(signature),
      new TextEncoder().encode(timestamp + rawBody)
    );
    if (!isValid) return { isValid: false, body: null };
    return { isValid: true, body: JSON.parse(rawBody) };
  } catch (err) {
    console.log("Discord signature verification error:", err?.message || String(err));
    return { isValid: false, body: null };
  }
}
// Discord only allows 3s for the first response. For slower commands we answer with a "deferred"
// ephemeral response right away and edit it once the work is done (followups are valid for 15 min).
async function editOriginalResponse(env, body, content) {
  const appId = body.application_id || env.DISCORD_APP_ID;
  if (!appId || !body.token) return;
  await notify(`https://discord.com/api/v10/webhooks/${appId}/${body.token}/messages/@original`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: String(content).slice(0, 2000), allowed_mentions: { parse: [] } }),
  }).catch(err => console.log("editOriginalResponse failed:", err?.message || String(err)));
}
function deferEphemeral(ctx, env, body, work) {
  ctx.waitUntil((async () => {
    let content;
    try {
      content = await work();
    } catch (err) {
      console.log("Deferred command failed:", err?.message || String(err));
      content = "❌ Something went wrong while running this command. Please try again.";
    }
    await editOriginalResponse(env, body, content);
  })());
  return Response.json({ type: 5, data: { flags: 64 } });
}
async function updatePersonalTrackerStatus(env, state, note) {
  const now = Math.floor(Date.now() / 1000);
  const config = {
    good: {
      title: "🟢 Hyped Tracker — Online & Working",
      color: 3066993,
      defaultDesc: "All tracker systems, Discord alerts, and the live website are running smoothly.",
    },
    updating: {
      title: "🛠️ Hyped Tracker — Updating App",
      color: 16753920,
      defaultDesc: "Currently deploying updates or new features. Alerts may pause briefly.",
    },
    offline: {
      title: "🔴 Hyped Tracker — Offline",
      color: 15158332,
      defaultDesc: "The tracker is temporarily offline. Investigating now.",
    },
  }[state];
  const raw = await env.STATE_KV.get("tracker_manual");
  // FIX: corrupt stored JSON used to make every status command fail permanently
  let saved = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed;
    } catch {}
  }
  saved.state = state;
  saved.note = note || config.defaultDesc;
  saved.updated_at = now;
  const embed = {
    title: config.title,
    description: saved.note,
    color: config.color,
    fields: [{ name: "Last Updated", value: `<t:${now}:R>`, inline: true }],
    footer: { text: "Hyped ROB RUN Tracker • Manual Status" },
  };
  if (env.TRACKER_STATUS) {
    let edited = false;
    if (saved.message_id) {
      const patch = await notify(`${env.TRACKER_STATUS}/messages/${saved.message_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ embeds: [embed] }),
      }).catch(() => null);
      if (patch && patch.ok) edited = true;
    }
    if (!edited) {
      const post = await notify(`${env.TRACKER_STATUS}?wait=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ embeds: [embed] }),
      }).catch(() => null);
      if (post && post.ok) {
        const data = await post.json().catch(() => null);
        if (data?.id) saved.message_id = data.id;
      }
    }
  }
  await env.STATE_KV.put("tracker_manual", JSON.stringify(saved));
  return saved;
}
// Manual /testalert diagnostic (runs inside ctx.waitUntil so Discord never times out)
async function runTestAlert(env) {
  let passed = 0;
  const testResults = await Promise.all(
    Object.entries(ENDPOINTS).map(async ([label, info]) => {
      try {
        const resp = await mfFetch(env, info.url, 2500);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const res = await resp.json();
        if (!Array.isArray(res.servers)) throw new Error("Invalid JSON");
        passed++;
        return `• **${label}**: ✅ SUCCEEDED (${res.total ?? res.servers.length} servers)`;
      } catch (err) {
        return `• **${label}**: ❌ FAILED (\`${err.name === "TimeoutError" ? "Timeout" : err.message}\`)`;
      }
    })
  );
  const allOk = passed === Object.keys(ENDPOINTS).length;
  if (env.ADMIN_WEBHOOK) {
    await notify(env.ADMIN_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: allOk ? "" : `<@${ADMIN_USER_ID}> 🚨 **Manual Health Check: FAILED!**`,
        embeds: [{
          title: allOk ? "✅ Manual Health Check: SUCCEEDED" : "❌ Manual Health Check: FAILED",
          description: `**${passed}/${Object.keys(ENDPOINTS).length} endpoints responded:**\n\n${testResults.join("\n")}`,
          color: allOk ? 3066993 : 15158332,
          timestamp: new Date().toISOString(),
          footer: { text: "Hyped ROB RUN Tracker • Manual Diagnostic" },
        }],
      }),
    }).catch(() => {});
  }
}
// Throttle for the "runScan crashed" admin alert: a persistent crash would otherwise ping every 15s.
let lastCrashAlertMs = 0;
const CRASH_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      // OVERLAP GUARD: the next cron fires at +60s. Scans normally start at 0/15/30/45s;
      // if slow scans pushed the schedule back, skip the rest instead of running into the next minute
      // (two overlapping runs read the same "seen" state and can both alert the same server).
      const cronStart = Date.now();
      const LAST_SCAN_START_MS = 47000; // leaves >= 13s for the last scan (8s fetch timeout + alerts)
      for (let i = 0; i < 4; i++) {
        if (Date.now() - cronStart > LAST_SCAN_START_MS) {
          console.log(`Overlap guard: skipped scans ${i + 1}-4 (${Date.now() - cronStart}ms elapsed)`);
          break;
        }
        const t0 = Date.now();
        await runScan(env, i === 0).catch(async err => {
          console.log("runScan crashed:", err?.message || String(err));
          if (Date.now() - lastCrashAlertMs < CRASH_ALERT_COOLDOWN_MS) return;
          lastCrashAlertMs = Date.now();
          await sendAdminDiscordAlert(env, {
            isDown: true,
            strikes: 1,
            failedEndpoints: [`• **runScan crashed**: \`${err?.message || String(err)}\``],
          });
        });
        if (i < 3) {
          const wait = Math.max(1000, 15000 - (Date.now() - t0));
          await sleep(wait);
        }
      }
    })());
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 1. Slash Command Registration Route (protected by the Authorization header: "Bearer <DISCORD_BOT_TOKEN>" or the raw token)
    if (url.pathname === "/register-commands") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (!token || !env.DISCORD_BOT_TOKEN || !safeEqual(token, env.DISCORD_BOT_TOKEN)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.DISCORD_APP_ID) {
        return new Response("Missing DISCORD_APP_ID", { status: 400 });
      }
      const commands = [
        { name: "good", description: "Set tracker status to Online & Working", default_member_permissions: "8", options: [{ name: "note", description: "Optional status note", type: 3, required: false }] },
        { name: "updating", description: "Set tracker status to Updating App", default_member_permissions: "8", options: [{ name: "note", description: "What are you updating?", type: 3, required: false }] },
        { name: "offline", description: "Set tracker status to Offline", default_member_permissions: "8", options: [{ name: "note", description: "Reason why tracker is offline", type: 3, required: false }] },
        { name: "testalert", description: "Send a test health alert ping to #admin-alerts", default_member_permissions: "8" },
        { name: "visitors", description: "Check current live website visitors", default_member_permissions: "8" },
        { name: "testdrop", description: "Check live capacity of the last 5 servers in each region", default_member_permissions: "8" },
        { name: "nextdrop", description: "🎯 Drop Radar: when will the next server open in each mode?" }, // public, everyone can use
      ];
      const discordApi = ["https://discord.com", "api", "v10", "applications", env.DISCORD_APP_ID, "commands"].join("/");
      try {
        const res = await fetch(discordApi, {
          method: "PUT",
          headers: {
            Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(commands),
          signal: AbortSignal.timeout(10000),
        });
        return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } });
      } catch (err) {
        return new Response(`Registration request failed: ${err?.message || String(err)}`, { status: 502 });
      }
    }
    // 2. Discord Slash Command Interactions Endpoint
    if (request.method === "POST" && url.pathname === "/interactions") {
      const { isValid, body } = await verifyDiscordRequest(request, env.DISCORD_PUBLIC_KEY);
      if (!isValid || !body) return new Response("Invalid signature", { status: 401 });
      if (body.type === 1) {
        return Response.json({ type: 1 });
      }
      if (body.type === 2 && body.data?.name === "nextdrop") {
        // Public command (no admin check): shows the Drop Radar from the last scan
        // Recomputed live from the drop history, so ETAs/status are never stale
        try {
          const [seenRaw, statusRaw] = await Promise.all([env.STATE_KV.get("seen"), env.STATE_KV.get("status")]);
          const meta = seenRaw ? JSON.parse(seenRaw)._meta : null;
          if (!meta?.drops) {
            return Response.json({ type: 4, data: { content: "📚 Drop Radar is still warming up — try again in a few minutes.", flags: 64 } });
          }
          let hot = [];
          try { hot = statusRaw ? JSON.parse(statusRaw).drop_watch || [] : []; } catch {}
          const nowTs = Math.floor(Date.now() / 1000);
          return Response.json({
            type: 4,
            data: {
              embeds: [buildRadarEmbed(computeRadar(meta, nowTs, hot), nowTs)],
              components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open Live Tracker", url: "https://hyped-rob-run-tracker.pages.dev/" }] }],
            },
          });
        } catch (err) {
          console.log("/nextdrop failed:", err?.message || String(err));
          return Response.json({ type: 4, data: { content: "⚠️ Drop Radar is temporarily unavailable — try again in a moment.", flags: 64 } });
        }
      }
      if (body.type === 2) {
        // Admin check first
        const memberRoles = body.member?.roles || [];
        const perms = BigInt(body.member?.permissions || "0");
        const isDiscordAdmin = (perms & 8n) === 8n;
        const isAdmin = isDiscordAdmin || ADMIN_ROLE_IDS.some(roleId => memberRoles.includes(roleId));
        if (!isAdmin) {
          return Response.json({
            type: 4,
            data: {
              content: "⛔ You do not have permission to use this command.",
              flags: 64,
            },
          });
        }
        const cmd = body.data.name;
        // FIX: cap the note (Discord allows up to 6000 chars, but a reply is limited to 2000 and an embed description to 4096)
        const note = String(body.data.options?.[0]?.value || "").slice(0, 1000);
        if (["good", "updating", "offline"].includes(cmd)) {
          ctx.waitUntil(
            updatePersonalTrackerStatus(env, cmd, note).catch(err =>
              console.log("updatePersonalTrackerStatus failed:", err?.message || String(err))
            )
          );
          return Response.json({
            type: 4,
            data: {
              content: `✅ Updated **#tracker-status** to **${cmd.toUpperCase()}**${note ? ` — "${note}"` : ""}`,
              flags: 64,
              allowed_mentions: { parse: [] },
            },
          });
        }
        if (cmd === "testalert") {
          ctx.waitUntil(
            runTestAlert(env).catch(err => console.log("runTestAlert failed:", err?.message || String(err)))
          );
          return Response.json({
            type: 4,
            data: {
              content: `🔎 Running health check on all 4 endpoints — the report will be posted to \`#🔧・admin-alerts\` in a few seconds.`,
              flags: 64,
            },
          });
        }
        if (cmd === "visitors") {
          // Deferred: the forced KV read/merge/write can take a moment and Discord only waits 3s
          return deferEphemeral(ctx, env, body, async () => {
            const { count, degraded } = await getGlobalVisitorCount(env);
            const line = `👀 **${count}** active website visitor${count === 1 ? "" : "s"} across all regions (last 3 min).`;
            return degraded
              ? `${line}\n⚠️ Global storage is unreachable right now, so this only counts visitors seen by this server instance.`
              : line;
          });
        }
        if (cmd === "testdrop") {
          // Deferred: 4 upstream fetches (2.5s timeout each) + cold start could exceed Discord's 3s limit
          return deferEphemeral(ctx, env, body, async () => {
            const rows = await Promise.all(
              Object.entries(ENDPOINTS).map(async ([title, ep]) => {
                const r = await mfFetch(env, ep.url, 2500).catch(() => null);
                const data = r?.ok ? await r.json().catch(() => null) : null;
                const tail = newestFive(data?.servers);
                const icons = tail.map(s => (s.occupancy === 2 ? "🔴" : s.occupancy === 1 ? "🟡" : "🟢")).join(" ");
                const likely = tail.length === 5 && tail.every(s => s.occupancy === 2);
                return `**${title}**: ${tail.length ? icons : "No servers"} ${likely ? "— **DROP LIKELY**" : ""}`;
              })
            );
            return `📊 **Live Last-5 Capacity Check:**\n\n${rows.join("\n")}`;
          });
        }
        // FIX: an unknown command name used to fall through to a bare 400 ("application did not respond")
        return Response.json({
          type: 4,
          data: { content: "❓ Unknown command.", flags: 64 },
        });
      }
      return new Response("Unhandled interaction", { status: 400 });
    }
    // CORS preflight for the website
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...CORS_HEADERS, "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400" },
      });
    }
    // 3. Website Live API Route (visitor tracking is internal only; the count is NOT in the response)
    // Only an in-memory Map write happens here; the KV flush (max 1 per 2 min) is scheduled with ctx.waitUntil.
    // Wrapped so a tracking problem can never slow down or break the API response.
    try {
      await trackVisitor(request, env, ctx, url.searchParams.get("ping"));
    } catch (err) {
      console.log("trackVisitor failed:", err?.message || String(err));
    }
    // FIX: a KV error or corrupt JSON here used to return a 500 without CORS headers, which the browser
    // reports as a confusing CORS error instead of a real one.
    try {
      const [statusRaw, manualRaw] = await Promise.all([
        env.STATE_KV.get("status"),
        env.STATE_KV.get("tracker_manual"),
      ]);
      let payload = { error: "Initializing" };
      if (statusRaw) {
        try {
          const parsed = JSON.parse(statusRaw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
        } catch {}
      }
      delete payload.online_visitors;
      if (manualRaw) {
        try { payload.tracker_manual = JSON.parse(manualRaw); } catch {}
      }
      return new Response(JSON.stringify(payload), {
        headers: {
          "Content-Type": "application/json",
          ...CORS_HEADERS,
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      console.log("status route failed:", err?.message || String(err));
      return new Response(JSON.stringify({ error: "Temporarily unavailable" }), {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          ...CORS_HEADERS,
          "Cache-Control": "no-store",
        },
      });
    }
  },
};
