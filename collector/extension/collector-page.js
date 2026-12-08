// Drives the shared collector core (collector.js, loaded by
// collector.html) across ALL sources and renders progress into the
// page. Running from this extension page is what makes the
// cross-origin dealer-site fetches work: the manifest's
// host_permissions cover the dealer domains (the lewiscars.com /
// lewiscdjr.com group portals are the active sources since
// 2026-12-08) and the push endpoint, so no CORS wall and no Akamai
// block (the requests ride the browser's own network identity).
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
      if (evt.ok) {
        line('  pushed batch ' + evt.batch + '/' + evt.batches + ' (' + evt.count + ' vehicles) ✓');
        if (evt.rejected && evt.rejected.length) {
          var firstPushRejection = evt.rejected[0];
          line('  ' + evt.rejected.length + ' rejected (first: ' + (firstPushRejection.vin || 'unknown VIN') + ' — ' + firstPushRejection.error + ')', 'warn');
        }
      } else line('  BATCH ' + evt.batch + '/' + evt.batches + ' FAILED (' + evt.error + ') — ' + evt.count + ' vehicles NOT pushed', 'err');
    } else if (evt.type === 'source-done') {
      var e = evt.entry;
      if (e.error) line('  stopped early: ' + e.error, 'warn');
      var rejectedNote = '';
      if (e.rejected && e.rejected.length) {
        var firstRejection = e.rejected[0];
        rejectedNote = ' — ' + e.rejected.length + ' rejected (first: ' + (firstRejection.vin || 'unknown VIN') + ' — ' + firstRejection.error + ')';
      }
      line('  collected ' + e.collected + ', pushed ' + e.pushed + rejectedNote + (e.failures.length ? ' — ' + e.failures.length + ' batch(es) failed' : ''), e.failures.length || (e.rejected && e.rejected.length) ? 'err' : 'ok');
      if (e.stores) {
        var storeParts = Object.keys(e.stores).sort().map(function (k) { return k + ': ' + e.stores[k]; });
        if (storeParts.length) line('  stores collected — ' + storeParts.join(' · '));
      }
    }
  }
  window.addEventListener('DOMContentLoaded', async function () {
    logEl.textContent = '';
    try {
      var summary = await window.NWACollector.runSources(window.NWACollector.ALL_SOURCES, progress);
      if (summary.failures.length || (summary.rejected && summary.rejected.length)) {
        line('DONE WITH ERRORS — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + (summary.totalRejected ? ', ' + summary.totalRejected + ' rejected' : '') + '. See the lines above for details.', 'err');
      } else {
        line('DONE — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + ' vehicles to nwacarguy.com ✓', 'ok');
      }
    } catch (e) {
      line('ERROR: ' + (e && e.message || e), 'err');
    }
  });
})();
