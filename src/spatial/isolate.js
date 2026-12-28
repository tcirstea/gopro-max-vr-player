/* Scope is this lab directory, not the main player. No caching or uploads. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  // Do not add isolation headers to unrelated pages.
  if (request.mode === 'navigate' && !request.url.startsWith(self.registration.scope)) return;
  event.respondWith((async () => {
    const response = await fetch(request);
    if (response.type === 'opaque' || response.type === 'opaqueredirect') return response;
    // The Response constructor rejects these statuses with a body stream;
    // passing them through beats failing the load to add headers.
    if (response.status === 204 || response.status === 205 || response.status === 304) return response;
    const headers = new Headers(response.headers);
    headers.set('Cross-Origin-Embedder-Policy','require-corp');
    headers.set('Cross-Origin-Opener-Policy','same-origin');
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  })());
});
