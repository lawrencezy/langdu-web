/* 朗读 · 离线壳：把页面缓存起来，没网也能打开。
 * 页面本身：先上网取最新的，取不到再用缓存。
 * tts/（离线声音的程序，约 10 MB）：先用缓存，没有才下载——同一个版本不会变；换版本时连同这里的名字一起换。
 * voices/（声音文件）不经过这里：后台线程自己存、自己对校验（tts/worker.js）。/api/ 下的语音接口一律不缓存。 */
const VERSION = '0.3.0';
const CACHE = 'langdu-' + VERSION;
const SHELL = ['./', 'index.html', 'style.css', 'text.js', 'engine.js', 'app.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('langdu-') && k !== CACHE && !k.startsWith('langdu-voice')).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin || u.pathname.includes('/api/') || u.pathname.includes('/voices/')) return;
  if (u.pathname.includes('/tts/')) {
    e.respondWith(caches.open(CACHE).then((c) => c.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((r) => {
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }))));
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./'))),
  );
});
