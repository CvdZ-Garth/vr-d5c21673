// The client website's vault: the project's files are stored encrypted (enc/<id>.<n>, listed in enc.json). This
// service worker answers the player's requests for them: it fetches the pieces, decrypts them with the key from the
// link (kept in this browser only, never sent anywhere), unzips them and hands them over as ordinary files.
// Only used on client websites (made by tools/client_site.py); the Mac's own server never registers it.
const scope = new URL(self.registration.scope).pathname;
let manifest = null, cryptoKey = null, keyText = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('message', (e) => { if (e.data && e.data.key) { cryptoKey = null; keyText = e.data.key; } });

function idbKey() {                                   // (the page saves the key here too, for when this worker restarts)
  return new Promise((resolve) => {
    const rq = indexedDB.open('avr-vault', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('k');
    rq.onsuccess = () => {
      const tx = rq.result.transaction('k', 'readonly').objectStore('k').get(scope);
      tx.onsuccess = () => resolve(tx.result || null); tx.onerror = () => resolve(null);
    };
    rq.onerror = () => resolve(null);
  });
}
async function getKey() {
  if (cryptoKey) return cryptoKey;
  const text = keyText || await idbKey();
  if (!text) throw new Error('no key');
  const raw = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - text.length % 4) % 4)), (c) => c.charCodeAt(0));
  cryptoKey = await crypto.subtle.importKey('raw', raw, 'AES-CTR', false, ['decrypt']);
  return cryptoKey;
}
async function getManifest() {
  if (!manifest) manifest = fetch(scope + 'enc.json', { cache: 'no-cache' }).then((r) => r.json()).catch((e) => { manifest = null; throw e; });
  return manifest;
}
const hex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || !url.pathname.startsWith(scope) || e.request.method !== 'GET') return;
  const rel = decodeURIComponent(url.pathname.slice(scope.length));
  if (!rel.startsWith('project/') && !rel.startsWith('assets/')) return;
  e.respondWith((async () => {
    const m = await getManifest();
    const f = m.files[rel];
    if (!f) return new Response('not found', { status: 404 });
    const parts = await Promise.all(Array.from({ length: f.parts }, (_, i) =>
      fetch(`${scope}enc/${f.id}.${i}`).then((r) => { if (!r.ok) throw new Error(`piece ${i}: ${r.status}`); return r.arrayBuffer(); })));
    const n = parts.reduce((s, p) => s + p.byteLength, 0), all = new Uint8Array(n);
    let at = 0; for (const p of parts) { all.set(new Uint8Array(p), at); at += p.byteLength; }
    const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter: hex(f.iv), length: 64 }, await getKey(), all);
    const body = f.gz ? new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip')) : plain;
    return new Response(body, { headers: { 'Content-Type': f.type, 'Content-Length': String(f.size) } });
  })().catch((err) => new Response('vault: ' + err.message, { status: 500 })));
});
