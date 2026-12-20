/* Vocab Tiles Lab — sw.js v2  (แก้ไฟล์ใดก็ตาม ให้เปลี่ยนเลขเวอร์ชันนี้) */
const CACHE = 'vtl-v2';
const ASSETS = ['./', './index.html', './style.css', './app.js', './manifest.json', './icon-512.png'];
const SCOPE_PATH = new URL('./', self.location).pathname;

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      // ลบเฉพาะ cache ของแอปนี้ (github.io ใช้ origin ร่วมกับ repo อื่น)
      .then(keys => Promise.all(keys.filter(k => k.startsWith('vtl-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE_PATH)) return; // ปล่อย API ของ Google ผ่าน
  e.respondWith(networkFirst(req));
});

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const key = new URL(req.url); key.search = '';
  try {
    const res = await Promise.race([fetch(new Request(req.url, { cache: 'no-cache' })), timeout(6000)]);
    if (res.ok && res.type === 'basic') cache.put(key.href, res.clone());   // ไม่เก็บ 404/opaque
    return res;
  } catch {
    const hit = await cache.match(key.href);
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    return Response.error();
  }
}
