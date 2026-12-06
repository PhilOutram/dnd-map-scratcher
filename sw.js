// Service worker: installability, not aggressive offline.
//
// Deliberately NETWORK-FIRST. A cache-first worker is the classic trap here: it keeps
// serving yesterday's bundle, so an edit appears to do nothing and you go hunting for a
// bug in code that is already fixed. This app needs the network anyway (the signalling
// broker introduces the peers), so there is nothing to gain by preferring the cache.
//
// Bump CACHE_VERSION in step with version.js whenever the shell files change.
const CACHE_VERSION = "v0.02";
const CACHE = `dnd-map-scratcher-${CACHE_VERSION}`;

const SHELL = [
  ".",
  "index.html",
  "styles.css",
  "app.js",
  "fog.js",
  "mapimg.js",
  "net.js",
  "version.js",
  "manifest.webmanifest",
  "icon.svg",
  "icon-maskable.svg",
];

// Third-party, pinned. Cached opportunistically: a failure here must not fail install.
const VENDOR = [
  "https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js",
  "https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL);
      await Promise.all(
        VENDOR.map((url) =>
          cache.add(new Request(url, { mode: "no-cors" })).catch(() => undefined)
        )
      );
      self.skipWaiting();
    })()
  );
});

// Delete only this app's older caches. Every app on philoutram.github.io shares one
// origin and so one set of caches, and deleting the others would break their offline
// copies.
const isOldCache = (name) => name.startsWith("dnd-map-scratcher-v") && name !== CACHE;
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter(isOldCache).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  event.respondWith(
    (async () => {
      try {
        const response = await fetch(request);
        // Keep the cache warm so the app still opens with no connection.
        if (response && (response.ok || response.type === "opaque")) {
          const cache = await caches.open(CACHE);
          cache.put(request, response.clone()).catch(() => undefined);
        }
        return response;
      } catch {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === "navigate") {
          const shell = await caches.match("index.html");
          if (shell) return shell;
        }
        throw new Error("Offline and not cached.");
      }
    })()
  );
});
