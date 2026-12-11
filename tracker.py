import os
import json
import time
import requests

# 1. MetaForge API URLs
BASE = "https://metaforge.app" + "/api/rob-run/servers"
ENDPOINTS = {
    "EU (First-Timers)": {"url": BASE + "?region=eu&type=first-timers", "region": "EU", "color": 3447003, "key": "eu_first_timers"},
    "EU (Veterans)": {"url": BASE + "?region=eu&type=veterans", "region": "EU", "color": 3447003, "key": "eu_veterans"},
    "EC/NA (First-Timers)": {"url": BASE + "?region=na&type=first-timers", "region": "EC", "color": 15158332, "key": "ec_first_timers"},
    "EC/NA (Veterans)": {"url": BASE + "?region=na&type=veterans", "region": "EC", "color": 15158332, "key": "ec_veterans"},
}

# 2. Discord Webhooks (from GitHub Secrets), General + Specific Role IDs & Split ntfy Topics
DISCORD_WEBHOOK = os.environ.get("DISCORD_WEBHOOK")
STATUS_WEBHOOK = os.environ.get("STATUS_WEBHOOK")

DISCORD_REGION_ROLES = {
    "EU": "1580905936258859050",
    "EC": "1580906060665983107",
}

DISCORD_ROLES = {
    "EU (First-Timers)": "1580738017792884888",
    "EU (Veterans)": "1580903803765391400",
    "EC/NA (First-Timers)": "1580738314632175738",
    "EC/NA (Veterans)": "1580903978432991252",
}

NTFY_ALL = "https://ntfy.sh" + "/robrun4223"
NTFY_REGIONS = {
    "EU": "https://ntfy.sh" + "/robrun4223-eu",
    "EC": "https://ntfy.sh" + "/robrun4223-ec",
}
NTFY_ADMIN = os.environ.get("NTFY_ADMIN")  # Private watchdog topic from GitHub Secrets

STATE_FILE = "seen.json"
PUBLIC_DIR = "docs"  # GitHub Pages source folder
PUBLIC_STATUS_FILE = os.path.join(PUBLIC_DIR, "status.json")
STATUS_SCHEMA_VERSION = 1
UPDATE_WINDOW_SECONDS = 150  # ~2-minute auto-update window
OCC_MAP = {0: "🟢 Empty", 1: "🟡 Low / Medium", 2: "🔴 High"}
OCC_PUBLIC = {0: "empty", 1: "low_medium", 2: "high"}


def load_seen():
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE, "r") as f:
            data = json.load(f)
            # Migrate old list format to dictionary without re-triggering alerts
            if isinstance(data, list):
                return {key: {"migrated": True} for key in data}
            return data
    return {}


def save_seen(seen_dict):
    with open(STATE_FILE, "w") as f:
        json.dump(seen_dict, f, indent=2)


def send_admin_push(title, message, priority="high"):
    if not NTFY_ADMIN:
        print("ERROR: NTFY_ADMIN secret is empty or missing!")
        return
    try:
        # Strip emojis from HTTP Title header to prevent latin-1 encoding errors
        safe_title = title.encode("ascii", "ignore").decode("ascii").strip()
        resp = requests.post(
            NTFY_ADMIN,
            data=message.encode("utf-8"),
            headers={"Title": safe_title, "Priority": priority},
            timeout=10,
        )
        print(f"Admin push status: {resp.status_code}")
    except Exception as e:
        print(f"Admin ntfy error: {e}")


def get_ping_text(label, region_code):
    mentions = []
    region_role = DISCORD_REGION_ROLES.get(region_code, "")
    specific_role = DISCORD_ROLES.get(label, "")

    if region_role and region_role.isdigit():
        mentions.append(f"<@&{region_role}>")
    if specific_role and specific_role.isdigit() and specific_role != region_role:
        mentions.append(f"<@&{specific_role}>")

    return " ".join(mentions)


