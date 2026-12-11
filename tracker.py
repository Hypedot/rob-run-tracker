import os
import json
import requests

# 1. MetaForge API URLs
BASE = "https://metaforge.app/api/rob-run/servers"
ENDPOINTS = {
    "EU (First-Timers)": {"url": BASE + "?region=eu&type=first-timers", "region": "EU", "color": 3447003},
    "EU (Veterans)": {"url": BASE + "?region=eu&type=veterans", "region": "EU", "color": 3447003},
    "EC/NA (First-Timers)": {"url": BASE + "?region=na&type=first-timers", "region": "EC", "color": 15158332},
    "EC/NA (Veterans)": {"url": BASE + "?region=na&type=veterans", "region": "EC", "color": 15158332},
}

# 2. Discord Webhook (from GitHub Secrets), Role IDs & Split ntfy Topics
DISCORD_WEBHOOK = os.environ.get("DISCORD_WEBHOOK")
DISCORD_ROLES = {
    "EU": "1580738017792884888",
    "EC": "1580738314632175738",
}

NTFY_ALL = "https://ntfy.sh/robrun4223"
NTFY_REGIONS = {
    "EU": "https://ntfy.sh/robrun4223-eu",
    "EC": "https://ntfy.sh/robrun4223-ec",
}

STATE_FILE = "seen.json"

def load_seen():
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE, "r") as f:
            return set(json.load(f))
    return set()

def save_seen(seen_set):
    with open(STATE_FILE, "w") as f:
        json.dump(list(seen_set), f)

def send_alerts(label, region_code, color, srv):
    srv_id = srv.get("id")
    srv_name = srv.get("name", f"ID-{srv_id}")
    occ_map = {0: "🟢 Empty", 1: "🟡 Low / Medium", 2: "🔴 High"}
    occupancy = occ_map.get(srv.get("occupancy"), "Unknown")
    start_ms = srv.get("startTs")

    wipe_text = "7 Days"
    if start_ms:
        wipe_unix = int(start_ms // 1000) + (7 * 24 * 60 * 60)
        wipe_text = f"<t:{wipe_unix}:R>"

    # 1. Discord Role Ping + Rich Embed
    if DISCORD_WEBHOOK:
        role_id = DISCORD_ROLES.get(region_code, "")
        ping_text = f"<@&{role_id}>" if role_id and role_id.isdigit() else ""

        embed = {
            "title": f"🚨 New ROB RUN Server Open — {srv_name}",
            "color": color,
            "fields": [
                {"name": "Region & Mode", "value": label, "inline": True},
                {"name": "Server ID", "value": f"`{srv_id}`", "inline": True},
                {"name": "Occupancy", "value": f"{occupancy}", "inline": True},
                {"name": "Federal Raid (Wipe)", "value": wipe_text, "inline": True},
            ],
            "footer": {"text": "ROB RUN Live Server Tracker"},
        }
        try:
            requests.post(
                DISCORD_WEBHOOK,
                json={"content": ping_text, "embeds": [embed]},
                timeout=10,
            )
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

seen_servers = load_seen()
first_run = len(seen_servers) == 0

for label, info in ENDPOINTS.items():
    try:
        res = requests.get(info["url"], headers={"User-Agent": "Mozilla/5.0"}, timeout=10).json()
        open_servers = res.get("servers", [])

        for srv in open_servers:
            srv_id = srv.get("id")
            unique_key = f"{label}-{srv_id}"

            if unique_key not in seen_servers:
                seen_servers.add(unique_key)
                if not first_run:
                    print(f"NEW SERVER: {unique_key} - {srv.get('name')}")
                    send_alerts(label, info["region"], info["color"], srv)

    except Exception as e:
        print(f"Error fetching {label}: {e}")

save_seen(seen_servers)
print("Scan complete!")
