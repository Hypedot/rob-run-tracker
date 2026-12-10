import time
import requests

# 1. MetaForge API URLs (Make sure the full path /api/rob-run/servers is there)
BASE = "https://metaforge.app/api/rob-run/servers"
ENDPOINTS = {
    "EU (First-Timers)": BASE + "?region=eu&type=first-timers",
    "EU (Veterans)": BASE + "?region=eu&type=veterans",
    "EC/NA (First-Timers)": BASE + "?region=na&type=first-timers",
    "EC/NA (Veterans)": BASE + "?region=na&type=veterans",
}

# 2. Your Discord Webhook URL
DISCORD_WEBHOOK = "https://discord.com/api/webhooks/1580714158880718878/UOZzUZRjcHEW3Dt_cYec2RcUv5esv7ttuFZs3ZN1mpmExVXA72v-qoaAYN5rrru244vB"

# 3. Your ntfy phone topic URL (Change robrun9921 to the name you picked in Step 1)
NTFY_TOPIC = "https://ntfy.sh/robrun4223"

seen_servers = set()
first_run = True

def send_alerts(region, srv_name, srv_id, srv_type):
    msg = f"🚨 New ROB RUN Server Open!\nRegion: **{region}** ({srv_type})\nServer: **{srv_name}** (ID: `{srv_id}`)"
    
    try:
        requests.post(DISCORD_WEBHOOK, json={"content": msg}, timeout=10)
    except Exception as e:
        print(f"Discord error: {e}")

    try:
        requests.post(
            NTFY_TOPIC,
            data=f"[{region}] {srv_name} (ID: {srv_id}) is now UP!".encode("utf-8"),
            headers={"Title": "ROB RUN Server Up!", "Priority": "high"},
            timeout=10,
        )
    except Exception as e:
        print(f"ntfy error: {e}")

print("Starting ROB RUN Server Tracker...")
send_alerts("TEST", "Connection Check", "0000", "test")

while True:
    for region_label, url in ENDPOINTS.items():
        try:
            res = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=10).json()
            srv_type = res.get("type", "standard")
            open_servers = res.get("servers", [])

            for srv in open_servers:
                srv_id = srv.get("id")
                srv_name = srv.get("name", f"ID-{srv_id}")
                unique_key = f"{region_label}-{srv_id}"

                if unique_key not in seen_servers:
                    seen_servers.add(unique_key)
                    if not first_run:
                        print(f"NEW SERVER: {unique_key} - {srv_name}")
                        send_alerts(region_label, srv_name, srv_id, srv_type)

        except Exception as e:
            print(f"Error fetching {region_label}: {e}")

    first_run = False
    time.sleep(30)