def send_maintenance_alert(is_active, notice=None):
    eu_all = DISCORD_REGION_ROLES.get("EU", "")
    ec_all = DISCORD_REGION_ROLES.get("EC", "")
    ping_parts = [f"<@&{r}>" for r in (eu_all, ec_all) if r and r.isdigit()]
    ping_text = " ".join(ping_parts)

    if is_active:
        title = "🛠️ ROB RUN Maintenance / Update Started"
        desc = notice if notice else "ROB RUN servers are currently offline for maintenance or a game update."
        color = 16753920  # Orange
        push_title = "ROB RUN Maintenance Started"
        push_body = f"Maintenance is active! {desc}".encode("utf-8")
    else:
        title = "✅ ROB RUN Servers Are Back Online!"
        desc = "Maintenance has ended and servers are back online."
        color = 3066993  # Green
        push_title = "ROB RUN Servers Back Online!"
        push_body = b"Maintenance is over! Servers are back online."

    if DISCORD_WEBHOOK:
        embed = {
            "title": title,
            "description": desc,
            "color": color,
            "footer": {"text": "ROB RUN Live Server Tracker"},
        }
        try:
            requests.post(
                DISCORD_WEBHOOK,
                json={"content": ping_text, "embeds": [embed]},
                timeout=10,
            )
        except Exception as e:
            print(f"Discord maintenance alert error: {e}")

    if NTFY_ALL:
        try:
            requests.post(
                NTFY_ALL,
                data=push_body,
                headers={"Title": push_title, "Priority": "high"},
                timeout=10,
            )
        except Exception as e:
            print(f"ntfy maintenance alert error: {e}")


def update_status_board(meta, successful_fetches, maint_info, counts, now_ts):
    if not STATUS_WEBHOOK:
        return

    is_maint = bool(maint_info.get("active", False)) if maint_info else False
    notice = maint_info.get("notice") if maint_info else None

    if is_maint:
        game_status = f"🛠️ Maintenance Active{f' ({notice})' if notice else ''}"
        color = 16753920  # Orange
    elif successful_fetches == 0:
        game_status = "⚠️ MetaForge API Unreachable"
        color = 15158332  # Red
    else:
        game_status = "🟢 Online & Operational"
        color = 3066993   # Green

    tracker_status = (
        f"🟢 Active ({successful_fetches}/4 endpoints OK)"
        if successful_fetches > 0
        else f"🔴 Retrying (Strike {meta.get('fail_streak', 1)}/3)"
    )

    embed = {
        "title": "📡 Hyped — ROB RUN Live Status Board",
        "color": color,
        "fields": [
            {"name": "Tracker Health", "value": tracker_status, "inline": True},
            {"name": "Game Servers", "value": game_status, "inline": True},
            {"name": "Last Checked", "value": f"<t:{now_ts}:R>", "inline": True},
            {"name": "EU Open Servers", "value": f"First-Timers: **{counts['eu_ft']}**\nVeterans: **{counts['eu_vet']}**", "inline": True},
            {"name": "EC/NA Open Servers", "value": f"First-Timers: **{counts['ec_ft']}**\nVeterans: **{counts['ec_vet']}**", "inline": True},
        ],
        "footer": {"text": "Auto-updates every 60 seconds • Hyped ROB RUN Tracker"},
    }

    msg_id = meta.get("status_message_id")
    if msg_id:
        try:
            resp = requests.patch(
                f"{STATUS_WEBHOOK}/messages/{msg_id}",
                json={"embeds": [embed]},
                timeout=10,
            )
            if resp.status_code in (200, 204):
                return
        except Exception as e:
            print(f"Status board patch error: {e}")

    try:
        resp = requests.post(
            f"{STATUS_WEBHOOK}?wait=true",
            json={"embeds": [embed]},
            timeout=10,
        )
        if resp.status_code in (200, 204):
            meta["status_message_id"] = resp.json().get("id")
    except Exception as e:
        print(f"Status board post error: {e}")


