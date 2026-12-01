const PUBLIC_CACHE = "vh-public-shell-v1";
const OFFLINE_URL = "/offline.html";
const PUBLIC_SHELL = [
  OFFLINE_URL,
  "/manifest.webmanifest",
  "/icons/house.svg",
  "/icons/icon-192-v2.png",
  "/icons/icon-512-v2.png",
  "/icons/icon-maskable-512-v2.png",
  "/icons/apple-touch-icon-v2.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try {
      // Earlier versions stored every deployed JS bundle here. The browser's HTTP cache
      // already handles immutable build files and evicts them when space is needed.
      const names = await caches.keys();
      await Promise.all(names.filter(name => name.startsWith("vh-public-shell-") && name !== PUBLIC_CACHE)
        .map(name => caches.delete(name)));
      const cache = await caches.open(PUBLIC_CACHE);
      for (const request of await cache.keys()) {
        const url = new URL(request.url);
        if (url.origin !== self.location.origin || url.search || !PUBLIC_SHELL.includes(url.pathname)) {
          await cache.delete(request);
        }
      }
      // addAll is atomic. An interrupted update keeps the existing offline page and icons.
      await cache.addAll(PUBLIC_SHELL);
    } catch {
      // The app can still start online, and the text fallback works without Cache Storage.
    }
    await self.clients.claim();
  })());
});

async function readShell(request) {
  try {
    const cache = await caches.open(PUBLIC_CACHE);
    return await cache.match(request);
  } catch {
    return undefined;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => {
      const offline = await readShell(OFFLINE_URL);
      return offline ?? new Response("Connection required. Reconnect to the home server and try again.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }));
    return;
  }

  if (url.search || !PUBLIC_SHELL.includes(url.pathname)) return;
  event.respondWith(readShell(request).then(cached => cached ?? fetch(request)));
});
