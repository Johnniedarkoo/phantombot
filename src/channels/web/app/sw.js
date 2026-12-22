/* App-shell service worker: lets the PWA launch from the home screen while
 * offline or on a flaky link. Network first for the shell, never touches the
 * API. Bump VERSION to force clients onto a new shell. */
const VERSION = "pb-web-7";
const SHELL = ["./", "app.js?v=6", "speech.js", "app.css", "vendor.js", "hljs.css", "icon.svg", "manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.includes("/api/") || url.pathname === "/development" || url.pathname.startsWith("/development/")) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        if (res.ok) caches.open(VERSION).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});

/* Web Push. Every push MUST show a notification: iOS revokes the
 * subscription after pushes that show nothing. */
self.addEventListener("push", (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : "" }; }
  const title = data.title || "PhantomBot";
  const options = {
    body: data.body || "",
    icon: "icon.svg",
    data: { url: data.url || "./" },
  };
  e.waitUntil(
    self.registration.showNotification(title, options).then(() =>
      self.clients.matchAll({ type: "window", includeUncontrolled: true })
        .then((list) => list.forEach((c) => c.postMessage({ type: "push" })))),
  );
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || "./", self.registration.scope).href;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.registration.scope) && "focus" in c) {
          c.postMessage({ type: "push" });
          return c.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
