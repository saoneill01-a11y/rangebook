/* Copyright (C) 2026 Sean O'Neill. SPDX-License-Identifier: AGPL-3.0-or-later. See the LICENSE file. */
/* Range Book offline support: keeps the app itself and your target photos on the phone
   so the site opens with no signal. Your data is cached and queued by the page itself. */
/* v2 (1.7.2): reinstalled so it runs under the server's updated security policy, which lets it fetch the
   spreadsheet reader (chronograph .xlsx import) and fonts from their CDNs. */
const SHELL = "rb-shell-v1", PHOTOS = "rb-photos-v1", EXT = "rb-ext-v1";
const PRECACHE = ["/", "/manifest.webmanifest", "/icon-180.png", "/icon-192.png", "/icon-512.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => ![SHELL, PHOTOS, EXT].includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
/* From the network, or this device's copy when there's no signal. With a copy here the network gets SLOW ms to bring the whole
   file (not just start): a weak signal doesn't fail, it crawls, and the page used to wait for all of it (2.56.0). What arrives
   later is kept for next time; the page itself says when a newer version is ready. */
const SLOW = 1000;
const networkFirst = async (e, cacheName, key) => {
  const req = e.request, c = await caches.open(cacheName);
  // the page asks for the new version itself, however long that takes, before it says it's ready
  if (req.headers.get("X-RB-Fresh")) { const r = await fetch(req); if (r && r.ok) await c.put(new URL(req.url).pathname, r.clone()); return r; }
  const hit = await c.match(key || req, { ignoreSearch: true });
  if (!hit) { const r = await fetch(req); if (r && r.ok) c.put(key || req, r.clone()); return r; }
  const net = fetch(req).then(async (r) => {
    if (!r || !r.ok) return r;
    // the whole file has to be here before it's used: put() waits for its end
    try { await c.put(key || req, r.clone()); } catch (x) { await r.clone().arrayBuffer(); } // no room to keep it: still use it, if it all came
    return r;
  });
  e.waitUntil(net.then(() => {}, () => {}));
  let t;
  const first = await Promise.race([net.catch(() => null), new Promise((ok) => { t = setTimeout(() => ok(null), SLOW); })]);
  clearTimeout(t);
  return first || hit;
};
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (/^\/api\/photos\/[^/]+$/.test(url.pathname)) {
      // photo files never change, so serve the saved copy first
      e.respondWith(caches.open(PHOTOS).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const r = await fetch(req);
        if (r && r.ok) c.put(req, r.clone());
        return r;
      }));
      return;
    }
    if (url.pathname.startsWith("/api/") || url.pathname === "/healthz") return; // the page handles data itself
    if (req.mode === "navigate") { e.respondWith(networkFirst(e, SHELL, "/")); return; }
    e.respondWith(networkFirst(e, SHELL));
    return;
  }
  // fonts and the spreadsheet library from their CDNs
  if (/fonts\.(googleapis|gstatic)\.com$|cdnjs\.cloudflare\.com$/.test(url.hostname)) {
    e.respondWith(caches.open(EXT).then(async (c) => {
      const hit = await c.match(req);
      const net = fetch(req).then((r) => { if (r && (r.ok || r.type === "opaque")) c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }));
  }
});