def build_embed(label, color, srv, is_updated=False):
    srv_id = srv.get("id")
    srv_name = srv.get("name", f"ID-{srv_id}")
    occupancy = OCC_MAP.get(srv.get("occupancy"), "Unknown")
    start_ms = srv.get("startTs")

    wipe_text = "7 Days"
    if start_ms:
        wipe_unix = int(start_ms // 1000) + (7 * 24 * 60 * 60)
        wipe_text = f"<t:{wipe_unix}:R>"

    footer_text = "ROB RUN Live Server Tracker • Pop updated live" if is_updated else "ROB RUN Live Server Tracker"

    return {
        "title": f"🚨 New ROB RUN Server Open — {srv_name}",
        "color": color,
        "fields": [
            {"name": "Region & Mode", "value": label, "inline": True},
            {"name": "Server ID", "value": f"`{srv_id}`", "inline": True},
            {"name": "Occupancy", "value": f"{occupancy}", "inline": True},
            {"name": "Federal Raid (Wipe)", "value": wipe_text, "inline": True},
        ],
        "footer": {"text": footer_text},
    }


def send_alerts(label, region_code, color, srv):
    srv_id = srv.get("id")
    srv_name = srv.get("name", f"ID-{srv_id}")
    message_id = None

    # 1. Discord Role Ping (General + Specific) + Rich Embed (?wait=true returns message ID)
    if DISCORD_WEBHOOK:
        ping_text = get_ping_text(label, region_code)
        embed = build_embed(label, color, srv, is_updated=False)

        try:
            resp = requests.post(
                f"{DISCORD_WEBHOOK}?wait=true",
                json={"content": ping_text, "embeds": [embed]},
                timeout=10,
            )
            if resp.status_code in (200, 204):
                message_id = resp.json().get("id")
        except Exception as e:
            print(f"Discord error: {e}")

    # 2. Mobile Push to BOTH the "All" topic and the specific Region topic (EU or EC)
    push_text = f"[{label}] {srv_name} (ID: {srv_id}) is now UP!".encode("utf-8")
    push_headers = {"Title": f"New {region_code} Server Open!", "Priority": "high"}

    for topic_url in [NTFY_ALL, NTFY_REGIONS.get(region_code)]:
        if topic_url:
            try:
                requests.post(topic_url, data=push_text, headers=push_headers, timeout=10)
            except Exception as e:
                print(f"ntfy error ({topic_url}): {e}")

    return message_id


def update_discord_alert(message_id, label, region_code, color, srv):
    if not DISCORD_WEBHOOK or not message_id:
        return
    ping_text = get_ping_text(label, region_code)
    embed = build_embed(label, color, srv, is_updated=True)

    try:
        requests.patch(
            f"{DISCORD_WEBHOOK}/messages/{message_id}",
            json={"content": ping_text, "embeds": [embed]},
            timeout=10,
        )
    except Exception as e:
        print(f"Discord patch error: {e}")


# ---------------------------------------------------------------------------
# Public status.json export (published via GitHub Pages from /docs)
# ---------------------------------------------------------------------------

def build_public_server(srv):
    """Clean, stable, public-safe representation of one server (no emojis, no internal fields)."""
    start_ms = srv.get("startTs")
    wipe_ts = int(start_ms // 1000) + (7 * 24 * 60 * 60) if start_ms else None
    occ = srv.get("occupancy")
    return {
        "id": srv.get("id"),
        "name": srv.get("name"),
        "occupancy": occ,
        "occupancy_label": OCC_PUBLIC.get(occ, "unknown"),
        "wipe_ts": wipe_ts,
    }


def load_previous_status():
    if os.path.exists(PUBLIC_STATUS_FILE):
        try:
            with open(PUBLIC_STATUS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict):
                    return data
        except Exception as e:
            print(f"Could not read previous status.json: {e}")
    return {}


def strip_volatile(payload):
    """Copy of the payload without the fields that must not trigger a commit by themselves."""
    return {k: v for k, v in payload.items() if k != "updated_at"}


def write_public_status(endpoint_data, maintenance_info, now_ts):
    """
    Writes docs/status.json ONLY if the real data changed.
    - 'updated_at' reflects the last real change (not the last check), so an unchanged
      scan leaves the file untouched and Git sees no diff -> no commit.
    - Endpoints that failed this run keep their previous data instead of being wiped to empty.
    """
    previous = load_previous_status()
    prev_endpoints = previous.get("endpoints", {}) if isinstance(previous.get("endpoints"), dict) else {}

    endpoints_out = {}
    for info in ENDPOINTS.values():
        key = info["key"]
        if key in endpoint_data:
            endpoints_out[key] = endpoint_data[key]
        elif key in prev_endpoints:
            endpoints_out[key] = prev_endpoints[key]  # fetch failed -> keep last known good data
        else:
            endpoints_out[key] = {"total": 0, "servers": []}

    if maintenance_info is not None:
        maintenance_out = {
            "active": bool(maintenance_info.get("active", False)),
            "notice": maintenance_info.get("notice"),
        }
    else:
        maintenance_out = previous.get("maintenance", {"active": False, "notice": None})

    payload = {
        "schema_version": STATUS_SCHEMA_VERSION,
        "maintenance": maintenance_out,
        "counts": {key: data.get("total", 0) for key, data in endpoints_out.items()},
        "endpoints": endpoints_out,
    }

    if strip_volatile(previous) == payload:
        print("status.json unchanged - skipping write")
        return False

    payload["updated_at"] = now_ts

    os.makedirs(PUBLIC_DIR, exist_ok=True)
    # Speeds up Pages builds and prevents Jekyll from touching anything
    nojekyll = os.path.join(PUBLIC_DIR, ".nojekyll")
    if not os.path.exists(nojekyll):
        open(nojekyll, "w").close()

    tmp_path = PUBLIC_STATUS_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, sort_keys=True, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp_path, PUBLIC_STATUS_FILE)
    print("status.json updated")
    return True


seen_servers = load_seen()
meta = seen_servers.setdefault("_meta", {"fail_streak": 0, "alerted": False})

# Ignore "_meta" when checking if this is the very first run
server_keys = [k for k in seen_servers.keys() if k != "_meta"]
first_run = len(server_keys) == 0
now = int(time.time())

successful_fetches = 0
last_error = ""
maintenance_info = None
server_counts = {"eu_ft": 0, "eu_vet": 0, "ec_ft": 0, "ec_vet": 0}
public_endpoint_data = {}

for label, info in ENDPOINTS.items():
    try:
        resp = requests.get(info["url"], headers={"User-Agent": "Mozilla/5.0"}, timeout=10)
        resp.raise_for_status()
        res = resp.json()
        successful_fetches += 1

        if maintenance_info is None and isinstance(res.get("maintenance"), dict):
            maintenance_info = res["maintenance"]

        open_servers = res.get("servers", [])
        total_open = res.get("total", len(open_servers))
        if label == "EU (First-Timers)":
            server_counts["eu_ft"] = total_open
        elif label == "EU (Veterans)":
            server_counts["eu_vet"] = total_open
        elif label == "EC/NA (First-Timers)":
            server_counts["ec_ft"] = total_open
        elif label == "EC/NA (Veterans)":
            server_counts["ec_vet"] = total_open

        # Public export data (sorted for a stable, diff-friendly order)
        public_endpoint_data[info["key"]] = {
            "total": total_open,
            "servers": sorted(
                (build_public_server(s) for s in open_servers),
                key=lambda s: str(s.get("id")),
            ),
        }

        for srv in open_servers:
            srv_id = srv.get("id")
            unique_key = f"{label}-{srv_id}"
            current_occ = srv.get("occupancy")

            if unique_key not in seen_servers:
                msg_id = None
                if not first_run:
                    print(f"NEW SERVER: {unique_key} - {srv.get('name')}")
                    msg_id = send_alerts(label, info["region"], info["color"], srv)

                seen_servers[unique_key] = {
                    "first_seen": now,
                    "message_id": msg_id,
                    "last_occ": current_occ,
                }
            else:
                entry = seen_servers[unique_key]
                msg_id = entry.get("message_id")
                first_seen = entry.get("first_seen", 0)
                last_occ = entry.get("last_occ")

                if msg_id and (now - first_seen) <= UPDATE_WINDOW_SECONDS:
                    if current_occ != last_occ:
                        print(f"UPDATING POP: {unique_key} ({last_occ} -> {current_occ})")
                        update_discord_alert(msg_id, label, info["region"], info["color"], srv)
                        entry["last_occ"] = current_occ

    except Exception as e:
        last_error = str(e)
        print(f"Error fetching {label}: {e}")

# Maintenance / Game Update Detection
if maintenance_info is not None:
    is_maint = bool(maintenance_info.get("active", False))
    was_maint = bool(meta.get("maintenance_active", False))

    if is_maint and not was_maint:
        print("MAINTENANCE STARTED!")
        send_maintenance_alert(True, maintenance_info.get("notice"))
    elif not is_maint and was_maint:
        print("MAINTENANCE ENDED!")
        send_maintenance_alert(False)

    meta["maintenance_active"] = is_maint

# 3-Strike Watchdog Logic
if successful_fetches == 0:
    meta["fail_streak"] = meta.get("fail_streak", 0) + 1
    print(f"All endpoints failed. Strike {meta['fail_streak']}/3")
    if meta["fail_streak"] >= 3 and not meta.get("alerted", False):
        send_admin_push(
            "⚠️ ROB RUN Tracker Down (3 Strikes)",
            f"MetaForge API failed 3 minutes in a row.\nLast error: {last_error}",
            priority="urgent",
        )
        meta["alerted"] = True
else:
    if meta.get("alerted", False):
        send_admin_push(
            "✅ ROB RUN Tracker Recovered",
            "MetaForge API is back online and scanning normally.",
            priority="default",
        )
    meta["fail_streak"] = 0
    meta["alerted"] = False

# Public status.json export (only when at least one endpoint succeeded)
if successful_fetches > 0:
    try:
        write_public_status(public_endpoint_data, maintenance_info, now)
    except Exception as e:
        print(f"status.json export error: {e}")

update_status_board(meta, successful_fetches, maintenance_info, server_counts, now)
save_seen(seen_servers)

if str(os.environ.get("TEST_WATCHDOG", "")).strip().lower() == "true":
    print("Running watchdog test...")
    send_admin_push("Watchdog Test", "Your private NTFY_ADMIN alert is working!", priority="high")

print("Scan complete!")
