// Drives the shared collector core (collector.js, loaded by
// collector.html) across ALL sources and renders progress into the
// page. Running from this extension page is what makes the
// cross-origin dealer-site fetches work: the manifest's
// host_permissions cover the dealer domains (the lewiscars.com /
// lewiscdjr.com group portals are the active sources since
// 2026-12-08) and the push endpoint, so no CORS wall and no Akamai
// block (the requests ride the browser's own network identity).
//
// v1.2.0 adds:
//   - a "Harvest photos" button running the core's gallery pass
//     (full photo sets from each thin vehicle's own page);
//   - the auto-run status panel (toggle + last/next run), backed
//     by chrome.storage — the background worker reads the same
//     keys when its alarm/startup checks fire;
//   - auto-run mode: when the background worker opens this page
//     with ?autorun=1, the page runs collect + gallery top-up
//     hands-free, records the run, and closes its own tab. A page
//     opened any other way NEVER closes itself.
//
// v1.2.2 adds the cross-run overlap lock: every run start (button
// click, open-and-collect, auto-run) first acquires the core's
// run lock (chrome.storage: nwaRunLock) and heartbeats it while
// working; a start that finds a live run is refused with a clear
// message instead of running a duplicate alongside it.
(function () {
  var NWA = window.NWACollector;
  var logEl = document.getElementById('log');
  var collectBtn = document.getElementById('collectBtn');
  var harvestBtn = document.getElementById('harvestBtn');
  var autoRunToggle = document.getElementById('autoRunToggle');
  var lastRunEl = document.getElementById('lastRun');
  var lastSummaryEl = document.getElementById('lastSummary');
  var nextRunEl = document.getElementById('nextRun');

  var params = new URLSearchParams(location.search);
  var isAutoRun = params.get('autorun') === '1';
  var busy = false;
  var lastVehicles = null; // rows from this page's most recent collect

  function line(msg, cls) {
    var div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = msg;
    logEl.appendChild(div);
  }

  /* ---------------- progress rendering ---------------- */
  function progress(evt) {
    beatLock(); // progress means the run is alive — keep the lock fresh
    if (evt.type === 'source-start') {
      line('— ' + (evt.source.label || evt.source.site + ' ' + evt.source.condition) + ' —');
    } else if (evt.type === 'page') {
      line(evt.source.site + ' ' + evt.source.condition + ': page ' + evt.page + '/' + evt.pages + ' — ' + evt.count + ' vehicles so far');
    } else if (evt.type === 'api-status') {
      var a = evt.api || {};
      line('  inventory via: ' + (a.mode || 'unknown') + (a.totalCount != null ? ' — ' + a.totalCount + ' vehicles listed' : '') + (a.note ? ' — ' + a.note : ''), a.mode === 'ddc' ? 'ok' : 'warn');
    } else if (evt.type === 'photo-guard') {
      var g = evt.guard || {};
      if (g.droppedUrls) line('  photo guard: dropped ' + g.droppedUrls + ' shared graphic URL(s) from ' + g.affectedVehicles + ' vehicle(s)', 'warn');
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
    } else if (evt.type === 'gallery-queue-scan') {
      line('  shared queue: ' + evt.thinTotal + ' thin vehicle(s) in the database, ' + evt.claimable + ' unclaimed, ' + evt.activeWorkers + '/' + evt.maxWorkers + ' gallery worker(s) already active');
    } else if (evt.type === 'gallery-queue-claim') {
      line('  claimed chunk ' + evt.chunk + ' — ' + evt.count + ' vehicle(s): ' + evt.stocks.join(', '), 'ok');
    } else if (evt.type === 'gallery-queue-chunk-done') {
      line('  chunk ' + evt.chunk + ' done — filled ' + evt.filled + ', kept stored ' + evt.keptStored + ', failed ' + evt.failed + ' (' + evt.filledTotal + ' filled by this instance so far)', evt.failed ? 'warn' : 'ok');
    } else if (evt.type === 'gallery-queue-empty') {
      line(evt.reason === 'workers_full'
        ? '  shared queue already has the maximum gallery workers active — this instance will not add more load'
        : '  no unclaimed thin vehicles remain for this instance', 'warn');
    } else if (evt.type === 'gallery-vehicle') {
      var v = evt.vehicle;
      line('  photos ' + evt.done + '/' + evt.total + ' — stock ' + (v.stock_number || '?') + ': ' + (evt.improved ? 'gallery filled (' + evt.harvested + ' photos found)' : 'kept stored photos (' + evt.stored + ')'), evt.improved ? 'ok' : '');
    } else if (evt.type === 'gallery-fail') {
      line('  photo page FAILED — stock ' + (evt.vehicle.stock_number || '?') + ': ' + evt.error, 'warn');
    } else if (evt.type === 'gallery-flush') {
      line('  banked — ' + evt.updates + ' galleries written to the site (' + evt.banked + ' so far)', 'ok');
    } else if (evt.type === 'gallery-done') {
      var s = evt.summary;
      line('GALLERY DONE — visited ' + s.visited + ', galleries filled ' + s.filled + ', kept stored ' + s.keptStored + ', failed ' + s.failures.length + (s.stoppedEarly ? ' — STOPPED EARLY after repeated page failures' : '') + (s.medianPhotosAfter != null ? ' — median photos per vehicle now ' + s.medianPhotosAfter : ''), s.failures.length || s.stoppedEarly ? 'warn' : 'ok');
      if (s.failures.length) {
        line('  failed stock numbers: ' + s.failures.map(function (f) { return f.stock_number || f.vin; }).join(', '), 'warn');
      }
    }
  }

  /* ---------------- storage / status panel ---------------- */
  function storageGet(keys) {
    return new Promise(function (resolve) {
      if (typeof chrome === 'undefined' || !chrome.storage) { resolve({}); return; }
      chrome.storage.local.get(keys, resolve);
    });
  }
  function storageSet(obj) {
    return new Promise(function (resolve) {
      if (typeof chrome === 'undefined' || !chrome.storage) { resolve(); return; }
      chrome.storage.local.set(obj, resolve);
    });
  }
  function fmtTime(ms) {
    if (!ms) return 'never';
    try { return new Date(ms).toLocaleString(); } catch (e) { return String(ms); }
  }
  async function renderStatus() {
    var saved = await storageGet(['nwaAutoRunEnabled', 'nwaLastRunAt', 'nwaLastSuccessAt', 'nwaLastRunSummary']);
    autoRunToggle.checked = !!saved.nwaAutoRunEnabled;
    lastRunEl.textContent = fmtTime(saved.nwaLastRunAt);
    lastSummaryEl.textContent = saved.nwaLastRunSummary || '—';
    if (!saved.nwaAutoRunEnabled) {
      nextRunEl.textContent = 'automatic runs are off';
    } else if (saved.nwaLastSuccessAt) {
      nextRunEl.textContent = 'about ' + fmtTime(saved.nwaLastSuccessAt + 3 * 60 * 60 * 1000) + ' (while Chrome is open; sooner if a catch-up is due)';
    } else {
      nextRunEl.textContent = 'on the next Chrome start (catch-up), then about once a day';
    }
  }
  async function recordRun(summaryText, success) {
    var now = Date.now();
    var obj = { nwaLastRunAt: now, nwaLastRunSummary: summaryText };
    if (success) obj.nwaLastSuccessAt = now;
    await storageSet(obj);
    renderStatus();
  }

  /* ---------------- VDP fetching for the gallery pass ----------------
     Primary: a background tab (the page renders fully, so the
     extraction sees exactly what a person on the page would see —
     the June extension's proven vantage). Fallback: a plain fetch
     of the page HTML (host permissions make it same-identity; the
     JSON-LD gallery data is server-rendered, so this still works
     when tab scripting is unavailable). */
  function fetchVdpHtmlViaTab(url) {
    return new Promise(function (resolve, reject) {
      if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.scripting) {
        reject(new Error('tab scripting unavailable'));
        return;
      }
      chrome.tabs.create({ url: url, active: false }, function (tab) {
        if (chrome.runtime.lastError || !tab) {
          reject(new Error('could not open a background tab' + (chrome.runtime.lastError ? ': ' + chrome.runtime.lastError.message : '')));
          return;
        }
        var tabId = tab.id;
        var finished = false;
        var timer = setTimeout(function () { finish(null, new Error('page load timed out (45s)')); }, 45000);
        function finish(html, err) {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          try { chrome.tabs.remove(tabId, function () { void chrome.runtime.lastError; }); } catch (e) { /* tab already gone */ }
          if (err) reject(err); else resolve(html);
        }
        function listener(id, info) {
          if (id !== tabId || info.status !== 'complete') return;
          chrome.scripting.executeScript(
            { target: { tabId: tabId }, func: function () { return document.documentElement.outerHTML; } },
            function (results) {
              if (chrome.runtime.lastError) { finish(null, new Error(chrome.runtime.lastError.message)); return; }
              var html = results && results[0] && results[0].result;
              if (html) finish(html); else finish(null, new Error('page returned no HTML'));
            }
          );
        }
        chrome.tabs.onUpdated.addListener(listener);
      });
    });
  }
  async function fetchVdpHtml(url) {
    try {
      return await fetchVdpHtmlViaTab(url);
    } catch (tabErr) {
      var res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' (tab route failed too: ' + (tabErr && tabErr.message || tabErr) + ')');
      return await res.text();
    }
  }

  /* ---------------- cross-run overlap lock (v1.2.2) ----------------
     The core owns the rules (NWACollector.acquireRunLock & friends);
     this is the storage glue. One lock per browser profile, shared
     by every collector tab and the background scheduler: whoever
     holds it is the only run allowed to work. */
  var runToken = null;
  var lockBeatTimer = null;
  var lastBeatAt = 0;

  function makeRunToken() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  // Refresh our heartbeat stamp (at most one storage write per
  // ~20s; called on progress events and on a 30s timer, so even a
  // throttled background tab beats well inside the 3-minute
  // staleness window).
  async function beatLock() {
    if (!runToken) return;
    var now = Date.now();
    if (now - lastBeatAt < 20000) return;
    lastBeatAt = now;
    var key = NWA.RUN_LOCK_KEY;
    var saved = await storageGet([key]);
    var next = NWA.refreshRunLock(saved[key] || null, runToken, now);
    if (next) { var obj = {}; obj[key] = next; await storageSet(obj); }
  }

  // Acquire the lock for a run of the given kind ('collect',
  // 'harvest', 'auto'). Returns true when this page may run. On
  // refusal it logs exactly why and returns false — the caller
  // must not start any work.
  async function beginRun(kind) {
    var key = NWA.RUN_LOCK_KEY;
    var saved = await storageGet([key]);
    var res = NWA.acquireRunLock(saved[key] || null, { token: makeRunToken(), kind: kind, now: Date.now() });
    if (!res.acquired) {
      var held = res.heldBy || {};
      line('Another run is already in progress — a ' + (held.kind || 'collector') + ' run started ' + fmtTime(held.startedAt) + ' and is still working. This start was refused so the two runs don\'t collide; wait for that run to finish, then try again.', 'err');
      return false;
    }
    if (res.tookOver) line('Taking over from a run that stopped without finishing (its heartbeat went stale) — starting fresh.', 'warn');
    runToken = res.lock.token;
    lastBeatAt = res.lock.heartbeatAt;
    var obj = {}; obj[key] = res.lock; await storageSet(obj);
    lockBeatTimer = setInterval(beatLock, 30000);
    return true;
  }

  // Release the lock — only if the stamp is still ours.
  async function endRun() {
    if (lockBeatTimer) { clearInterval(lockBeatTimer); lockBeatTimer = null; }
    if (!runToken) return;
    var key = NWA.RUN_LOCK_KEY;
    var saved = await storageGet([key]);
    if (NWA.releaseRunLock(saved[key] || null, runToken)) {
      var obj = {}; obj[key] = null; await storageSet(obj);
    }
    runToken = null;
  }

  /* ---------------- runs ---------------- */
  function setBusy(on) {
    busy = on;
    collectBtn.disabled = on;
    harvestBtn.disabled = on;
  }

  async function doCollect() {
    var summary = await NWA.runSources(NWA.ALL_SOURCES, progress, { keepVehicles: true });
    lastVehicles = summary.vehicles || null;
    delete summary.vehicles;
    if (summary.failures.length || (summary.rejected && summary.rejected.length)) {
      line('DONE WITH ERRORS — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + (summary.totalRejected ? ', ' + summary.totalRejected + ' rejected' : '') + '. See the lines above for details.', 'err');
    } else {
      line('DONE — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + ' vehicles to nwacarguy.com ✓', 'ok');
    }
    return summary;
  }

  async function doHarvest() {
    line('— Harvesting full photo galleries from the shared queue —');
    return NWA.runSharedGalleryQueue({ fetchVdpHtml: fetchVdpHtml }, progress);
  }

  function closeOwnTabSoon() {
    setTimeout(function () {
      try {
        chrome.tabs.getCurrent(function (tab) {
          if (tab) chrome.tabs.remove(tab.id);
        });
      } catch (e) { /* leave the tab open */ }
    }, 3000);
  }

  async function runAuto() {
    if (!await beginRun('auto')) {
      // Another run holds the lock — do not record anything (the
      // live run owns the status panel) and do not linger.
      closeOwnTabSoon();
      return;
    }
    setBusy(true);
    try {
      line('Automatic run (' + (params.get('trigger') || 'scheduled') + ') — collecting inventory…');
      var summary = await doCollect();
      line('Automatic run — topping up photo galleries…');
      var g = await doHarvest();
      var okRun = summary.totalPushed > 0 && !summary.failures.length;
      await recordRun(
        'auto: collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed +
        (g ? '; galleries filled ' + g.filled + ' of ' + g.targets + ' thin vehicles' : '; gallery top-up skipped'),
        okRun
      );
      line('Automatic run complete — this tab will close itself.', 'ok');
    } catch (e) {
      line('ERROR: ' + (e && e.message || e), 'err');
      await recordRun('auto: FAILED — ' + (e && e.message || e), false);
    } finally {
      setBusy(false);
      await endRun();
      closeOwnTabSoon();
    }
  }

  collectBtn.addEventListener('click', async function () {
    if (busy) return;
    logEl.textContent = '';
    if (!await beginRun('collect')) return;
    setBusy(true);
    try {
      var summary = await doCollect();
      await recordRun('manual collect: ' + summary.totalCollected + ' collected, ' + summary.totalPushed + ' pushed', summary.totalPushed > 0 && !summary.failures.length);
    } catch (e) {
      line('ERROR: ' + (e && e.message || e), 'err');
    } finally { setBusy(false); await endRun(); }
  });

  harvestBtn.addEventListener('click', async function () {
    if (busy) return;
    // No local run lock: inventory remains single-runner, while the
    // server queue safely coordinates 2-3 gallery instances.
    setBusy(true);
    try {
      var g = await doHarvest();
      if (g) await recordRun('manual harvest: ' + g.filled + ' galleries filled, ' + g.failures.length + ' failed', g.filled > 0 || !g.failures.length);
    } catch (e) {
      line('ERROR: ' + (e && e.message || e), 'err');
    } finally { setBusy(false); }
  });

  autoRunToggle.addEventListener('change', async function () {
    await storageSet({ nwaAutoRunEnabled: !!autoRunToggle.checked });
    line(autoRunToggle.checked
      ? 'Automatic runs ENABLED on this computer. While Chrome is open it will collect about once a day and top up galleries.'
      : 'Automatic runs turned OFF on this computer.', 'warn');
    renderStatus();
  });

  window.addEventListener('DOMContentLoaded', async function () {
    logEl.textContent = '';
    renderStatus();
    if (isAutoRun) { runAuto(); return; }
    // Manual open: exactly the v1 behavior — collect on load,
    // unless another tab's run already holds the lock (v1.2.2).
    if (!await beginRun('collect')) return;
    setBusy(true);
    try {
      var summary = await doCollect();
      await recordRun('manual collect: ' + summary.totalCollected + ' collected, ' + summary.totalPushed + ' pushed', summary.totalPushed > 0 && !summary.failures.length);
    } catch (e) {
      line('ERROR: ' + (e && e.message || e), 'err');
    } finally { setBusy(false); await endRun(); }
  });
})();
