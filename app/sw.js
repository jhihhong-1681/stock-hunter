// 離線備援：一律先上網抓最新的（資料每天更新），抓不到才用上次存下的版本。
// 研究監控日誌、交易紀錄走 Apps Script（script.google.com），不經過這裡、也不會被存下來。
const CACHE = "sh-app-v1";
self.addEventListener("install", (e) => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        const key = url.origin + url.pathname;        // 去掉 ?v= 版本參數，同一個檔只存一份
        caches.open(CACHE).then((c) => c.put(key, copy));
      }
      return res;
    }).catch(() => caches.match(url.origin + url.pathname).then((r) => r || Response.error()))
  );
});
