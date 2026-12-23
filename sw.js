// Adds the cross-origin isolation headers to this site's own pages and scripts (see coi.js).
// Requests to other sites (CDNs, model files) pass through untouched; they are CORS requests.
// Every file is checked with the server before it is used (a 304 when it hasn't changed), and each
// release loads its files under addresses of its own (see the loader in index.html).
// Pages of the release before this one asked for their files under v/<release>/: those addresses are
// still mapped to the real files, for a page of that release that is still open.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const SCOPE = new URL(self.registration.scope).pathname;
const VERSIONED = new RegExp('^' + SCOPE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'v/[\\w.-]+/(.*)$');

function isolated(res) {
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  // a new Response has no address of its own, so a module's base address stays the one it was asked for
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function page(req) {
  const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
  // a page asked for without its last slash: the address has to change too, or its links break
  if (res.redirected) return Response.redirect(res.url, 302);
  return isolated(res);
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  if (req.mode === 'navigate') { e.respondWith(page(req).catch(() => fetch(req))); return; }
  const m = url.pathname.match(VERSIONED);
  const real = m
    ? fetch(new URL(SCOPE + m[1] + url.search, url), { cache: 'no-cache', credentials: 'same-origin' })
    : fetch(req, { cache: 'no-cache' });
  e.respondWith(real.then(res => (res.status === 0 || res.type === 'opaque' ? res : isolated(res))).catch(() => fetch(req)));
});
