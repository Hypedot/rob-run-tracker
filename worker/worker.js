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
// ntfy topic URLs come from Cloudflare secrets: NTFY_ALL, NTFY_EU, NTFY_EC (full URLs, e.g. https://ntfy.sh/your-topic).
// Any URL that is not set is simply skipped.
function ntfyTargets(env, regionCode) {
  const regional = regionCode === "EU" ? env.NTFY_EU : regionCode === "EC" ? env.NTFY_EC : null;
  return [env.NTFY_ALL, regional].filter(u => typeof u === "string" && u.trim() !== "");
}
const UPDATE_WINDOW_SECONDS = 2 * 3600; // live-edit alerts for 2h (occupancy + FULL marking)
// --- DROP RADAR settings ---
const DROP_MAX_ETA_SECONDS = 4 * 3600; // hard cap: no learned prediction is ever further than 4h out
const DROP_HISTORY_SECONDS = 7 * 86400; // learn from the last 7 days
const DROP_HISTORY_MAX = 800; // per mode, keeps the KV value small
const DROP_BURST_SECONDS = 30; // servers opening within 30s of each other = one "drop"
const DROP_GAP_MAX = DROP_MAX_ETA_SECONDS; // gaps longer than 4h (night / maintenance) are not learned from
const WAVE_WINDOW_SECONDS = 300; // drops within +/-5 min of 17:00 London are the scheduled wave, not organic
const RECENCY_DECAY_SECONDS = 3 * 86400; // newer gaps weigh more: exp(-age / 3 days)
const CAL_HISTORY_MAX = 25; // scored forecasts kept per mode
const SEEN_TTL_SECONDS = 6 * 3600; // how long a server stays "already alerted"
const OCC_MAP = { 0: "🟢 Empty", 1: "🟡 Low / Medium", 2: "🔴 High" };
const OCC_LABEL = { 0: "empty", 1: "low_medium", 2: "high" };
const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" };

// --- CLOUDFLARE FREE-TIER BUDGETS ---
// Cron runs every minute and performs SCANS_PER_INVOCATION scans, SCAN_INTERVAL_MS apart.
const SCANS_PER_INVOCATION = 2;
const SCAN_INTERVAL_MS = 30000;
// The 2nd scan nominally starts at 30s. If the 1st scan was so slow that the 2nd would start after 40s, skip it:
// that leaves >= 20s inside the minute (8s MetaForge timeout + a few alerts) so we never run into the next cron.
const LAST_SCAN_START_MS = 40000;
// Optional (non-critical) outbound calls stop after this point of the invocation, so a pile of slow Discord/ntfy
// calls (5s timeout each) can't push the invocation into the next minute. Skipped work is retried next scan.
const SCAN_DEADLINE_MS = 52000;
// Outbound subrequest limit on the Free plan is 50 per invocation (KV / Cache API calls are internal and do not count).
const SUBREQ_SOFT_CAP = 44; // normal alerts / board / edits never go beyond this
const SUBREQ_HARD_CAP = 48; // only critical calls (maintenance, admin health) may use the last slots
// CHANGED: ONE KV write now holds both the dedup state ("seen") and the website data (seen._meta.status).
// Urgent events write immediately. Everything else (occupancy, counts, players, last_occ, cleanup)
// waits for this interval: at most 144 periodic writes/day. Set to 300 for fresher data (max 288/day).
const STATUS_HEARTBEAT_SECONDS = 600;
const FAIL_STREAK_CAP = 10; // stop incrementing (and writing) fail_streak during a long outage
// Public status route cache
const STATUS_CACHE_URL = "https://hyped-rob-run-tracker.internal/status-v1"; // fixed key, ignores ?ping=
const STATUS_CACHE_TTL_SECONDS = 20;

// Isolate-level memory (survives between scans while the isolate stays warm)
let lastStatusWriteIso = 0; // when this isolate last wrote the status data (seconds)
let lastOnlinePlayers = null; // latest known player count
let isScanning = false; // isolate-level overlap guard: only one runScan at a time per isolate
// CHANGED: occupancy already shown on Discord (message id -> occupancy), kept here between batched writes.
// A cold isolate may repeat one PATCH, which is harmless.
const lastOccMem = new Map();
const LAST_OCC_MAX = 1000;
const recentlyAlerted = new Set(); // `${uKey}:${startSec || 0}` of alerts already sent by this isolate
const RECENTLY_ALERTED_MAX = 500;
function rememberAlerted(key) {
  recentlyAlerted.add(key);
  while (recentlyAlerted.size > RECENTLY_ALERTED_MAX) {
    recentlyAlerted.delete(recentlyAlerted.values().next().value); // Set keeps insertion order -> drops the oldest
  }
}

// =====================================================================
// SUBREQUEST BUDGET (one per cron invocation, shared by all scans in it)
// =====================================================================
// Priority (highest first):
//   1. MetaForge fetches            mandatory, always spent
//   2. critical                     maintenance + admin health alerts (may use the last slots up to the hard cap)
//   3. alert                        new-server alerts, daily wave, "drop incoming" (keeps room for the status board)
//   4. board                        status board edit (first scan of the minute only)
//   5. edit                         live occupancy PATCH edits (newest servers first) - whatever is left
// Anything that does not fit is NOT marked as done, so the next scan retries it.
function createBudget(startMs = Date.now()) {
  return { used: 0, mandatoryReserve: 0, softReserve: 0, boardReserve: 0, deadlineMs: startMs + SCAN_DEADLINE_MS };
}
function spendMandatory(b, n) {
  b.used += n;
}
function takeBudget(b, n, tier = "alert") {
  if (n <= 0) return true;
  if (tier !== "critical" && Date.now() > b.deadlineMs) return false;
  const cap =
    tier === "critical" ? SUBREQ_HARD_CAP - b.mandatoryReserve
    : tier === "alert" ? SUBREQ_SOFT_CAP - b.mandatoryReserve - b.softReserve - b.boardReserve
    : SUBREQ_SOFT_CAP - b.mandatoryReserve - b.softReserve; // "board" and "edit"
  if (b.used + n > cap) return false;
  b.used += n;
  return true;
}
// Number of outbound fetches each helper performs (must match the helpers below)
const alertCost = (env, regionCode) => (env.DISCORD_WEBHOOK ? 1 : 0) + ntfyTargets(env, regionCode).length;
const dailyAlertCost = env => (env.DISCORD_WEBHOOK ? 1 : 0) + (env.NTFY_ALL ? 1 : 0);
const maintAlertCost = env => (env.DISCORD_WEBHOOK ? 1 : 0) + (env.NTFY_ALL ? 1 : 0);
const adminAlertCost = env => (env.ADMIN_WEBHOOK ? 1 : 0);

