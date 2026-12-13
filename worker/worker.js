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
 
const NTFY_ALL = "https://ntfy.sh" + "/robrun4223";
const NTFY_REGIONS = {
  EU: "https://ntfy.sh" + "/robrun4223-eu",
  EC: "https://ntfy.sh" + "/robrun4223-ec",
};
 
const UPDATE_WINDOW_SECONDS = 2 * 3600; // live-edit alerts for 2h (occupancy + FULL marking)

// --- DROP RADAR settings ---
const DROP_HISTORY_SECONDS = 7 * 86400; // learn from the last 7 days
const DROP_HISTORY_MAX = 800;           // per mode, keeps the KV value small
const DROP_BURST_SECONDS = 30;          // servers opening within 30s of each other = one "drop"
const DROP_GAP_MAX = 3 * 3600;          // gaps longer than 3h (night / maintenance) are not learned from
const DROP_RECENT_GAPS = 15;            // ETA is based on the last 15 gaps, so it adapts to time of day
const SEEN_TTL_SECONDS = 6 * 3600; // how long a server stays "already alerted"
const OCC_MAP = { 0: "🟢 Empty", 1: "🟡 Low / Medium", 2: "🔴 High" };
const OCC_LABEL = { 0: "empty", 1: "low_medium", 2: "high" };
 
// =====================================================================
// DROP RADAR: learns from every real server drop and predicts the next one per mode
// =====================================================================
function recordDrop(meta, endpointKey, ts) {
  if (!meta.drops) meta.drops = {};
  const list = meta.drops[endpointKey] || (meta.drops[endpointKey] = []);
  if (list.includes(ts)) return false;
  list.push(ts);
  list.sort((a, b) => a - b);
  if (list.length > DROP_HISTORY_MAX) list.splice(0, list.length - DROP_HISTORY_MAX);
  return true;
}

