// GitHub Pages can't send the COOP/COEP headers that unlock multi-threaded WebAssembly (about 2x
// faster speech recognition), so a tiny service worker adds them. First visit: register, then
// reload once. If anything fails the page still works, single-threaded.
(function () {
  if (window.crossOriginIsolated || !window.isSecureContext || !('serviceWorker' in navigator)) return;
  if (sessionStorage.getItem('te.coi') === 'tried') return;
  navigator.serviceWorker.register('sw.js').then(function (reg) {
    sessionStorage.setItem('te.coi', 'tried');
    function reload() { if (!window.crossOriginIsolated) location.reload(); }
    if (navigator.serviceWorker.controller) return reload();
    navigator.serviceWorker.addEventListener('controllerchange', reload);
    var sw = reg.installing || reg.waiting;
    if (sw) sw.addEventListener('statechange', function () { if (sw.state === 'activated' && navigator.serviceWorker.controller) reload(); });
  }).catch(function () { sessionStorage.setItem('te.coi', 'tried'); });
})();
