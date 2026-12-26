// アプリの画面を端末に保存して、電波が弱くても開けるようにします。
// 在庫データ自体は Firebase が端末に保存・同期します。
const CACHE = "zaiko-v31-11";
const SHELL = ["./", "index.html", "help.html", "firebase-config.js", "manifest.webmanifest", "icon.svg", "icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// 自分のサイトのファイルは「まずネット、だめなら保存済み」で返す（更新がすぐ届くように）
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    // cache: "no-cache" … ブラウザに残った古いファイル（GitHub Pages は最大10分残す）を使わず、毎回サーバーに新しいか確かめる
    fetch(e.request, { cache: "no-cache" })
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("./")))
  );
});

// 予定の通知：GitHub の自動実行（tools/notify）から届いたら、通知を出す
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "みんなの在庫帳", {
    body: d.body || "", tag: d.tag || "zaiko", icon: "icon-192.png", badge: "icon-192.png",
  }));
});
// 通知を押したら、アプリを開く（開いていれば前に出す）
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL("./", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((ws) => {
    const w = ws.find((c) => c.url.startsWith(url));
    return w ? w.focus() : self.clients.openWindow(url);
  }));
});
