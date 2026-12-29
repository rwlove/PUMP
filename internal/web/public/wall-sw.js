// PUMP wall view — service worker.
//
// Strategy:
//   - Pre-cache the shell (HTML/CSS/JS) on install so the kiosk can
//     boot the UI even if PUMP is briefly unreachable. The shell will
//     show "connecting…" until SSE re-establishes.
//   - Network-first for everything under /api/ — never serve stale
//     data, just fall back to cache for read-only GET if the network
//     is down.
//   - Cache-first for /fs/ (static JS/CSS/icons) and /clips/ (videos).
//
// Versioning: bump CACHE_NAME when the shell changes meaningfully so
// older caches get evicted on next activation.

// Bump on meaningful shell changes so the activate handler evicts the old
// cache. v4: the /wall/ HTML shell is now served network-first (below), so a
// stale shell can no longer be pinned on a long-lived kiosk — this bump also
// flushes any v3 cache still holding the pre-navbar shell.
// v5: wall.css/wall.js changed (calibration overlay no longer paints over the
// navbar; navbar height measured into --wall-navbar-h) — flush the v4 precache
// so the cache-first /fs/ handler stops serving the old shell assets.
// v6: the worker moved to /wall/sw.js, wall.js/wall.css gained the "Next up"
// panel, and dialog.js joined the shell.
// v7: wake/sleep/build_changed moved into wall-events.js (shared with /gym/).
const CACHE_NAME = "pump-wall-v7";
const SHELL = [
  "/wall/",
  "/fs/public/css/wall.css",
  "/fs/public/js/wall-events.js",
  "/fs/public/js/wall.js",
  "/fs/public/js/dialog.js",
  "/fs/public/favicon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // SSE streams must always go to network — caching them would be a
  // disaster (think: replaying yesterday's events forever).
  if (url.pathname.endsWith("/stream")) return;

  // Live camera snapshots: pure passthrough to the network. Each poll
  // carries a different ?t= cache-buster, so caching every response
  // would grow the cache unboundedly with effectively-duplicate images.
  if (url.pathname.includes("/cameras/") && url.pathname.endsWith("/snapshot")) return;

  // /api/: network-first, fall back to cache only for safe reads.
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(
      fetch(req).then((resp) => {
        if (resp.ok && req.method === "GET") {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return resp;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // The /wall/ HTML shell: network-first so server-side changes (e.g. the
  // shared navbar) always appear when online, falling back to cache only for
  // offline boot. Cache-first here pins a stale shell on a long-lived kiosk
  // that never re-navigates, so the background refresh never runs.
  if (req.mode === "navigate" || url.pathname === "/wall/") {
    event.respondWith(
      fetch(req).then((resp) => {
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put("/wall/", copy)).catch(() => {});
        }
        return resp;
      }).catch(() => caches.match(req).then((hit) => hit || caches.match("/wall/")))
    );
    return;
  }

  // /fs/, /clips/: cache-first, refresh in background.
  event.respondWith(
    caches.match(req).then((hit) => {
      const fetchPromise = fetch(req).then((resp) => {
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy).then(() => pruneOldVersions(c, req)))
            .catch(() => {});
        }
        return resp;
        // Offline with no exact hit: pages link assets with a ?v= content
        // hash, so fall back to the precached bare-path copy of the file.
      }).catch(() => hit || caches.match(req, { ignoreSearch: true }));
      return hit || fetchPromise;
    })
  );
});

// pruneOldVersions drops cached copies of the same file under other ?v=
// content hashes once a new version is stored, so a kiosk that stays up for
// months keeps one copy per asset instead of one per release.
function pruneOldVersions(cache, req) {
  const url = new URL(req.url);
  if (!url.searchParams.has("v")) return Promise.resolve();
  return cache.keys().then((keys) => Promise.all(keys.map((k) => {
    const ku = new URL(k.url);
    return (ku.pathname === url.pathname && ku.search !== url.search) ? cache.delete(k) : null;
  })));
}