// =====================================================================
// DROP RADAR: learns from every real server drop and predicts the next one per mode
// =====================================================================
// 17:00 London per UTC day, cached so hundreds of history entries don't each cost an Intl call (Free-tier CPU)
const waveByDay = new Map();
function isNearLondon1700(tsSec) {
  const day = Math.floor(tsSec / 86400);
  let wave = waveByDay.get(day);
  if (wave === undefined) {
    // clock changes happen at 01:00 UTC, so the offset at 16:00 UTC is the one in force at 17:00 London
    wave = day * 86400 + 17 * 3600 - londonOffsetSec(day * 86400 + 16 * 3600);
    if (waveByDay.size > 32) waveByDay.clear();
    waveByDay.set(day, wave);
  }
  return Math.abs(tsSec - wave) <= WAVE_WINDOW_SECONDS;
}
// Score the stored forecast against a new drop, then clear it so computeRadar stores the next one
function scoreForecast(meta, endpointKey, ts, isWave) {
  const cal = meta.radar_cal?.[endpointKey];
  const a = cal?.active;
  if (!a || ts <= a.last_drop + DROP_BURST_SECONDS) return;
  // wave drops and night / maintenance gaps reset the forecast without being scored
  if (!isWave && ts - a.last_drop <= DROP_GAP_MAX) {
    cal.history.push({ hit: ts >= a.lo - 60 && ts <= a.hi + 60, err: Math.abs(ts - a.eta) });
    if (cal.history.length > CAL_HISTORY_MAX) cal.history.splice(0, cal.history.length - CAL_HISTORY_MAX);
  }
  cal.active = null;
}
function recordDrop(meta, endpointKey, ts) {
  const isWave = isNearLondon1700(ts);
  const store = isWave ? (meta.wave_drops || (meta.wave_drops = {})) : (meta.drops || (meta.drops = {}));
  const list = store[endpointKey] || (store[endpointKey] = []);
  if (list.includes(ts) || meta.drops?.[endpointKey]?.includes(ts)) return false;
  list.push(ts);
  list.sort((a, b) => a - b);
  if (list.length > DROP_HISTORY_MAX) list.splice(0, list.length - DROP_HISTORY_MAX);
  if (!meta.drops) meta.drops = {}; // /nextdrop checks for this object
  scoreForecast(meta, endpointKey, ts, isWave);
  return true;
}
function pruneDrops(meta, now) {
  for (const store of [meta.drops, meta.wave_drops]) {
    for (const k of Object.keys(store || {})) {
      store[k] = store[k].filter(t => now - t <= DROP_HISTORY_SECONDS);
    }
  }
}
// Value at quantile q of [{ val, w }, ...]
function weightedQuantile(weightedItems, q) {
  if (!weightedItems.length) return null;
  const sorted = [...weightedItems].sort((a, b) => a.val - b.val);
  const target = q * sorted.reduce((sum, i) => sum + i.w, 0);
  let acc = 0;
  for (const i of sorted) {
    acc += i.w;
    if (acc >= target) return i.val;
  }
  return sorted[sorted.length - 1].val;
}
// Clamp a forecast so that eta and hi never go further than anchorSec + 4h (keeps lo <= eta <= hi).
function capForecast(etaSec, loSec, hiSec, anchorSec) {
  const ceiling = anchorSec + DROP_MAX_ETA_SECONDS;
  const eta = Math.min(etaSec, ceiling);
  const lo = Math.min(loSec ?? eta, eta);
  const hi = Math.max(Math.min(hiSec ?? etaSec, ceiling), eta);
  return { eta, lo, hi };
}
// =====================================================================
// DAILY SCHEDULED WAVE: 17:00 Europe/London (GMT/BST handled by Intl, no hardcoded offsets)
// =====================================================================
const LONDON_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/London",
  hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});
