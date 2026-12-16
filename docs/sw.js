// Minimal service worker: makes the tracker installable as an app.
// Live data is NEVER cached (always network). Only when the device is offline does the
// app show a small "you're offline" page instead of the browser's error screen.
const OFFLINE_HTML = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Offline — ROB RUN Tracker</title>
<body style="margin:0;display:grid;place-items:center;height:100vh;background:#06080d;color:#e6edf3;font-family:system-ui,sans-serif;text-align:center">
<div><div style="font-size:42px">📡</div><h2>You're offline</h2><p style="color:#8b949e">The tracker needs a connection for live servers.<br>It will reload when you're back online.</p></div>
<script>addEventListener("online",()=>location.reload())</script>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.mode !== "navigate") return; // everything else goes straight to the network
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } })));
});
