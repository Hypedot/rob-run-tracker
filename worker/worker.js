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
 
const UPDATE_WINDOW_SECONDS = 600;
const OCC_MAP = { 0: "🟢 Empty", 1: "🟡 Low / Medium", 2: "🔴 High" };
const OCC_LABEL = { 0: "empty", 1: "low_medium", 2: "high" };
 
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
  return {
    title: `🚨 New ROB RUN Server Open — ${srv.name || `ID-${srv.id}`}`,
    color,
    fields: [
      { name: "Region & Mode", value: label, inline: true },
      { name: "Server ID", value: `\`${srv.id}\``, inline: true },
      { name: "Occupancy", value: occupancy, inline: true },
      { name: "Server Uptime", value: uptimeText, inline: true },
    ],
    footer: { text: isUpdated ? "ROB RUN Live Server Tracker • Pop updated live" : "ROB RUN Live Server Tracker" },
  };
}
async function sendDropLikelyAlert(env, label, regionCode, color) {
  const msg = `Last 5 **${label}** servers are at **High Capacity** — **LIKELY to drop a new server in the next 10 min!**`;
  if (env.DISCORD_WEBHOOK) {
    await fetch(env.DISCORD_WEBHOOK, {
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
      await fetch(url, {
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
 
  await fetch(env.ADMIN_WEBHOOK, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}
 
async function sendAlerts(env, label, regionCode, color, srv) {
  let messageId = null;
  if (env.DISCORD_WEBHOOK) {
    try {
      const resp = await fetch(`${env.DISCORD_WEBHOOK}?wait=true`, {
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
      await fetch(url, {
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
  await fetch(`${env.DISCORD_WEBHOOK}/messages/${messageId}`, {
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
    await fetch(env.DISCORD_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: pingText,
        embeds: [{ title, description: desc, color, footer: { text: "ROB RUN Live Server Tracker" } }],
      }),
    }).catch(() => {});
  }
 
  await fetch(NTFY_ALL, {
    method: "POST",
    body: isActive ? `Maintenance is active! ${desc}` : "Maintenance is over! Servers are back online.",
    headers: { Title: isActive ? "ROB RUN Maintenance Started" : "ROB RUN Servers Back Online!", Priority: "high" },
  }).catch(() => {});
}
 
async function updateStatusBoard(env, meta, okCount, maintInfo, counts, nowTs) {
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
    ],
    footer: { text: "Auto-updates every 60 seconds • Hyped ROB RUN Tracker" },
  };
 
  if (meta.status_message_id) {
    const resp = await fetch(`${env.STATUS_WEBHOOK}/messages/${meta.status_message_id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    }).catch(() => null);
    if (resp && resp.ok) return;
  }
 
  const postResp = await fetch(`${env.STATUS_WEBHOOK}?wait=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds: [embed] }),
  }).catch(() => null);
  if (postResp && postResp.ok) {
    const data = await postResp.json();
    meta.status_message_id = data.id;
  }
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
  const firstRun = !rawSeen;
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
  if (!meta.drop_cooldowns) meta.drop_cooldowns = {};
 
  // Phase 1: fetch all 4 endpoints concurrently (network only, no shared state touched).
  // Each fetch catches its own error so Promise.all never rejects.
  const fetched = await Promise.all(
    Object.entries(ENDPOINTS).map(async ([label, info]) => {
      try {
        const resp = await fetch(info.url, {
          headers: mfHeaders(env),
          signal: AbortSignal.timeout(8000),
        });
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
    const pResp = await fetch(PLAYERS_URL, { headers: mfHeaders(env), signal: AbortSignal.timeout(5000) }).catch(() => null);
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
        const lastFive = servers.slice(-5);
        const allHigh = lastFive.every(s => s.occupancy === 2);
        if (allHigh) {
          dropWatchActive.push(label);
          const lastAlert = meta.drop_cooldowns[info.key] || 0;
          if (now - lastAlert >= 900) { // 15-minute cooldown
            meta.drop_cooldowns[info.key] = now;
            seenChanged = true;
            await sendDropLikelyAlert(env, label, info.region, info.color);
          }
        }
      }
 
      for (const srv of servers) {
        const uKey = `${label}-${srv.id}-${srv.startTs || 0}`;
        activeKeys.add(uKey);
        const isTrulyNew = !srv.startTs || (now - Math.floor(srv.startTs / 1000)) <= 1800; // Only alert if <= 30 mins old
 
        if (!seen[uKey]) {
          let msgId = null;
          if (!firstRun && isTrulyNew) {
            msgId = await sendAlerts(env, label, info.region, info.color, srv);
          }
          seen[uKey] = { first_seen: now, message_id: msgId, last_occ: srv.occupancy };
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
 
  // Stale-key cleanup, per endpoint. An endpoint's old entries are only removed when it succeeded AND
  // returned at least one server (or maintenance is active). A temporary empty `servers: []` glitch
  // must not wipe that region's history, otherwise every server would look "new" on the next scan
  // and trigger duplicate alerts.
  const labels = Object.keys(ENDPOINTS);
  const cleanableLabels = new Set(
    [...succeededLabels].filter(l => nonEmptyLabels.has(l) || Boolean(maintInfo?.active))
  );
  for (const k of Object.keys(seen)) {
    if (k === "_meta" || activeKeys.has(k)) continue;
    const owner = labels.find(l => k.startsWith(`${l}-`));
    const shouldDelete = owner
      ? cleanableLabels.has(owner)
      : okCount === labels.length; // keys matching no known endpoint: only clean up on a fully healthy scan
    if (shouldDelete) {
      delete seen[k];
      seenChanged = true;
    }
  }
 
  const prevBoardId = meta.status_message_id;
  await updateStatusBoard(env, meta, okCount, maintInfo, counts, now);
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
      const patch = await fetch(`${env.TRACKER_STATUS}/messages/${saved.message_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ embeds: [embed] }),
      }).catch(() => null);
      if (patch && patch.ok) edited = true;
    }
    if (!edited) {
      const post = await fetch(`${env.TRACKER_STATUS}?wait=true`, {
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
        const resp = await fetch(info.url, {
          headers: mfHeaders(env),
          signal: AbortSignal.timeout(2500),
        });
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
    await fetch(env.ADMIN_WEBHOOK, {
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
      for (let i = 0; i < 4; i++) {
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
              const r = await fetch(ep.url, { headers: mfHeaders(env), signal: AbortSignal.timeout(2500) }).catch(() => null);
              const data = r?.ok ? await r.json().catch(() => null) : null;
              const tail = data?.servers?.slice(-5) || [];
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
