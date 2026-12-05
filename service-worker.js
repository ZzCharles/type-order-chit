/* The Pass service worker
   Bump CACHE when you change index.html, or phones will keep serving the old copy.
   v3.11.88 (Pluto's roadmap Z18, 4 Dec 2026): The Pass always opens from its offline copy.
   - An update keeps the page and every script it names, fresh past the web cache, or changes nothing: the old worker
     and its copy stay, and the browser tries the update again at the next open.
   - A page opened waits at most 3 s for the network's whole page, then shows the copy.
   - Only a page shown is kept (Z18's check, 5 Dec): one that comes after the copy was shown, or The Pass's own update
     check's, never is. After a release such a page names scripts the copy doesn't hold (only the worker's own update
     fetches them), so with no signal it would open without them: no mic, no voice.
   - Only a 200 is ever kept. */
const CACHE = 'the-pass-v120';
const EXTRAS = ['./manifest.json', './icon-192.png'];   // kept if they come; never a reason to fail
const WAIT = 3000;                                       // how long a page opened waits for the network

// past the web cache (GitHub Pages sends max-age=600); only a 200 counts
function fresh(u){
  return fetch(u, { cache: 'reload' }).then(res => {
    if(res.status !== 200) throw new Error(u + ' answered ' + res.status);
    return res;
  });
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    // every file first, then the copy: one that doesn't come makes no copy at all, and the install fails
    const page = await fresh('./index.html');
    const html = await page.clone().text();
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(m => m[1])
      .filter(s => !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(s));   // the page's own (relative), so this site's
    const got = await Promise.all(scripts.map(fresh));
    const extras = await Promise.all(EXTRAS.map(u => fresh(u).catch(() => null)));
    const c = await caches.open(CACHE);
    await c.put('./index.html', page.clone());
    await c.put('./', page);
    await Promise.all(got.map((res, i) => c.put(scripts[i], res)));
    await Promise.all(extras.map((res, i) => res && c.put(EXTRAS[i], res)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if(req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache the Worker. A cached prep list is a wrong prep list.
  if(url.pathname.indexOf('/api/') === 0 || url.hostname.indexOf('workers.dev') > -1){
    e.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }

  // v3.11.88 (Z18): a page opened: the network's page if it comes within WAIT, else the kept copy
  if(req.mode === 'navigate'){
    e.respondWith(opened(e));
    return;
  }

  // Network-first for other asks of the page (The Pass's own update check), with no time limit, so updates land as
  // soon as they're online. v3.11.88 (Z18's check): its answer is handed back and never kept: a newer page that isn't
  // shown names scripts the copy doesn't hold (the worker's own update keeps a new page together with its scripts)
  if((req.headers.get('accept') || '').indexOf('text/html') > -1){
    e.respondWith(
      fetch(req)
        .catch(() => caches.match(req).then(r => r || caches.match('./index.html')))
    );
    return;
  }

  // Cache-first for everything else
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(res => {
      if(res.status === 200){ const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }   // v3.11.88: only a 200
      return res;
    }))
  );
});

// v3.11.88 (Z18): the network's whole page against a WAIT-long timer. Its 200, all of it come first: shown, and kept
// under its own address. It fails (also a drop partway through the page), answers something else, or the time runs out
// (also a weak signal that starts the page and then crawls): the kept copy (its own address, then ./index.html, then
// ./), and a network page that comes after it is never kept (Z18's check, 5 Dec: only a page shown is kept); no copy at
// all: the network's own answer, waited for as before, and kept if it's a 200.
function opened(e){
  const req = e.request;
  // a 200 counts once all of it has come (his word, 4 Dec: the plan's Questions back 1)
  const net = fetch(req).then(res => res.status !== 200 ? res : res.clone().arrayBuffer().then(() => res));
  // the page shown is kept, a 200 only (copied before it is handed on; waitUntil keeps the worker until it's written)
  const keep = res => {
    if(res.status === 200){ const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {})); }
    return res;
  };
  let timer;
  const late = new Promise(r => { timer = setTimeout(r, WAIT); });
  return Promise.race([net.catch(() => null), late]).then(first => {
    clearTimeout(timer);
    if(first && first.status === 200) return keep(first);
    return caches.match(req)
      .then(r => r || caches.match('./index.html'))
      .then(r => r || caches.match('./'))
      .then(r => r || net.then(keep));
  });
}