function londonParts(tsSec) {
  const o = {};
  for (const p of LONDON_FMT.formatToParts(new Date(Math.floor(tsSec) * 1000))) {
    if (p.type !== "literal") o[p.type] = Number(p.value);
  }
  o.hour = o.hour % 24;
  return o;
}
// Seconds that London wall-clock time is ahead of the Unix timestamp at that moment (0 in winter, 3600 in summer)
function londonOffsetSec(tsSec) {
  const t = Math.floor(tsSec);
  const p = londonParts(t);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - t;
}
function londonDateStr(tsSec) {
  const p = londonParts(tsSec);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
// Unix timestamp (seconds) of the next upcoming 17:00:00 in Europe/London.
// If it is already 17:00:00 or later in London, returns tomorrow's 17:00:00.
function getNextLondon1700(nowSec) {
  const wallToTs = (y, m, d) => {
    const wall = Date.UTC(y, m - 1, d, 17, 0, 0) / 1000;
    let ts = wall - londonOffsetSec(nowSec);
    ts = wall - londonOffsetSec(ts); // re-check the offset at the target moment (clock-change days)
    ts = wall - londonOffsetSec(ts);
    return ts;
  };
  const p = londonParts(nowSec);
  let ts = wallToTs(p.year, p.month, p.day);
  if (nowSec >= ts) {
    const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
    ts = wallToTs(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
  }
  return ts;
}
// merge bursts: several servers opening together count as one drop
function mergeBursts(list) {
  const out = [];
  for (const t of list) {
    if (!out.length || t - out[out.length - 1] > DROP_BURST_SECONDS) out.push(t);
  }
  return out;
}
function computeRadar(meta, now, hotLabels = [], endpoints = null) {
  const out = {};
  const dailyTs = getNextLondon1700(now);
  const nowHour = Math.floor(now / 3600) % 24;
  if (!meta.radar_cal) meta.radar_cal = {};
  for (const [label, info] of Object.entries(ENDPOINTS)) {
    const recentOnly = list => (list || []).filter(t => now - t <= DROP_HISTORY_SECONDS);
    const stored = recentOnly(meta.drops?.[info.key]);
    // history saved before this version may still contain wave drops, so filter here too
    const organic = mergeBursts(stored.filter(t => !isNearLondon1700(t)));
    const drops = mergeBursts([...stored, ...recentOnly(meta.wave_drops?.[info.key])].sort((a, b) => a - b));
    const last = drops.length ? drops[drops.length - 1] : null;

    const gaps = [];
    let nearby = 0; // gaps from a similar time of day, used for confidence
    for (let i = 1; i < organic.length; i++) {
      const t = organic[i], val = t - organic[i - 1];
      if (val > DROP_GAP_MAX) continue;
      const d = Math.abs((Math.floor(t / 3600) % 24) - nowHour);
      const dh = Math.min(d, 24 - d);
      if (dh <= 2) nearby++;
      gaps.push({ val, w: (dh <= 2 ? 3 : dh <= 4 ? 1.5 : 0.5) * Math.exp(-(now - t) / RECENCY_DECAY_SECONDS) });
    }
    const enough = gaps.length >= 2 && last !== null;
    gaps.sort((a, b) => a.val - b.val); // sort once: the three quantile calls then re-sort in linear time
    let q25 = enough ? weightedQuantile(gaps, 0.25) : null;
    let gap = enough ? weightedQuantile(gaps, 0.5) : null;
    let q75 = enough ? weightedQuantile(gaps, 0.75) : null;

    // live occupancy pressure from the 5 newest servers
    const five = newestFive(endpoints?.[info.key]?.servers);
    if (enough && five.length) {
      const empty = five.filter(s => s.occupancy === 0).length;
      const high = five.filter(s => s.occupancy === 2).length;
      const factor = empty >= 2 ? 1.25 : empty === 0 && high === 4 ? 0.8 : 1;
      q25 *= factor; gap *= factor; q75 *= factor;
    }

    let eta = null, lo = null, hi = null;
    const cal = meta.radar_cal[info.key] || (meta.radar_cal[info.key] = { active: null, history: [] });
    if (enough) {
      ({ eta, lo, hi } = capForecast(Math.round(last + gap), Math.round(last + q25), Math.round(last + q75), now));
      // freeze the first forecast after each drop; the next organic drop scores it
      if (!cal.active || last > cal.active.last_drop + DROP_BURST_SECONDS) cal.active = { eta, lo, hi, last_drop: last };
    }

    let status;
    if (hotLabels.includes(label)) {
      status = "imminent";
      eta = Math.max(now, Math.min(eta || now + 300, now + 420));
      lo = now;
      hi = now + 600;
    } else if (!enough) status = "learning";
    else if (now <= hi) status = "on_track";
    else if (now - hi <= Math.max(gap, 900)) status = "overdue"; // same grace as the website
    else status = "quiet";

    // DAILY WAVE: wins when there is no organic forecast, or the forecast would land after it
    const isScheduled = eta === null || eta > dailyTs;
    if (isScheduled) {
      eta = dailyTs;
      lo = dailyTs - WAVE_WINDOW_SECONDS;
      hi = dailyTs + WAVE_WINDOW_SECONDS;
      if (status !== "imminent") status = "scheduled";
    }

    // 24 buckets (UTC hour) of drops over the history -> "busiest hours" chart
    const hourly = new Array(24).fill(0);
    for (const t of drops) hourly[Math.floor(t / 3600) % 24]++;
    const days = drops.length ? Math.max(1, (now - drops[0]) / 86400) : 1;
    const n = cal.history.length;

    out[info.key] = {
      label,
      status,
      source: isScheduled ? "wave" : "stat",
      is_scheduled_drop: isScheduled,
      confidence: nearby >= 10 ? "high" : nearby >= 5 ? "medium" : "low",
      samples: gaps.length,
      last_drop: last,
      typical_gap: gap === null ? null : Math.round(gap),
      next_eta: eta,
      raw_eta: eta,
      raw_lo: lo,
      raw_hi: hi,
      wave_eta: dailyTs,
      drops_1h: drops.filter(t => now - t <= 3600).length,
      drops_24h: drops.filter(t => now - t <= 86400).length,
      hourly_avg: hourly.map(c => Math.round((c / days) * 10) / 10), // avg drops per UTC hour per day
      calibration: {
        n,
        hits: cal.history.filter(h => h.hit).length,
        mae: n ? Math.round(cal.history.reduce((sum, h) => sum + h.err, 0) / n) : null,
      },
    };
  }
  return out;
}
function fmtGap(sec) {
  if (!sec) return "?";
  return sec < 3600 ? `${Math.round(sec / 60)}m` : `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
}
function radarStatusText(r) {
  const conf = { high: "🟢", medium: "🟡", low: "🟠" }[r.confidence] || "";
  if (r.status === "scheduled" || (r.is_scheduled_drop === true && r.status !== "imminent")) {
    return `📅 **Scheduled Wave** — **<t:${r.next_eta}:R>** (<t:${r.next_eta}:t> · 17:00 London)`;
  }
  switch (r.status) {
    case "learning": return `📚 Learning… (${r.samples}/2 gaps logged)`;
    case "imminent": return `🔥 **Imminent** — capacity maxed, ${r.next_eta > Math.floor(Date.now() / 1000) ? `due <t:${r.next_eta}:R>` : "any moment"} ${conf}`;
    case "on_track": return `⏱ Next **<t:${r.next_eta}:R>** · every ~${fmtGap(r.typical_gap)} ${conf}`;
    case "overdue": return `⚠️ **Overdue** (due <t:${r.next_eta}:R>) — any moment ${conf}`;
    default: return `💤 Quiet — last drop <t:${r.last_drop}:R>`;
  }
}
function radarLine(r) {
  if (!r) return "—";
  const extra = [];
  if (r.source === "stat" && (r.status === "on_track" || r.status === "imminent") && r.raw_lo && r.raw_hi) {
    extra.push(`🪟 <t:${r.raw_lo}:t>–<t:${r.raw_hi}:t>`);
  }
  const c = r.calibration;
  if (c && c.n >= 5) extra.push(`🎯 ${c.hits}/${c.n} hits · ±${Math.round(c.mae / 60)}m`);
  return radarStatusText(r) + (extra.length ? `\n${extra.join(" · ")}` : "");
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
  const fields = Object.values(ENDPOINTS).map(info => {
    const r = radar?.[info.key];
    const extra = r && r.last_drop && r.status !== "learning"
      ? `\nLast drop <t:${r.last_drop}:R> · ${r.drops_1h} in last hour · ${r.drops_24h} in 24h` +
        (busiestHoursText(r) ? `\nBusiest: ${busiestHoursText(r)}` : "")
      : "";
    return { name: r?.label || info.key, value: radarLine(r) + extra, inline: false };
  });
  return {
    title: "🎯 Drop Radar — Next Server Predictions",
    description: "Learned from every real server drop over the last 7 days.\n🟢 high · 🟡 medium · 🟠 low confidence",
    color: 10181046,
    fields,
    footer: { text: "Hyped ROB RUN Tracker • Drop Radar" },
    ...(updatedAt ? { timestamp: new Date(updatedAt * 1000).toISOString() } : {}),
  };
}
// =====================================================================
// VISITOR TRACKING (CHANGED: isolate memory only, 0 KV reads / 0 KV writes)
// =====================================================================
// This is a LOCAL count: each Worker isolate only knows the visitors it served itself, so
// /visitors can show fewer than the real number (even 0). The old "active_visitors_v1" key is unused.
const VISITOR_WINDOW_MS = 180000; // active for 3 min after the last ping
const VISITOR_MAX_ENTRIES = 5000;
const visitorBuffer = new Map(); // hash -> last seen (ms)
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
async function trackVisitor(request, env, pingId) {
  if (!pingId || !/^[a-zA-Z0-9_-]{6,40}$/.test(pingId)) return;
  const nowMs = Date.now();
  const hash = await hashVisitor(request, env);
  if (!visitorBuffer.has(hash) && visitorBuffer.size >= VISITOR_MAX_ENTRIES) {
    pruneVisitorBuffer(nowMs);
    if (visitorBuffer.size >= VISITOR_MAX_ENTRIES) return;
  }
  visitorBuffer.set(hash, nowMs);
}
function getLocalVisitorCount() {
  pruneVisitorBuffer(Date.now());
  return visitorBuffer.size;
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
async function sendDropLikelyAlert(env, label, regionCode, color, radarEntry = null) {
  let msg = `Newest 5 **${label}** servers are at **High Capacity** — **LIKELY to drop a new server in the next 10 min!**`;
  if (radarEntry && radarEntry.status !== "learning") {
    msg += `\n\n🎯 **Drop Radar:** ${radarLine(radarEntry)}`;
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
  for (const url of ntfyTargets(env, regionCode)) {
    await notify(url, {
      method: "POST",
      body: `[${label}] Last 5 servers High Capacity - LIKELY to drop a new server in the next 10 min!`,
      headers: { Title: `${label} Drop Likely (under 10m)`, Priority: "high" }, // no emoji in HTTP headers
    }).catch(() => {});
  }
}
async function sendDailyLondonAlert(env, dailyTs) {
  if (env.DISCORD_WEBHOOK) {
    await notify(env.DISCORD_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `📅 Daily Scheduled Server Drop in 10 minutes (17:00 London / <t:${dailyTs}:t>) across all EU & EC/NA modes!`,
      }),
    }).catch(() => {});
  }
  if (env.NTFY_ALL) {
    await notify(env.NTFY_ALL, {
      method: "POST",
      body: "📅 Daily Scheduled Server Drop in 10 minutes (17:00 London) across all EU & EC/NA modes!",
      headers: { Title: "Daily Scheduled Server Drop (17:00 London)", Priority: "high" }, // no emoji in HTTP headers
    }).catch(() => {});
  }
}
async function sendAdminDiscordAlert(env, { isDown, strikes = 0, failedEndpoints = [] }) {
  if (!env.ADMIN_WEBHOOK) return;
  const payload = isDown
    ? {
        content: `<@1550848225970487339> 🚨 **Tracker Data Fetch Failed!**`,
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
  for (const url of ntfyTargets(env, regionCode)) {
    await notify(url, {
      method: "POST",
      body: pushText,
      headers: { Title: `New ${regionCode} Server Open!`, Priority: "high" }, // no emoji in HTTP headers
    }).catch(() => {});
  }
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
  if (env.NTFY_ALL) {
    await notify(env.NTFY_ALL, {
      method: "POST",
      body: isActive ? `Maintenance is active! ${desc}` : "Maintenance is over! Servers are back online.",
      headers: { Title: isActive ? "ROB RUN Maintenance Started" : "ROB RUN Servers Back Online!", Priority: "high" },
    }).catch(() => {});
  }
}
// Status board: called once per minute (first scan only). Costs 1 subrequest, or 2 if the old message must be re-posted.
async function updateStatusBoard(env, meta, okCount, maintInfo, counts, nowTs, radar = null, players = null, budget = null) {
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
      ...(typeof players === "number"
        ? [{ name: "Players In-Game", value: `🎮 **${players.toLocaleString()}**`, inline: true }]
        : []),
      { name: "Last Checked", value: `<t:${nowTs}:R>`, inline: true },
      { name: "EU Open Servers", value: `First-Timers: **${counts.eu_first_timers}**\nVeterans: **${counts.eu_veterans}**`, inline: true },
      { name: "EC/NA Open Servers", value: `First-Timers: **${counts.ec_first_timers}**\nVeterans: **${counts.ec_veterans}**`, inline: true },
      ...(radar
        ? [{
            name: "🎯 Drop Radar",
            value: Object.values(ENDPOINTS).map(i => `**${radar[i.key]?.label}:** ${radarLine(radar[i.key])}`).join("\n").slice(0, 1024),
            inline: false,
          }]
        : []),
    ],
    footer: { text: "Auto-updates every 60 seconds • Hyped ROB RUN Tracker" },
  };
  if (meta.status_message_id) {
    if (budget && !takeBudget(budget, 1, "board")) return; // out of budget: try again next minute
    const resp = await notify(`${env.STATUS_WEBHOOK}/messages/${meta.status_message_id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    }).catch(() => null);
    if (resp && resp.ok) return;
  }
  if (budget && !takeBudget(budget, 1, "board")) return;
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
  const age = s => s.startTs || s.wipe_ts || 0; // raw API has startTs; the stored payload has wipe_ts
  return [...(servers || [])].sort((a, b) => age(b) - age(a)).slice(0, 5);
}
// Cache-busted MetaForge fetch: unique ?t= on every call + no-cache headers + no-store,
// so no edge cache can serve a stale list during the polling loop.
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
async function runScan(env, budget, scanIdx) {
  if (isScanning) {
    console.log("runScan skipped: previous scan still running in this isolate");
    return;
  }
  isScanning = true;
  try {
    await runScanInner(env, budget, scanIdx);
  } finally {
    isScanning = false;
  }
}
async function runScanInner(env, budget, scanIdx) {
  const isFirstScan = scanIdx === 0; // players fetch + status board happen once per minute, on the first scan
  const scansLeft = SCANS_PER_INVOCATION - 1 - scanIdx;
  const endpointCount = Object.keys(ENDPOINTS).length;
  // Reserve room for the scans that still have to run in this invocation
  budget.mandatoryReserve = scansLeft * endpointCount; // their MetaForge fetches
  budget.softReserve = scansLeft > 0 ? 4 : 0; // a little room for their alerts
  budget.boardReserve = isFirstScan ? 2 : 0; // keeps room for the status board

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
  // CHANGED: "urgent" = must be written now. Anything else is saved by the next periodic write.
  let urgent = false;
  if (meta.key_version !== 2) { meta.key_version = 2; urgent = true; }
  if (lastOnlinePlayers === null) lastOnlinePlayers = meta.status?.online_players ?? meta.online_players ?? null;
  // Fields from older versions, removed by the next write
  delete meta.online_players;
  delete meta.status_sig;
  delete meta.status_players;
  // Re-apply occupancy edits that are not in KV yet
  for (const [k, e] of Object.entries(seen)) {
    if (k !== "_meta" && e?.message_id && lastOccMem.has(e.message_id)) e.last_occ = lastOccMem.get(e.message_id);
  }

  const now = Math.floor(Date.now() / 1000);
  // meta.last_status_write is saved in the same write as the data, so cold isolates read a correct value
  const lastStatusWriteTs = Math.max(lastStatusWriteIso, meta.last_status_write || 0);
  let okCount = 0;
  const failedEndpoints = [];
  let maintInfo = null;
  const counts = { eu_first_timers: 0, eu_veterans: 0, ec_first_timers: 0, ec_veterans: 0 };
  const endpointsOut = {};
  const dropWatchActive = [];
  const pendingDropAlerts = [];
  const pendingEdits = []; // live occupancy PATCH edits, executed last with whatever budget is left
  if (!meta.drop_cooldowns) meta.drop_cooldowns = {};
  // Phase 1: fetch all 4 endpoints concurrently (network only, no shared state touched).
  // Each fetch catches its own error so Promise.all never rejects.
  spendMandatory(budget, endpointCount);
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
  if (isFirstScan) {
    spendMandatory(budget, 1);
    const pResp = await mfFetch(env, PLAYERS_URL, 5000).catch(() => null);
    const pData = pResp?.ok ? await pResp.json().catch(() => null) : null;
    const rawTotal = pData?.players ?? pData?.count ?? pData?.total ?? pData?.current ?? pData?.online ?? pData?.playerCount ?? (typeof pData === "number" ? pData : null);
    const totalPlayers = rawTotal !== null && rawTotal !== "" ? Number(rawTotal) : NaN;
    if (Number.isFinite(totalPlayers) && totalPlayers > 0) lastOnlinePlayers = totalPlayers;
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
          // The cooldown is only CLAIMED when the alert is actually sent (below), so a budget-deferred alert retries
          if (now - lastAlert >= 900) pendingDropAlerts.push({ label, info }); // 15-minute cooldown
        }
      }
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
          // DROP RADAR: log new servers (also on silent runs, so learning starts at once).
          // Only with a REAL start time: a missing startTs must never be replaced by "now" (it would poison the history).
          if (startSec && (isTrulyNew || isSeedable)) recordDrop(meta, info.key, startSec);
          let msgId = null;
          if (!firstRun && isTrulyNew) {
            // DUPLICATE GUARD: if the "seen" KV write failed on an earlier scan, this server would look new again.
            // The isolate remembers what it already alerted, so a failed write can never repeat the ping.
            const alertKey = `${uKey}:${startSec || 0}`;
            if (!recentlyAlerted.has(alertKey)) {
              // BURST CAP: no budget left -> do NOT create the "seen" entry, so this server is alerted on the next scan
              // (alerts are allowed for 30 min after a server opens).
              if (!takeBudget(budget, alertCost(env, info.region), "alert")) {
                urgent = true;
                continue;
              }
              msgId = await sendAlerts(env, label, info.region, info.color, srv);
              rememberAlerted(alertKey); // right after sendAlerts returned (it swallows its own network errors)
            }
          }
          seen[uKey] = { first_seen: now, start: startSec, message_id: msgId, last_occ: srv.occupancy };
          // CHANGED: old servers sliding into the 25-server window are not urgent
          if (isTrulyNew) urgent = true;
        } else {
          const entry = seen[uKey];
          if (entry.message_id && (now - entry.first_seen) <= UPDATE_WINDOW_SECONDS && srv.occupancy !== entry.last_occ) {
            // Not sent here: occupancy edits have the LOWEST priority and run after all alerts (see below)
            pendingEdits.push({ entry, srv, label, info });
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
  // DROP RADAR: prune old history, compute predictions
  pruneDrops(meta, now);
  const radar = computeRadar(meta, now, dropWatchActive, endpointsOut);
  // DAILY WAVE ALERT: one heads-up per London day, sent between 16:50:00 and 16:54:59 London time.
  // Without budget the day is NOT claimed, so the next scan inside the window retries.
  {
    const lp = londonParts(now);
    const todayLondonDateStr = londonDateStr(now);
    if (lp.hour === 16 && lp.minute >= 50 && lp.minute < 55 && meta.last_daily_london_ping !== todayLondonDateStr) {
      if (takeBudget(budget, dailyAlertCost(env), "alert")) {
        meta.last_daily_london_ping = todayLondonDateStr; // claim first, so overlapping scans can't double-send
        urgent = true;
        await sendDailyLondonAlert(env, getNextLondon1700(now));
      }
    }
  }
  // "Drop incoming" alerts (with the radar ETA)
  for (const { label, info } of pendingDropAlerts) {
    if (!takeBudget(budget, alertCost(env, info.region), "alert")) continue; // cooldown not claimed -> retried next scan
    meta.drop_cooldowns[info.key] = now;
    urgent = true;
    await sendDropLikelyAlert(env, label, info.region, info.color, radar[info.key]);
  }
  // Maintenance start/end check: only when ALL endpoints responded.
  // ANTI-FLICKER: a change must be seen on 2 consecutive scans (meta.maint_pending / meta.maint_streak)
  // before the state toggles and an alert is sent.
  if (okCount === endpointCount) {
    const isMaint = Boolean(maintInfo?.active);
    const wasMaint = Boolean(meta.maintenance_active);
    if (isMaint === wasMaint) {
      // state agrees with the stored one -> any half-confirmed change was a flicker, reset it
      if (meta.maint_pending !== undefined || meta.maint_streak) {
        delete meta.maint_pending;
        delete meta.maint_streak;
        urgent = true;
      }
    } else {
      if (meta.maint_pending === isMaint) meta.maint_streak = (meta.maint_streak || 0) + 1;
      else { meta.maint_pending = isMaint; meta.maint_streak = 1; }
      urgent = true;
      // Critical tier: may use the last subrequest slots. If it still does not fit, the streak is kept and retried.
      if (meta.maint_streak >= 2 && takeBudget(budget, maintAlertCost(env), "critical")) {
        if (isMaint) await sendMaintenanceAlert(env, true, maintInfo?.notice);
        else await sendMaintenanceAlert(env, false);
        meta.maintenance_active = isMaint;
        delete meta.maint_pending;
        delete meta.maint_streak;
      }
    }
  }
  if (okCount < endpointCount) {
    // Capped so a long MetaForge outage doesn't write "seen" on every scan
    if ((meta.fail_streak || 0) < FAIL_STREAK_CAP) {
      meta.fail_streak = (meta.fail_streak || 0) + 1;
      urgent = true;
    }
    if (meta.fail_streak >= 3 && !meta.alerted && takeBudget(budget, adminAlertCost(env), "critical")) {
      await sendAdminDiscordAlert(env, {
        isDown: true,
        strikes: meta.fail_streak,
        failedEndpoints,
      });
      meta.alerted = true;
      urgent = true;
    }
  } else {
    let canReset = true;
    if (meta.alerted) {
      if (takeBudget(budget, adminAlertCost(env), "critical")) await sendAdminDiscordAlert(env, { isDown: false });
      else canReset = false; // recovery notice not sent yet -> keep "alerted" and retry next scan
    }
    if (canReset && (meta.fail_streak !== 0 || meta.alerted)) {
      meta.fail_streak = 0;
      meta.alerted = false;
      urgent = true;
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
    if (oldFormat || expired) delete seen[k];
  }
  // Status board: once per minute only (first scan), matching its "every 60 seconds" footer
  if (isFirstScan) {
    const prevBoardId = meta.status_message_id;
    await updateStatusBoard(env, meta, okCount, maintInfo, counts, now, radar, lastOnlinePlayers, budget);
    if (meta.status_message_id !== prevBoardId) urgent = true;
  }
  budget.boardReserve = 0; // the board is done: its spare slots are free for edits
  // LOWEST PRIORITY: live occupancy edits (newest servers first). Whatever does not fit keeps its old last_occ,
  // so the next scan sees the difference again and retries.
  pendingEdits.sort((a, b) => (b.srv.startTs || 0) - (a.srv.startTs || 0));
  for (const { entry, srv, label, info } of pendingEdits) {
    if (!takeBudget(budget, 1, "edit")) continue;
    await updateDiscordAlert(env, entry.message_id, label, info.region, info.color, srv);
    entry.last_occ = srv.occupancy;
    lastOccMem.delete(entry.message_id); // re-insert so the oldest entry is evicted first
    lastOccMem.set(entry.message_id, srv.occupancy);
    if (lastOccMem.size > LAST_OCC_MAX) lastOccMem.delete(lastOccMem.keys().next().value);
  }
  // CHANGED: ONE KV write for state + website data
  const due = okCount > 0 && (!meta.status || now - lastStatusWriteTs >= STATUS_HEARTBEAT_SECONDS);
  if (urgent || due || !rawSeen) {
    if (okCount > 0) {
      meta.status = {
        schema_version: 1,
        updated_at: now,
        maintenance: { active: Boolean(maintInfo?.active), notice: maintInfo?.notice || null },
        counts,
        drop_watch: dropWatchActive,
        drop_radar: radar,
        online_players: lastOnlinePlayers ?? null,
        endpoints: endpointsOut,
      };
      meta.last_status_write = now;
    }
    const payload = JSON.stringify(seen);
    try {
      await env.STATE_KV.put("seen", payload);
    } catch (err) {
      // one retry: losing this write means duplicate alerts on the next scan
      console.log("seen KV write failed, retrying once:", err?.message || String(err));
      await new Promise(r => setTimeout(r, 1100)); // KV allows 1 write/sec per key
      await env.STATE_KV.put("seen", payload);
    }
    if (okCount > 0) lastStatusWriteIso = now;
    console.log(`KV write (${urgent ? "urgent" : "periodic"})`);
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
        content: allOk ? "" : `<@1550848225970487339> 🚨 **Manual Health Check: FAILED!**`,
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
// =====================================================================
// PUBLIC STATUS ROUTE: 2 layers of cache in front of KV
//   L1 = isolate memory, L2 = caches.default (fixed key, ?ping= ignored), TTL 20s, then KV (seen + tracker_manual).
//   NOTE: the Cache API does nothing on *.workers.dev hostnames (custom domains only), L1 still works there.
// =====================================================================
let statusMem = null; // { body, exp }
let statusInflight = null; // single-flight: concurrent requests in one isolate share one KV read
function getStatusCache() {
  try { return typeof caches !== "undefined" ? caches.default : null; } catch { return null; }
}
async function invalidateStatusCache() {
  statusMem = null;
  try { await getStatusCache()?.delete(new Request(STATUS_CACHE_URL)); } catch {}
}
function parseObject(raw) {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
async function loadStatusBody(env, ctx) {
  const ttlMs = STATUS_CACHE_TTL_SECONDS * 1000;
  if (statusMem && statusMem.exp > Date.now()) return statusMem.body;
  if (statusInflight) return statusInflight;
  statusInflight = (async () => {
    const cache = getStatusCache();
    const cacheKey = new Request(STATUS_CACHE_URL);
    if (cache) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const at = Number(hit.headers.get("X-Cached-At")) || 0;
          if (at && Date.now() - at < ttlMs) {
            const cachedBody = await hit.text();
            statusMem = { body: cachedBody, exp: at + ttlMs };
            return cachedBody;
          }
        }
      } catch {}
    }
    try {
      const [seenRaw, manualRaw] = await Promise.all([
        env.STATE_KV.get("seen"),
        env.STATE_KV.get("tracker_manual"),
      ]);
      // CHANGED: status lives in seen._meta.status; the old "status" key is only a fallback right after deploy
      let status = parseObject(seenRaw)?._meta?.status;
      if (!status) status = parseObject(await env.STATE_KV.get("status"));
      const cacheable = Boolean(status);
      const payload = status || { error: "Initializing" };
      delete payload.online_visitors;
      if (manualRaw) {
        try { payload.tracker_manual = JSON.parse(manualRaw); } catch {}
      }
      const body = JSON.stringify(payload);
      if (cacheable) {
        const at = Date.now();
        statusMem = { body, exp: at + ttlMs };
        if (cache) {
          ctx.waitUntil(
            cache.put(cacheKey, new Response(body, {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": `public, max-age=${STATUS_CACHE_TTL_SECONDS}`,
                "X-Cached-At": String(at),
              },
            })).catch(() => {})
          );
        }
      }
      return body;
    } catch (err) {
      if (statusMem) return statusMem.body; // KV failed (e.g. daily limit): serve the last known data instead of an error
      throw err;
    }
  })();
  try {
    return await statusInflight;
  } finally {
    statusInflight = null;
  }
}
// =====================================================================
// COLLECTION TABLE: static game data (0 KV reads, 0 subrequests)
// Source: https://robrun.info/en/guides/collections/ (copied 2026-12-26). Edit here when the game changes.
// =====================================================================
const ROBRUN_INFO = "https://robrun.info";
const TRACKER_URL = "https://hyped-rob-run-tracker.pages.dev/";
const itemIcon = id => `${ROBRUN_INFO}/shared/items/${id}.webp`;
const crateIcon = n => `${ROBRUN_INFO}/assets/cargo/collection_reward_cargo_${n}.webp`;
const PAYOUT_LEVELS = [
  { level: 1, bonus_pct: 0 },
  { level: 2, bonus_pct: 5 },
  { level: 3, bonus_pct: 10 },
  { level: 4, bonus_pct: 15 },
  { level: 5, bonus_pct: 25 },
];
const COLLECTION_UPGRADES = [
  { key: "collection_table", id: "collection_table", name: "Collection Table", sets: 7, research: 5000, price: 15000, tier: "I" },
  { key: "additional", id: "collection_upgrade_1", name: "Additional Collection", sets: 7, research: 25000, price: 34000, tier: "I" },
  { key: "special", id: "collection_upgrade_2", name: "Special Collection", sets: 10, research: 50000, price: 100000, tier: "II" },
  { key: "unique", id: "collection_upgrade_3", name: "Unique Collection", sets: 10, research: 100000, price: 250000, tier: "III" },
];
// Item rows: [itemId, name, quantity, source] - source is a shop id, "map", or null (none listed in the guide)
const COLLECTION_TIERS_RAW = [
  { key: "basic", name: "Basic", crate: "Collection Crate", crateId: 0, base: 50000, unlockedBy: "collection_table", sets: [
    [
      ["alcohol_1", "Black Pirate Bottle", 1, "minimarket_01"],
      ["alcohol_8", "Severka Bottle", 1, "minimarket_01"],
      ["alcohol_4", "Happy Forester Bottle", 1, null],
      ["alcohol_box_1", "Alcohol", 10, "map"],
    ],
    [
      ["car_parts_6", "Spark Plugs", 1, null],
      ["car_parts_2", "Car Headlight", 1, "gasstation"],
      ["car_parts_4", "DW-04", 1, "gasstation"],
      ["car_spare_parts_1", "Car Parts", 10, "map"],
    ],
    [
      ["equipment_4", "Field Ration", 1, "equipshop_01"],
      ["equipment_1", "Laser Rangefinder", 1, "equipshop_01"],
      ["equipment_2", "Binoculars", 1, "equipshop_01"],
      ["equip_carbine_1", "Carabiner Set", 10, "map"],
    ],
    [
      ["weapon_cleaning_1", "Gun Cleaning Kit", 1, "weaponshop_01"],
      ["gun_grease_1", "Gun Grease", 1, "weaponshop_01"],
      ["gunpowder_1", "Basic Gunpowder Kit", 1, "weaponshop_01"],
      ["weaponparts_box_1", "Weapon Parts", 10, "map"],
    ],
    [
      ["earrings_3", "SUGI Earrings", 1, "jewelry_02"],
      ["watch_1", "PEGIUET Watch", 1, "jewelry_02"],
      ["necklace_5", "CHIPARDI Necklace", 1, "jewelry_02"],
      ["jewelry_pouch_1", "Costume Jewelry", 10, "map"],
    ],
    [
      ["vial_1", "Vial With Supplements", 1, "pharmacy_01"],
      ["vial_3", "Vial With Vaccine", 1, "pharmacy_01"],
      ["pharma_tools_6", "Ophthalmoscope", 1, null],
      ["pharma_pack_1", "Medications", 10, "map"],
    ],
    [
      ["electronics_box_1", "Electronics", 10, "map"],
      ["laptop_1", "AIR-P Laptop", 1, "electronicsstore"],
      ["phone_1", "G-FLOW Smartphone", 1, "electronicsstore"],
      ["headphones_1", "AIRHEADS Headphones", 1, "electronicsstore"],
    ],
  ] },
  { key: "additional", name: "Additional", crate: "Collection Crate", crateId: 10, base: 50000, unlockedBy: "additional", sets: [
    [
      ["alcohol_7", "Fine Wine Bottle", 1, "minimarket_01"],
      ["alcohol_3", "Diamond Breeze Bottle", 1, null],
      ["alcohol_9", "Omega Bottle", 1, "minimarket_01"],
      ["alcohol_box_1", "Alcohol", 10, "map"],
    ],
    [
      ["car_device_2", "Cheap Car Stereo", 1, null],
      ["car_device_1", "Affordable Dashcam", 1, null],
      ["car_trinket_1", "Hanging Dice", 1, null],
      ["car_spare_parts_1", "Car Parts", 10, "map"],
    ],
    [
      ["equip_carbine_1", "Carabiner Set", 10, "map"],
      ["burner_1", "Camping Stove", 1, "equipshop_01"],
      ["lighter_1", "Snap-Snap Lighter", 1, "equipshop_01"],
      ["equip_carbine_2", "Steel Carabiner", 1, "equipshop_01"],
    ],
    [
      ["weapon_trinket_1", "Gyroscope", 1, null],
      ["weapon_trinket_4", "Modern Compass", 1, null],
      ["blade_1", "Imperial Collectible Knife", 1, "weaponshop_01"],
      ["weaponparts_box_1", "Weapon Parts", 10, "map"],
    ],
    [
      ["earrings_4", "MAFFI Earrings", 1, "jewelry_02"],
      ["ring_1", "ALON GIA Ring", 1, "jewelry_02"],
      ["necklace_1", "ALON GIA Necklace", 1, "jewelry_02"],
      ["jewelry_pouch_1", "Costume Jewelry", 10, "map"],
    ],
    [
      ["pharma_tools_1", "Thermometer", 1, "pharmacy_01"],
      ["vial_7", "Vial With Illegal Drug", 1, null],
      ["condoms_1", "Burex Condoms", 1, "pharmacy_01"],
      ["pharma_pack_1", "Medications", 10, "map"],
    ],
    [
      ["electronics_box_1", "Electronics", 10, "map"],
      ["console_1", "Key-Ten-Do Console", 1, "electronicsstore"],
      ["headphones_2", "MS MIC Headphones", 1, "electronicsstore"],
      ["phone_2", "D-MAX Smartphone", 1, "electronicsstore"],
    ],
  ] },
  { key: "special", name: "Special", crate: "Rare Collection Crate", crateId: 14, base: 150000, unlockedBy: "special", sets: [
    [
      ["toy_3", "CollectiToy #3 Figure", 1, null],
      ["cigar_2", "Old Huba Cigars", 1, null],
      ["poker_cards_2", "Mystic Card Chronicles Deck", 1, null],
    ],
    [
      ["alcohol_6", "Eclipse Bottle", 1, null],
      ["watch_6", "PENARAI Watch", 1, null],
      ["necklace_4", "REFIER Necklace", 1, null],
    ],
    [
      ["blade_4", "Cyber Collectible Knife", 1, null],
      ["gunpowder_2", "Standard Gunpowder Kit", 1, null],
      ["equip_carbine_3", "Reinforced Carabiner", 1, null],
    ],
    [
      ["car_parts_5", "Steering Wheel", 1, null],
      ["car_device_3", "Dashcam", 1, null],
      ["laptop_3", "HUBRID Laptop", 1, "electronicsstore"],
    ],
    [
      ["antique_1", "Deity Statue", 1, null],
      ["vial_2", "Vial With Liquid", 1, null],
      ["pharma_tools_3", "Glucometer", 1, null],
    ],
    [
      ["console_3", "ZTX Console", 1, null],
      ["headphones_3", "DS MAX Headphones", 1, null],
      ["ring_5", "MAFFI Ring", 1, null],
    ],
    [
      ["comics_3", "DIGITAL SOUL Comic Book", 1, null],
      ["perfume_4", "LACROCAS Perfume", 1, null],
      ["condoms_3", "Zipit Condoms", 1, null],
    ],
    [
      ["antique_1", "Deity Statue", 1, null],
      ["car_trinket_3", "Car Perfume", 1, null],
      ["car_trinket_4", "Racer Keychain", 1, null],
    ],
    [
      ["alcohol_10", "Old Pocket Bottle", 4, null],
      ["equipment_10", "Premium Multitool", 1, null],
      ["lighter_3", "RedOlive Lighter", 2, null],
    ],
    [
      ["weapon_cleaning_2", "Professional Gun Cleaning Kit", 1, null],
      ["gun_grease_2", "Professional Gun Grease", 1, null],
      ["weapon_trinket_2", "Ballistic Chronograph", 1, null],
    ],
  ] },
  { key: "unique", name: "Unique", crate: "Unique Collection Crate", crateId: 24, base: 500000, unlockedBy: "unique", sets: [
    [
      ["blade_5", "Nightfall Collectible Knife", 1, null],
      ["lighter_5", "SkyDragon Lighter", 1, null],
      ["perfume_5", "DUCHEE Perfume", 1, null],
    ],
    [
      ["laptop_4", "PD STATION Laptop", 1, null],
      ["car_trinket_5", "Pit Bull Bobblehead", 1, null],
      ["ring_6", "PRIDE Ring", 1, null],
    ],
    [
      ["burner_3", "High-precision Stove", 1, null],
      ["poker_cards_5", "Joker's Choice Deck", 1, null],
      ["gunpowder_3", "Refined Gunpowder Kit", 1, null],
    ],
    [
      ["car_parts_8", "Premium Car Compressor", 1, null],
      ["phone_5", "Tuver Phone", 1, null],
      ["equipment_7", "Modern Tactical Binoculars", 1, null],
    ],
    [
      ["alcohol_12", "Krystal Authority Bottle", 1, null],
      ["watch_5", "POLEX Watch", 1, null],
      ["condoms_5", "Playgirl Condoms", 1, null],
    ],
    [
      ["headphones_5", "Beat Head Headphones", 1, null],
      ["equip_carbine_4", "Tactical Carabiner", 1, null],
      ["weapon_trinket_3", "Drone Controller", 1, null],
    ],
    [
      ["comics_5", "MASK Comic Book", 1, null],
      ["necklace_6", "PENARAI Necklace", 1, null],
      ["car_parts_1", "Royal Motors Emblem", 1, null],
    ],
    [
      ["journal_5", "OPALINE Magazine", 1, null],
      ["earrings_2", "AMINA Earrings", 1, null],
      ["vial_5", "Cosmetic Ampule", 1, null],
    ],
    [
      ["pharma_tools_5", "Dental Loupes", 1, null],
      ["gun_grease_3", "Synthetic Gun Grease", 1, null],
      ["equipment_11", "Collectible Multitool", 1, null],
    ],
    [
      ["toy_5", "CollectiToy x TA", 1, null],
      ["car_device_5", "Premium Dashcam", 1, null],
      ["baseball_card_1", "Eason McKinley Card", 1, null],
    ],
  ] },
];
const payoutsFor = base => PAYOUT_LEVELS.map(p => ({ ...p, reward: (base * (100 + p.bonus_pct)) / 100 }));
function collectionItem([id, name, quantity, src]) {
  const source = src === null ? null
    : src === "map" ? { type: "map", url: `${ROBRUN_INFO}/en/map/#find=${id}` }
    : { type: "shop", shop: src, url: `${ROBRUN_INFO}/en/shops/#${src}--${id}` };
  return { id, name, quantity, source, icon: itemIcon(id), url: `${ROBRUN_INFO}/en/items/${id}/` };
}
// Built once per isolate, at load time
const COLLECTIONS_DATA = {
  source: `${ROBRUN_INFO}/en/guides/collections/`,
  note: "Level payouts are base x (1 + bonus). The source guide says this has not been tested in game.",
  total_sets: COLLECTION_TIERS_RAW.reduce((n, t) => n + t.sets.length, 0),
  upgrades: COLLECTION_UPGRADES.map(u => ({ ...u, icon: itemIcon(u.id) })),
  payout_levels: PAYOUT_LEVELS,
  tiers: COLLECTION_TIERS_RAW.map(t => ({
    key: t.key,
    name: t.name,
    base_reward: t.base,
    unlocked_by: t.unlockedBy,
    crate: { name: t.crate, icon: crateIcon(t.crateId) },
    payouts: payoutsFor(t.base),
    sets: t.sets.map((items, i) => ({ number: i + 1, items: items.map(collectionItem) })),
  })),
};
const COLLECTIONS_JSON = JSON.stringify(COLLECTIONS_DATA);
const money = n => `$${n.toLocaleString("en-US")}`;
// ---------------------------------------------------------------------
// COLLECTION TABLE CHANNEL: 5 permanent webhook messages, posted by /post-collections
// ---------------------------------------------------------------------
const COLLECTIONS_IDS_KEY = "collections_messages"; // message ids, so a re-run edits instead of duplicating
const COLLECTIONS_POST_DELAY_MS = 600;
const SHOP_NAMES = {
  minimarket_01: "Minimarket",
  gasstation: "Gas Station",
  equipshop_01: "Equipment Shop",
  weaponshop_01: "Weapon Shop",
  jewelry_02: "Jewelry Store",
  pharmacy_01: "Pharmacy",
  electronicsstore: "Electronics Store",
};
const sourceLabel = s => (!s ? "" : s.type === "map" ? " `Map`" : ` \`${SHOP_NAMES[s.shop] || "Shop"}\``);
function buildCollectionMessages() {
  const base = {
    color: 10181046,
    url: TRACKER_URL,
    footer: { text: "Hyped ROB RUN Tracker • Data: robrun.info" },
  };
  const overview = {
    ...base,
    title: "📦 ROB RUN Collection Table",
    description:
      `**${COLLECTIONS_DATA.total_sets} sets.** Fill a set, pack the crate and hand it to the Smuggler.\n\n` +
      "**Smuggler payout by criminal level**\n" +
      COLLECTIONS_DATA.payout_levels
        .map(p => `Level ${p.level}: ${p.bonus_pct ? `+${p.bonus_pct}%` : "base price"}`)
        .join("\n") +
      "\n*The source guide says level payouts are not yet tested in game.*",
    thumbnail: { url: crateIcon(0) },
    fields: COLLECTION_UPGRADES.map(u => ({
      name: `${u.name} (${u.sets} sets)`,
      value: `Research: **${money(u.research)}**\nPrice: **${money(u.price)}**\nRequires: **Tier ${u.tier}**`,
      inline: true,
    })),
  };
  const tiers = COLLECTIONS_DATA.tiers.map(t => ({
    ...base,
    title: `📦 ${t.name} Collections — ${t.sets.length} sets`,
    description:
      `**${t.crate.name}** payout:\n` +
      t.payouts.map(p => `Level ${p.level}: **${money(p.reward)}**`).join("\n") +
      "\n*Tags show where to get an item. No tag means the guide lists no source.*",
    thumbnail: { url: t.crate.icon },
    fields: t.sets.map(s => ({
      name: `Set ${s.number}`,
      value: s.items.map(i => `${i.quantity}× ${i.name}${sourceLabel(i.source)}`).join("\n").slice(0, 1024),
      inline: true,
    })),
  }));
  return [overview, ...tiers];
}
// One webhook call; waits and retries once if Discord rate-limits it. Returns null on a network error.
async function collectionsRequest(url, method, embed) {
  const init = embed
    ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }) }
    : { method };
  let resp = await notify(url, init).catch(() => null);
  if (resp?.status === 429) {
    const info = await resp.json().catch(() => null);
    const waitMs = Math.min((Number(info?.retry_after) || 1) * 1000 + 250, 5000);
    await new Promise(r => setTimeout(r, waitMs));
    resp = await notify(url, init).catch(() => null);
  }
  return resp;
}
// First run posts 5 messages. Later runs edit them in place. If one was deleted in Discord,
// the remaining ones are removed and all 5 are posted again, so the order stays correct.
async function publishCollections(env) {
  const webhook = new URL(env.COLLECTIONS_WEBHOOK);
  const messageUrl = id => {
    const u = new URL(webhook);
    u.pathname += `/messages/${id}`;
    return u.toString();
  };
  const postUrl = new URL(webhook);
  postUrl.searchParams.set("wait", "true"); // Discord only returns the message id with wait=true
  const pause = () => new Promise(r => setTimeout(r, COLLECTIONS_POST_DELAY_MS));

  const saved = parseObject(await env.STATE_KV.get(COLLECTIONS_IDS_KEY));
  let ids = Array.isArray(saved?.ids) ? saved.ids : [];
  const embeds = buildCollectionMessages();
  let posted = 0;
  let edited = 0;
  let error = null;

  // Check that every saved message still exists BEFORE changing anything
  let missing = false;
  for (const id of ids) {
    const resp = await collectionsRequest(messageUrl(id), "GET");
    if (resp?.status === 404) missing = true;
    else if (!resp?.ok) return { ok: false, posted, edited, error: `Could not check existing messages (${resp ? `HTTP ${resp.status}` : "network error"})` };
    await pause();
  }
  if (missing) {
    for (const id of ids) {
      const resp = await collectionsRequest(messageUrl(id), "DELETE");
      if (!resp?.ok && resp?.status !== 404) return { ok: false, posted, edited, error: "Could not remove the old messages, try again" };
      await pause();
    }
    ids = [];
  }

  for (let i = 0; i < embeds.length; i++) {
    const exists = Boolean(ids[i]);
    const resp = exists
      ? await collectionsRequest(messageUrl(ids[i]), "PATCH", embeds[i])
      : await collectionsRequest(postUrl.toString(), "POST", embeds[i]);
    if (!resp?.ok) {
      error = `Message ${i + 1} failed (${resp ? `HTTP ${resp.status}` : "network error"})`;
      break; // stop here: a later run continues from this message, keeping the order
    }
    if (exists) edited++;
    else {
      const data = await resp.json().catch(() => null);
      if (!data?.id) {
        error = `Message ${i + 1} was posted but Discord returned no id. Delete it by hand before running again`;
        break;
      }
      ids[i] = data.id;
      posted++;
    }
    if (i < embeds.length - 1) await pause();
  }

  // One KV write per manual run, only when the ids changed
  if (JSON.stringify(ids) !== JSON.stringify(saved?.ids ?? [])) {
    try {
      await env.STATE_KV.put(COLLECTIONS_IDS_KEY, JSON.stringify({ ids }));
    } catch (err) {
      console.log("collections ids KV write failed:", err?.message || String(err));
      error = `${error ? `${error}. ` : ""}Message ids were not saved, so the next run would post duplicates`;
    }
  }
  return { ok: !error, posted, edited, error };
}
// Throttle for the "runScan crashed" admin alert: a persistent crash would otherwise ping every scan.
let lastCrashAlertMs = 0;
const CRASH_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      // OVERLAP GUARD: the next cron fires at +60s. Scans start at 0s and 30s;
      // if a slow first scan pushed the schedule back, skip the second one instead of running into the next minute
      // (two overlapping runs read the same "seen" state and can both alert the same server).
      const cronStart = Date.now();
      // ONE subrequest budget for the whole invocation (Free plan: 50 outbound fetches per invocation)
      const budget = createBudget(cronStart);
      for (let i = 0; i < SCANS_PER_INVOCATION; i++) {
        if (Date.now() - cronStart > LAST_SCAN_START_MS) {
          console.log(`Overlap guard: skipped scan ${i + 1} of ${SCANS_PER_INVOCATION} (${Date.now() - cronStart}ms elapsed)`);
          break;
        }
        const t0 = Date.now();
        await runScan(env, budget, i).catch(async err => {
          console.log("runScan crashed:", err?.message || String(err));
          if (Date.now() - lastCrashAlertMs < CRASH_ALERT_COOLDOWN_MS) return;
          if (!takeBudget(budget, adminAlertCost(env), "critical")) return;
          lastCrashAlertMs = Date.now();
          await sendAdminDiscordAlert(env, {
            isDown: true,
            strikes: 1,
            failedEndpoints: [`• **runScan crashed**: \`${err?.message || String(err)}\``],
          });
        });
        if (i < SCANS_PER_INVOCATION - 1) {
          const wait = Math.max(1000, SCAN_INTERVAL_MS - (Date.now() - t0));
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
    // Publish the Collection Table to its Discord channel (same Authorization check as /register-commands)
    if (url.pathname === "/post-collections") {
      const authHeader = request.headers.get("Authorization") || "";
      const token = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (!token || !env.DISCORD_BOT_TOKEN || !safeEqual(token, env.DISCORD_BOT_TOKEN)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.COLLECTIONS_WEBHOOK) {
        return new Response("Missing COLLECTIONS_WEBHOOK", { status: 400 });
      }
      try {
        const result = await publishCollections(env);
        return Response.json(result, { status: result.ok ? 200 : 502 });
      } catch (err) {
        console.log("/post-collections failed:", err?.message || String(err));
        return new Response("Posting the Collection Table failed, see the Worker logs", { status: 502 });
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
        // Public command (no admin check). Recomputed live from the drop history, so ETAs/status are never stale.
        try {
          const seenRaw = await env.STATE_KV.get("seen");
          const meta = seenRaw ? JSON.parse(seenRaw)._meta : null;
          if (!meta?.drops) {
            return Response.json({ type: 4, data: { content: "📚 Drop Radar is still warming up — try again in a few minutes.", flags: 64 } });
          }
          const hot = Array.isArray(meta.status?.drop_watch) ? meta.status.drop_watch : [];
          const nowTs = Math.floor(Date.now() / 1000);
          return Response.json({
            type: 4,
            data: {
              embeds: [buildRadarEmbed(computeRadar(meta, nowTs, hot, meta.status?.endpoints), nowTs)],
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
        let perms = 0n;
        try { perms = BigInt(body.member?.permissions || "0"); } catch {}
        const isAdmin = (perms & 8n) === 8n || ADMIN_ROLE_IDS.some(roleId => memberRoles.includes(roleId));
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
        // The optional "note" is read BY NAME (not by position) and capped
        // (Discord allows up to 6000 chars, but a reply is limited to 2000 and an embed description to 4096)
        const note = String(body.data.options?.find(o => o.name === "note")?.value || "").slice(0, 1000);
        if (["good", "updating", "offline"].includes(cmd)) {
          ctx.waitUntil(
            updatePersonalTrackerStatus(env, cmd, note)
              .then(() => invalidateStatusCache()) // the website banner should not lag behind the admin command
              .catch(err => console.log("updatePersonalTrackerStatus failed:", err?.message || String(err)))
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
          const count = getLocalVisitorCount();
          return Response.json({
            type: 4,
            data: {
              content: `👀 **${count}** active website visitor${count === 1 ? "" : "s"} seen by this server instance (last 3 min). This is not a global total.`,
              flags: 64,
            },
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
    // Static Collection Table API: returns before visitor tracking and before any KV / cache access
    if (url.pathname === "/collections" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(COLLECTIONS_JSON, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...CORS_HEADERS,
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
if (url.pathname === "/shipments" && (request.method === "GET" || request.method === "HEAD")) {
  try {
    const upstream = await fetch("https://metaforge.app/api/rob-run/shipments", {
      headers: {
        "User-Agent": "HypedRobRunTracker/1.0",
        "Accept": "application/json",
      },
      cf: { cacheTtl: 3600, cacheEverything: true },
    });

    if (!upstream.ok) {
      return new Response(JSON.stringify({ error: `Upstream ${upstream.status}` }), {
        status: 502,
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
      });
    }

    const data = await upstream.json();
    if (!Array.isArray(data?.categories) || !Array.isArray(data?.nodes)) {
      return new Response(JSON.stringify({ error: "Invalid upstream payload" }), {
        status: 502,
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
      });
    }

    return new Response(
      JSON.stringify({ categories: data.categories, nodes: data.nodes }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...CORS_HEADERS,
          "Cache-Control": "public, max-age=3600",
        },
      }
    );
  } catch (err) {
    console.log("/shipments failed:", err?.message || String(err));
    return new Response(JSON.stringify({ error: "Temporarily unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
    });
  }
}

    // 3. Website Live API Route (visitor tracking is internal only; the count is NOT in the response)
    // Wrapped so a tracking problem can never slow down or break the API response.
    try {
      await trackVisitor(request, env, url.searchParams.get("ping"));
    } catch (err) {
      console.log("trackVisitor failed:", err?.message || String(err));
    }
    // Payload comes from cache (isolate memory -> caches.default, 20s TTL) before KV.
    // FIX: a KV error or corrupt JSON here used to return a 500 without CORS headers, which the browser
    // reports as a confusing CORS error instead of a real one. CORS + no-store are on every response below.
    try {
      const body = await loadStatusBody(env, ctx);
      return new Response(body, {
        headers: {
          "Content-Type": "application/json",
          ...CORS_HEADERS,
          "Cache-Control": "no-store", // browsers always re-ask the Worker; the 20s cache lives server-side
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