function pruneDrops(meta, now) {
  let changed = false;
  for (const k of Object.keys(meta.drops || {})) {
    const kept = meta.drops[k].filter(t => now - t <= DROP_HISTORY_SECONDS);
    if (kept.length !== meta.drops[k].length) { meta.drops[k] = kept; changed = true; }
  }
  return changed;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function computeRadar(meta, now, hotLabels = []) {
  const out = {};
  for (const [label, info] of Object.entries(ENDPOINTS)) {
    const raw = (meta.drops?.[info.key] || []).filter(t => now - t <= DROP_HISTORY_SECONDS);
    // merge bursts: several servers opening together count as one drop
    const drops = [];
    for (const t of raw) {
      if (!drops.length || t - drops[drops.length - 1] > DROP_BURST_SECONDS) drops.push(t);
    }
    const gaps = [];
    for (let i = 1; i < drops.length; i++) {
      const g = drops[i] - drops[i - 1];
      if (g <= DROP_GAP_MAX) gaps.push(g);
    }
    const recent = gaps.slice(-DROP_RECENT_GAPS);
    const last = drops.length ? drops[drops.length - 1] : null;
    const gap = recent.length ? Math.round(median(recent)) : null;
    const eta = last && gap ? last + gap : null;

    // 24 buckets (UTC hour) of drops over the history -> "busiest hours" chart
    const hourly = new Array(24).fill(0);
    for (const t of drops) hourly[new Date(t * 1000).getUTCHours()]++;
    const days = drops.length ? Math.max(1, (now - drops[0]) / 86400) : 1;

    let status;
    if (recent.length < 3) status = "learning";
    else if (hotLabels.includes(label)) status = "imminent";       // capacity signal + history agree
    else if (now <= eta) status = "on_track";
    else if (now - eta <= Math.max(2 * gap, 900)) status = "overdue";
    else status = "quiet";

    out[info.key] = {
      label,
      status,
      confidence: recent.length >= 10 ? "high" : recent.length >= 5 ? "medium" : "low",
      samples: recent.length,
      last_drop: last,
      typical_gap: gap,
      next_eta: eta,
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

function radarLine(r) {
  if (!r) return "—";
  const conf = { high: "🟢", medium: "🟡", low: "🟠" }[r.confidence] || "";
  switch (r.status) {
    case "learning": return `📚 Learning… (${r.samples}/3 drops logged)`;
    case "imminent": return `🔥 **Imminent** — capacity maxed, ${r.next_eta > Math.floor(Date.now() / 1000) ? `due <t:${r.next_eta}:R>` : "any moment"} ${conf}`;
    case "on_track": return `⏱ Next **<t:${r.next_eta}:R>** · every ~${fmtGap(r.typical_gap)} ${conf}`;
    case "overdue":  return `⚠️ **Overdue** (due <t:${r.next_eta}:R>) — any moment ${conf}`;
    default:         return `💤 Quiet — last drop <t:${r.last_drop}:R>`;
  }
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
    const extra = r && r.status !== "learning"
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

// --- VISITOR TRACKING (caches.default) ---
// NOTE: caches.default is scoped per Cloudflare edge data center (colo). Each colo has its own
// independent copy, so the count only reflects visitors who were served by the same colo that
// handles the request reading it. Treat the number as an approximation, not a global total.
//
// NOTE 2: trackVisitor() is a read-modify-write on a single cache entry with no locking, so two
// pings landing at the same moment can overwrite each other and one visitor may be missed until
// their next ping (every 30s). That is acceptable for a rough live count. Making it exact would
// need a Durable Object, which is intentionally NOT used here (no new bindings).
const VISITORS_CACHE_URL = "https://internal.cache";
const VISITOR_TTL_MS = 65000;
const VISITOR_MAX_ENTRIES = 5000; // guard: stops the cache entry growing without limit if someone spams random IDs
 
async function readActiveVisitors() {
  const cache = caches.default;
  const cached = await cache.match(new Request(VISITORS_CACHE_URL));
  let visitors = {};
  if (cached) {
    visitors = await cached.json().catch(() => ({}));
  }
  if (!visitors || typeof visitors !== "object" || Array.isArray(visitors)) visitors = {};
  const nowMs = Date.now();
  for (const [id, exp] of Object.entries(visitors)) {
    if (typeof exp !== "number" || exp <= nowMs) delete visitors[id];
  }
  return visitors;
}
 
async function trackVisitor(visitorId) {
  if (!visitorId || !/^[a-zA-Z0-9_-]{6,40}$/.test(visitorId)) return;
  const visitors = await readActiveVisitors();
  // Refreshing an existing visitor is always allowed; only brand-new IDs are blocked at the cap
  if (!(visitorId in visitors) && Object.keys(visitors).length >= VISITOR_MAX_ENTRIES) return;
  visitors[visitorId] = Date.now() + VISITOR_TTL_MS;
  await caches.default.put(
    new Request(VISITORS_CACHE_URL),
    new Response(JSON.stringify(visitors), {
      headers: { "Content-Type": "application/json", "Cache-Control": "max-age=70" },
    })
  );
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
 
  for (const url of [NTFY_ALL, NTFY_REGIONS[regionCode]]) {
    if (url) {
      await notify(url, {
        method: "POST",
        body: `[${label}] Last 5 servers High Capacity - LIKELY to drop a new server in the next 10 min!`,
        headers: { Title: `${label} Drop Likely (under 10m)`, Priority: "high" },
      }).catch(() => {});
    }
  }
}
async function sendAdminDiscordAlert(env, { isDown, strikes = 0, failedEndpoints = [] }) {
  if (!env.ADMIN_WEBHOOK) return;
 
  const payload = isDown
    ? {
        content: `<@1550848225970487339> 🚨 **Tracker Data Fetch Failed!**`,
        embeds: [{
          title: "⚠️ MetaForge API Health Alert",
          description: `Failed **${strikes}** consecutive runs:\n\n${failedEndpoints.join("\n")}`,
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
  for (const url of [NTFY_ALL, NTFY_REGIONS[regionCode]]) {
    if (url) {
      await notify(url, {
        method: "POST",
        body: pushText,
        headers: { Title: `New ${regionCode} Server Open!`, Priority: "high" },
      }).catch(() => {});
    }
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
      ...(typeof meta.online_players === "number"
      ? [{ name: "Players In-Game", value: `🎮 **${meta.online_players.toLocaleString()}**`, inline: true }]
      : []),
      { name: "Last Checked", value: `<t:${nowTs}:R>`, inline: true },
      { name: "EU Open Servers", value: `First-Timers: **${counts.eu_first_timers}**\nVeterans: **${counts.eu_veterans}**`, inline: true },
      { name: "EC/NA Open Servers", value: `First-Timers: **${counts.ec_first_timers}**\nVeterans: **${counts.ec_veterans}**`, inline: true },
      ...(radar
        ? [{
            name: "🎯 Drop Radar",
            value: Object.values(ENDPOINTS).map(i => `**${radar[i.key]?.label}:** ${radarLine(radar[i.key])}`).join("\n"),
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
    const data = await postResp.json();
    meta.status_message_id = data.id;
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
async function runScan(env, fetchPlayers = false) {
  const rawSeen = await env.STATE_KV.get("seen");
  const seen = rawSeen ? JSON.parse(rawSeen) : {};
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
  const activeKeys = new Set();
  const succeededLabels = new Set();   // endpoints that fully processed this run
  const nonEmptyLabels = new Set();    // subset of the above that returned servers.length > 0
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
    const totalPlayers = pData?.players ?? pData?.count ?? pData?.total ?? (typeof pData === "number" ? pData : null);
    if (typeof totalPlayers === "number" && meta.online_players !== totalPlayers) {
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
      okCount++;
 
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
 
      for (const srv of servers) {
        // FIX: key = endpoint + server id ONLY. startTs is stored in the entry, not in the key,
        // so a flickering/missing startTs can no longer create a "new" server.
        const uKey = `${info.key}:${srv.id}`;
        const startSec = srv.startTs ? Math.floor(srv.startTs / 1000) : null;
        activeKeys.add(uKey);
        const isTrulyNew = !startSec || (now - startSec) <= 1800; // Only alert if <= 30 mins old
 
        // Same id but a genuinely different server (id reused after a wipe) -> treat as new
        if (seen[uKey] && startSec && seen[uKey].start && Math.abs(seen[uKey].start - startSec) > 3600) {
          delete seen[uKey];
        }
 
        if (!seen[uKey]) {
          // DROP RADAR: log every genuinely new server (also on silent runs, so learning starts at once)
          if (isTrulyNew && recordDrop(meta, info.key, startSec || now)) seenChanged = true;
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
      succeededLabels.add(label);
      if (servers.length > 0) nonEmptyLabels.add(label);
    } catch (err) {
      failedEndpoints.push(`• **${label}**: \`${err.name === "TimeoutError" ? "Timeout (8s)" : err.message}\``);
    }
  }
 
  // DROP RADAR: prune old history, compute predictions, then send any pending "drop incoming" alerts
  if (pruneDrops(meta, now)) seenChanged = true;
  const radar = computeRadar(meta, now, dropWatchActive);
  for (const { label, info } of pendingDropAlerts) {
    await sendDropLikelyAlert(env, label, info.region, info.color, radar[info.key]);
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
    const oldFormat = !k.includes(":");                       // keys from the old `${label}-${id}-${ts}` format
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
      await env.STATE_KV.put("status", JSON.stringify(statusPayload));
      meta.last_status_write = now;
      seenChanged = true;
    }
  }
 
  if (seenChanged || !rawSeen) {
    await env.STATE_KV.put("seen", JSON.stringify(seen));
  }
}
 
// --- SLASH COMMAND & TRACKER STATUS HELPERS ---
function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}
 
async function verifyDiscordRequest(request, publicKey) {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const rawBody = await request.text();
  if (!signature || !timestamp || !publicKey) return { isValid: false };
 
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
  return { isValid, body: isValid ? JSON.parse(rawBody) : null };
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
  const saved = raw ? JSON.parse(raw) : {};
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
        const data = await post.json();
        saved.message_id = data.id;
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
        await runScan(env, i === 0).catch(err =>
          sendAdminDiscordAlert(env, {
            isDown: true,
            strikes: 1,
            failedEndpoints: [`• **runScan crashed**: \`${err?.message || String(err)}\``],
          })
        );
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
      const res = await fetch(discordApi, {
        method: "PUT",
        headers: {
          Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(commands),
      });
      return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } });
    }
 
    // 2. Discord Slash Command Interactions Endpoint
    if (request.method === "POST" && url.pathname === "/interactions") {
      const { isValid, body } = await verifyDiscordRequest(request, env.DISCORD_PUBLIC_KEY);
      if (!isValid) return new Response("Invalid signature", { status: 401 });
 
      if (body.type === 1) {
        return Response.json({ type: 1 });
      }
 
      if (body.type === 2 && body.data?.name === "nextdrop") {
        // Public command (no admin check): shows the Drop Radar from the last scan
        // Recomputed live from the drop history, so ETAs/status are never stale
        const [seenRaw, statusRaw] = await Promise.all([env.STATE_KV.get("seen"), env.STATE_KV.get("status")]);
        const meta = seenRaw ? JSON.parse(seenRaw)._meta : null;
        if (!meta?.drops) {
          return Response.json({ type: 4, data: { content: "📚 Drop Radar is still warming up — try again in a few minutes.", flags: 64 } });
        }
        const hot = statusRaw ? JSON.parse(statusRaw).drop_watch || [] : [];
        const nowTs = Math.floor(Date.now() / 1000);
        return Response.json({
          type: 4,
          data: {
            embeds: [buildRadarEmbed(computeRadar(meta, nowTs, hot), nowTs)],
            components: [{ type: 1, components: [{ type: 2, style: 5, label: "Open Live Tracker", url: "https://hyped-rob-run-tracker.pages.dev/" }] }],
          },
        });
      }
 
      if (body.type === 2) {
        // Admin check first
        const memberRoles = body.member?.roles || [];
        const isAdmin = ADMIN_ROLE_IDS.some(roleId => memberRoles.includes(roleId));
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
        const note = body.data.options?.[0]?.value || "";
 
        if (["good", "updating", "offline"].includes(cmd)) {
          ctx.waitUntil(updatePersonalTrackerStatus(env, cmd, note));
          return Response.json({
            type: 4,
            data: {
              content: `✅ Updated **#tracker-status** to **${cmd.toUpperCase()}**${note ? ` — "${note}"` : ""}`,
              flags: 64,
            },
          });
        }
 
        if (cmd === "testalert") {
          ctx.waitUntil(runTestAlert(env));
          return Response.json({
            type: 4,
            data: {
              content: `🔎 Running health check on all 4 endpoints — the report will be posted to \`#🔧・admin-alerts\` in a few seconds.`,
              flags: 64,
            },
          });
        }
 
        if (cmd === "visitors") {
          const visitors = await readActiveVisitors();
          const count = Object.keys(visitors).length;
          return Response.json({
            type: 4,
            data: {
              content: `👀 **${count}** active website visitor${count === 1 ? "" : "s"} right now (last ~65s, as seen by this edge data center).`,
              flags: 64,
            },
          });
        }
        if (cmd === "testdrop") {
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
          return Response.json({
            type: 4,
            data: {
              content: `📊 **Live Last-5 Capacity Check:**\n\n${rows.join("\n")}`,
              flags: 64,
            },
          });
        }
      }
 
      return new Response("Unhandled interaction", { status: 400 });
    }
 
    // 3. Website Live API Route (visitor tracking is internal only; the count is NOT in the response)
    // Runs in the background and is guarded, so a cache hiccup can never slow down or break the API response.
    ctx.waitUntil(trackVisitor(url.searchParams.get("ping")).catch(() => {}));
 
    const statusRaw = await env.STATE_KV.get("status");
    const payload = statusRaw ? JSON.parse(statusRaw) : { error: "Initializing" };
    delete payload.online_visitors;
 
    const manualRaw = await env.STATE_KV.get("tracker_manual");
    if (manualRaw) payload.tracker_manual = JSON.parse(manualRaw);
 
    return new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    });
  },
};
