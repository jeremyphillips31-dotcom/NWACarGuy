// Drives the shared collector core (collector.js, loaded by
// collector.html) across ALL sources and renders progress into the
// page. Running from this extension page is what makes the
// cross-origin dealer-site fetches work: the manifest's
// host_permissions cover the three dealer domains and the push
// endpoint, so no CORS wall and no Akamai block (the requests ride
// the browser's own network identity).
(function () {
  var logEl = document.getElementById('log');
  function line(msg, cls) {
    var div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = msg;
    logEl.appendChild(div);
  }
  function progress(evt) {
    if (evt.type === 'source-start') {
      line('— ' + (evt.source.label || evt.source.site + ' ' + evt.source.condition) + ' —');
    } else if (evt.type === 'page') {
      line(evt.source.site + ' ' + evt.source.condition + ': page ' + evt.page + '/' + evt.pages + ' — ' + evt.count + ' vehicles so far');
    } else if (evt.type === 'api-status') {
      var a = evt.api || {};
      line('  inventory via: ' + (a.mode || 'unknown') + (a.totalCount != null ? ' — ' + a.totalCount + ' vehicles listed' : '') + (a.note ? ' — ' + a.note : ''), a.mode === 'ddc' ? 'ok' : 'warn');
    } else if (evt.type === 'push') {
      if (evt.ok) line('  pushed batch ' + evt.batch + '/' + evt.batches + ' (' + evt.count + ' vehicles) ✓');
      else line('  BATCH ' + evt.batch + '/' + evt.batches + ' FAILED (' + evt.error + ') — ' + evt.count + ' vehicles NOT pushed', 'err');
    } else if (evt.type === 'source-done') {
      var e = evt.entry;
      if (e.error) line('  stopped early: ' + e.error, 'warn');
      line('  collected ' + e.collected + ', pushed ' + e.pushed + (e.failures.length ? ' — ' + e.failures.length + ' batch(es) failed' : ''), e.failures.length ? 'err' : 'ok');
    }
  }
  window.addEventListener('DOMContentLoaded', async function () {
    logEl.textContent = '';
    try {
      var summary = await window.NWACollector.runSources(window.NWACollector.ALL_SOURCES, progress);
      if (summary.failures.length) {
        line('DONE WITH ERRORS — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + '. Some batches failed; see the red lines above.', 'err');
      } else {
        line('DONE — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + ' vehicles to nwacarguy.com ✓', 'ok');
      }
    } catch (e) {
      line('ERROR: ' + (e && e.message || e), 'err');
    }
  });
})();
