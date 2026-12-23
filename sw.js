// Adds the cross-origin isolation headers to this site's own pages and scripts (see coi.js), and
// makes sure a page never runs with scripts from an earlier release.
// Requests to other sites (CDNs, model files) pass through untouched; they are CORS requests.
//
// Releases: browsers keep a script in memory, and GitHub Pages lets them (and its own servers) keep
// each file for 10 minutes. So right after a release a page could run the new page with an old
// script. Each release gets its own addresses instead: the page is served with its scripts and
// styles under v/<release>/ (the release is the page's own Last-Modified date, which GitHub Pages
// sets to the time of the deploy), and those addresses are mapped back to the real files here. Their
// imports are relative, so the whole page gets the release's addresses. Workers start from the plain
// addresses (see plainURL in js/app.js and js/ffmpeg.js), so they work with or without this worker.
// Every file is also checked with the server before it is used (a 304 when it hasn't changed).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const SCOPE = new URL(self.registration.scope).pathname;
const VERSIONED = new RegExp('^' + SCOPE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'v/[\\w.-]+/(.*)$');

function release(res) {
  const id = (res.headers.get('last-modified') || '') + (res.headers.get('etag') || '');
  if (!id) return '';
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

function isolated(res, body = res.body) {
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  if (typeof body === 'string') h.delete('content-length');
  // a new Response has no address of its own, so a module's base address stays the one it was asked for
  return new Response(body, { status: res.status, statusText: res.statusText, headers: h });
}

async function page(req) {
  const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
  // a page asked for without its last slash: the address has to change too, or its links break
  if (res.redirected) return Response.redirect(res.url, 302);
  const v = res.status === 200 && (res.headers.get('content-type') || '').includes('text/html') && release(res);
  if (!v) return isolated(res);
  const html = (await res.text()).replace(/(\s(?:src|href)=")((?:js|css|assets|vendor)\/)/g, `$1v/${v}/$2`);
  return isolated(res, html);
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
