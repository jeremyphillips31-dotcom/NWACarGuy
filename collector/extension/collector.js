/* =====================================================================
   NWA Car Guy — browser inventory collector
   =====================================================================
   Runs INSIDE a real Chrome browser on the Lewis Automotive dealer
   sites, where it can read the inventory data embedded in the pages
   (the schema.org JSON-LD block on every search-results page). The
   dealer sites block server-side fetching, so the collection happens
   here, in the page, and the finished vehicle rows are pushed to the
   nwacarguy.com importer:

       POST https://nwa-inventory-importer.jeremyphillips31.workers.dev/push

   The parsing/mapping logic below is a faithful port of parseCards /
   storeFor in repo/worker/src/index.js — same fields, same store
   attribution, same price sanity rules. If the worker's parser ever
   changes, change this one to match.

   Three ways to run it (all use this exact file — it is the single
   source of truth for the collector logic):
     1. Bookmarklet — loads this file into a dealer-site tab; it
        collects that site's inventory automatically (see INSTALL.md).
     2. Chrome extension (extension/) — bundles a copy of this file;
        one toolbar click collects ALL sources from a results page.
     3. Mac nightly runner (mac-runner/) — Playwright reads this file
        from disk, evaluates it in each dealer site's page, and calls
        NWACollector.runForCurrentHost().

   No dependencies. Plain JavaScript.
   ===================================================================== */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------
     CONFIG — the push endpoint and its shared secret. The secret is
     the Worker's IMPORT_SECRET; it gates the /push endpoint (the
     endpoint also accepts CORS calls from dealer-site pages, but
     nothing is accepted without this header).
     ------------------------------------------------------------------ */
  var IMPORT_SECRET = '7b703fb94e64d69ed749d6d119335004a407a301492c2075';
  var PUSH_URL = 'https://nwa-inventory-importer.jeremyphillips31.workers.dev/push';

  var PAGE_SIZE = 24;            // vehicles per SRP page (matches worker)
  var MAX_PAGES_PER_SOURCE = 60; // safety stop (matches worker)
  var BATCH_SIZE = 100;          // rows per /push POST

  // Sources per host — mirrors SOURCES in worker/src/index.js.
  // feed drives store attribution in storeFor().
  var SOURCES_BY_HOST = {
    'www.springdale-ford.com': [
      { site: 'www.springdale-ford.com', condition: 'new', feed: 'shared', label: 'Springdale-area new (Springdale Ford + Lewis Ford Fayetteville + CDJR used feed)' },
      { site: 'www.springdale-ford.com', condition: 'used', feed: 'shared', label: 'Springdale-area used' }
    ],
    'www.lewischryslerdodge.com': [
      { site: 'www.lewischryslerdodge.com', condition: 'new', feed: 'cdjr', label: 'Lewis Chrysler Dodge Jeep Ram new' }
    ],
    'www.lewisfarmington.com': [
      { site: 'www.lewisfarmington.com', condition: 'new', feed: 'farmington', label: 'Lewis Automotive Farmington new' }
    ]
  };
  var ALL_SOURCES = [
    SOURCES_BY_HOST['www.springdale-ford.com'][0],
    SOURCES_BY_HOST['www.springdale-ford.com'][1],
    SOURCES_BY_HOST['www.lewischryslerdodge.com'][0],
    SOURCES_BY_HOST['www.lewisfarmington.com'][0]
  ];

  /* ------------------------------------------------------------------
     Ported from worker/src/index.js — store attribution
     ------------------------------------------------------------------ */
  var CDJR_MAKES = ['chrysler', 'dodge', 'jeep', 'ram'];

  var STORES = {
    springdale: 'Springdale Ford',
    farmington: 'Lewis Automotive Farmington',
    fayettevilleFord: 'Lewis Ford Fayetteville',
    fayettevilleCdjr: 'Lewis Chrysler Dodge Jeep Ram'
  };

  var SELLER_STORES = {
    springdalefordfd: 'Springdale Ford',
    lewisfordfd: 'Lewis Ford Fayetteville',
    lewischryslerdodgecllc: 'Lewis Chrysler Dodge Jeep Ram'
  };

  function storeFor(vehicle, feed) {
    if (vehicle.seller_id && SELLER_STORES[vehicle.seller_id]) return SELLER_STORES[vehicle.seller_id];
    var slug = (vehicle.vehicle_url || '').toLowerCase();
    if (feed === 'farmington' || slug.includes('farmington')) return STORES.farmington;
    if (slug.includes('springdale')) return STORES.springdale;
    if (feed === 'cdjr') return STORES.fayettevilleCdjr;
    if (slug.includes('fayetteville')) {
      return CDJR_MAKES.includes((vehicle.make || '').toLowerCase())
        ? STORES.fayettevilleCdjr
        : STORES.fayettevilleFord;
    }
    return null;
  }

  /* ------------------------------------------------------------------
     Ported from worker/src/index.js — HTML entity decoding.
     Dealer.com JSON-LD carries raw entities in some names
     (e.g. trim "Lariat&reg;").
     ------------------------------------------------------------------ */
  var NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', trade: '™', copy: '©', deg: '°', mdash: '—', ndash: '–', hellip: '…' };
  function decodeEntities(s) {
    return String(s ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, function (m, body) {
      if (body[0] === '#') {
        var code = (body[1] === 'x' || body[1] === 'X') ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
      }
      var named = NAMED_ENTITIES[body.toLowerCase()];
      return named !== undefined ? named : m;
    });
  }

  /* ------------------------------------------------------------------
     Ported from worker/src/index.js — price sanity.
     Dealer.com computes offers.price as base − savings + packages +
     Service & Handling. For unpriced ("Please Call") units the JSON-LD
     still emits a number: just the add-on residue ($379/$1,000/$1,500
     new; $129 Ford / $250 CDJR used). Treat impossible prices as
     missing (null); the site renders "Call or text for price".
     ------------------------------------------------------------------ */
  function sanePrice(price, condition) {
    if (price == null || !(Number(price) > 0)) return null;
    var p = Number(price);
    if (condition === 'new' && p < 5000) return null;
    if (condition === 'used' && p < 500) return null;
    return p;
  }

  /* ------------------------------------------------------------------
     Ported from worker/src/index.js — parseCards.
     Reads the schema.org CollectionPage JSON-LD block(s) in an SRP
     page's HTML and maps each itemOffered entry to a vehicle row in
     the live Supabase shape. Returns { vehicles, total }.
     ------------------------------------------------------------------ */
  function parseCards(html, source) {
    var vehicles = [];
    var total = null;
    var seen = new Set();
    var blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map(function (x) { return x[1]; });
    for (var b = 0; b < blocks.length; b++) {
      var data;
      try { data = JSON.parse(blocks[b]); } catch (e) { continue; }
      var items = data && data.about && data.about.offers && data.about.offers.itemOffered;
      if (!Array.isArray(items)) continue;
      var tm = String(data.description || '').match(/inventory of ([\d,]+) vehicles/i);
      if (tm) total = Number(tm[1].replace(/,/g, ''));
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var vin = it.vehicleIdentificationNumber;
        if (!vin || seen.has(vin)) continue;
        seen.add(vin);
        var condRaw = String(it.itemCondition || '');
        var condition = condRaw.includes('Used') ? 'used' : (condRaw.includes('New') ? 'new' : source.condition);
        var year = it.vehicleModelDate ? Number(it.vehicleModelDate) : null;
        var make = it.brand && it.brand.name ? decodeEntities(it.brand.name) : null;
        var model = it.model ? decodeEntities(it.model) : null;
        // Trim: whatever the name has left after "<New|Used> <year> <make> <model>".
        var trim = null;
        if (it.name && year && make && model) {
          var rest = decodeEntities(it.name).replace(/^(New|Used|Certified( Pre-Owned)?)\s+/i, '');
          rest = rest.replace(new RegExp('^' + year + '\\s+'), '');
          rest = rest.replace(new RegExp('^' + make.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+', 'i'), '');
          rest = rest.replace(new RegExp('^' + model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'i'), '');
          trim = rest.trim() || null;
        }
        var price = it.offers && it.offers.price ? Number(it.offers.price) : null;
        var miles = it.mileageFromOdometer && it.mileageFromOdometer.value != null ? Number(it.mileageFromOdometer.value) : null;
        var sellerId = it.offers && it.offers.seller && it.offers.seller['@id']
          ? String(it.offers.seller['@id']).split('#').pop() : null;
        vehicles.push({
          vin: vin,
          seller_id: sellerId,
          stock_number: it.sku || null,
          condition: condition,
          source: condition,
          year: year, make: make, model: model, trim: trim,
          title: [year, make, model, trim].filter(Boolean).join(' ') || null,
          price: sanePrice(price, condition),
          mileage: condition === 'new' ? (miles != null ? miles : 0) : miles,
          photo_url: it.image ? String(it.image).replace(/thumb_/g, '') : null,
          vehicle_url: it.url || null,
          is_active: true
        });
      }
    }
    for (var v = 0; v < vehicles.length; v++) vehicles[v].store = storeFor(vehicles[v], source.feed);
    return { vehicles: vehicles, total: total };
  }

  /* ------------------------------------------------------------------
     Collection engine (browser fetch version of the worker's
     fetchSource). Pages are fetched same-origin from inside the
     dealer page — or cross-origin from the extension page, which has
     host permissions — so Akamai sees an ordinary browser visit.
     A failed page fetch retries once; a page that parses empty after
     the first page gets one extra fetch (intermittent bot stub),
     mirroring the worker.
     ------------------------------------------------------------------ */
  async function fetchPageHtml(url) {
    var lastErr = null;
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        var res = await fetch(url, { credentials: 'include' });
        if (res.ok) return await res.text();
        lastErr = new Error('HTTP ' + res.status);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('fetch failed');
  }

  async function collectSource(source, progress) {
    var all = [];
    var error = null;
    var expectedPages = MAX_PAGES_PER_SOURCE;
    for (var page = 0; page < expectedPages; page++) {
      var url = 'https://' + source.site + '/' + source.condition + '-inventory/index.htm?start=' + (page * PAGE_SIZE);
      var html;
      try {
        html = await fetchPageHtml(url);
      } catch (e) {
        error = 'page ' + (page + 1) + ' failed to load: ' + (e && e.message || e);
        break;
      }
      var parsed = parseCards(html, source);
      if (!parsed.vehicles.length && page > 0) {
        // Intermittent bot-stub page: fetch this page once more.
        try {
          var html2 = await fetchPageHtml(url);
          var parsed2 = parseCards(html2, source);
          if (parsed2.vehicles.length) parsed = parsed2;
        } catch (e) { /* keep the empty parse */ }
      }
      if (parsed.total != null) expectedPages = Math.min(MAX_PAGES_PER_SOURCE, Math.ceil(parsed.total / PAGE_SIZE));
      if (!parsed.vehicles.length) break;
      var fresh = parsed.vehicles.filter(function (v) { return !all.some(function (a) { return a.vin === v.vin; }); });
      if (!fresh.length) break; // page repeated — end of feed
      all.push(...parsed.vehicles);
      if (progress) progress({ type: 'page', source: source, page: page + 1, pages: expectedPages, count: all.length });
    }
    return { vehicles: all, error: error };
  }

  /* ------------------------------------------------------------------
     Push. Rows are POSTed to the importer in batches of <=100.
     seller_id is stripped right before sending — exactly like the
     worker's own import path does — because the vehicles table has
     no seller_id column; the value has already done its job by then
     (it set each row's store). A failed batch retries once and is
     then reported, never silently dropped.
     ------------------------------------------------------------------ */
  async function pushVehicles(vehicles, progress) {
    var pushed = 0;
    var failures = [];
    var batches = Math.ceil(vehicles.length / BATCH_SIZE);
    for (var i = 0; i < vehicles.length; i += BATCH_SIZE) {
      var batchNo = i / BATCH_SIZE + 1;
      var batch = vehicles.slice(i, i + BATCH_SIZE).map(function (v) {
        var row = Object.assign({}, v);
        delete row.seller_id;
        return row;
      });
      var ok = false;
      var detail = '';
      for (var attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          var res = await fetch(PUSH_URL, {
            method: 'POST',
            headers: { 'x-import-secret': IMPORT_SECRET, 'Content-Type': 'application/json' },
            body: JSON.stringify(batch)
          });
          if (res.ok) {
            var j = await res.json().catch(function () { return {}; });
            pushed += (typeof j.pushed === 'number' ? j.pushed : batch.length);
            ok = true;
          } else {
            detail = 'HTTP ' + res.status;
          }
        } catch (e) {
          detail = String(e && e.message || e);
        }
      }
      if (!ok) failures.push({ batch: batchNo, count: batch.length, error: detail });
      if (progress) progress({ type: 'push', batch: batchNo, batches: batches, ok: ok, count: batch.length, error: detail });
    }
    return { pushed: pushed, failures: failures };
  }

  /* ------------------------------------------------------------------
     Run a list of sources end to end: collect each, push each.
     Returns a summary object (also what the Mac runner logs).
     ------------------------------------------------------------------ */
  async function runSources(sources, progress) {
    var summary = { sources: [], totalCollected: 0, totalPushed: 0, failures: [] };
    for (var s = 0; s < sources.length; s++) {
      var source = sources[s];
      if (progress) progress({ type: 'source-start', source: source });
      var collected = await collectSource(source, progress);
      var entry = {
        source: source.site + '/' + source.condition,
        label: source.label || source.site + ' ' + source.condition,
        collected: collected.vehicles.length,
        pushed: 0,
        error: collected.error || null,
        failures: []
      };
      if (collected.vehicles.length) {
        var res = await pushVehicles(collected.vehicles, progress);
        entry.pushed = res.pushed;
        entry.failures = res.failures;
        summary.failures = summary.failures.concat(res.failures.map(function (f) {
          return { source: entry.source, batch: f.batch, count: f.count, error: f.error };
        }));
      }
      summary.sources.push(entry);
      summary.totalCollected += entry.collected;
      summary.totalPushed += entry.pushed;
      if (progress) progress({ type: 'source-done', source: source, entry: entry });
    }
    return summary;
  }

  // Collect + push whatever sources belong to the page we're on.
  async function runForCurrentHost(progress) {
    var host = (typeof location !== 'undefined' && location.hostname) || '';
    var sources = SOURCES_BY_HOST[host];
    if (!sources) {
      return { error: 'This is not a supported dealer site (' + (host || 'unknown host') + '). Open one of: ' + Object.keys(SOURCES_BY_HOST).join(', '), sources: [], totalCollected: 0, totalPushed: 0, failures: [] };
    }
    return runSources(sources, progress);
  }

  /* ------------------------------------------------------------------
     Progress overlay — used when the collector runs in a visible
     dealer-site tab (bookmarklet route, or the Mac runner's browser).
     Plain fixed-position panel; no dependencies.
     ------------------------------------------------------------------ */
  function createOverlay() {
    var box = document.createElement('div');
    box.id = 'nwa-collector-overlay';
    box.setAttribute('style', 'position:fixed;top:12px;right:12px;z-index:2147483647;width:360px;max-width:92vw;max-height:80vh;overflow:auto;background:#111;color:#eee;font:12px/1.5 Menlo,Consolas,monospace;padding:10px 12px;border-radius:8px;box-shadow:0 4px 24px rgba(0,0,0,.5);');
    var head = document.createElement('div');
    head.setAttribute('style', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;');
    var title = document.createElement('strong');
    title.textContent = 'NWA Car Guy — inventory collector';
    var close = document.createElement('button');
    close.textContent = '✕';
    close.setAttribute('style', 'background:#333;color:#eee;border:0;border-radius:4px;cursor:pointer;padding:2px 8px;');
    close.addEventListener('click', function () { box.remove(); });
    head.appendChild(title);
    head.appendChild(close);
    var log = document.createElement('div');
    box.appendChild(head);
    box.appendChild(log);
    document.body.appendChild(box);
    return {
      line: function (msg, color) {
        var div = document.createElement('div');
        if (color) div.style.color = color;
        div.textContent = msg;
        log.appendChild(div);
        box.scrollTop = box.scrollHeight;
      }
    };
  }

  function overlayProgress(ui) {
    return function (evt) {
      if (evt.type === 'source-start') {
        ui.line('— ' + (evt.source.label || evt.source.site + ' ' + evt.source.condition) + ' —');
      } else if (evt.type === 'page') {
        ui.line(evt.source.site + ' ' + evt.source.condition + ': page ' + evt.page + '/' + evt.pages + ' — ' + evt.count + ' vehicles so far');
      } else if (evt.type === 'push') {
        if (evt.ok) ui.line('  pushed batch ' + evt.batch + '/' + evt.batches + ' (' + evt.count + ' vehicles) ✓');
        else ui.line('  BATCH ' + evt.batch + '/' + evt.batches + ' FAILED (' + evt.error + ') — ' + evt.count + ' vehicles NOT pushed', '#ff8080');
      } else if (evt.type === 'source-done') {
        var e = evt.entry;
        if (e.error) ui.line('  stopped early: ' + e.error, '#ffb060');
        ui.line('  collected ' + e.collected + ', pushed ' + e.pushed + (e.failures.length ? ' — ' + e.failures.length + ' batch(es) failed' : ''), e.failures.length ? '#ff8080' : '#9fd89f');
      }
    };
  }

  async function runInPageWithOverlay() {
    var ui = createOverlay();
    ui.line('Starting…');
    try {
      var summary = await runForCurrentHost(overlayProgress(ui));
      if (summary.error) {
        ui.line(summary.error, '#ff8080');
      } else if (summary.failures.length) {
        ui.line('DONE WITH ERRORS — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + '. Some batches failed; see red lines above.', '#ff8080');
      } else {
        ui.line('DONE — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + ' vehicles to nwacarguy.com ✓', '#9fd89f');
      }
      return summary;
    } catch (e) {
      ui.line('ERROR: ' + (e && e.message || e), '#ff8080');
      throw e;
    }
  }

  /* ------------------------------------------------------------------
     Public API — used by the Node test, the extension page, and the
     Mac runner.
     ------------------------------------------------------------------ */
  var api = {
    IMPORT_SECRET: IMPORT_SECRET,
    PUSH_URL: PUSH_URL,
    PAGE_SIZE: PAGE_SIZE,
    SOURCES_BY_HOST: SOURCES_BY_HOST,
    ALL_SOURCES: ALL_SOURCES,
    decodeEntities: decodeEntities,
    sanePrice: sanePrice,
    storeFor: storeFor,
    parseCards: parseCards,
    collectSource: collectSource,
    pushVehicles: pushVehicles,
    runSources: runSources,
    runForCurrentHost: runForCurrentHost,
    runInPageWithOverlay: runInPageWithOverlay
  };
  global.NWACollector = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  /* Auto-run in a normal dealer-site page (bookmarklet route). The
     extension page and the Mac runner set __NWA_COLLECTOR_NO_AUTORUN__
     before loading this file and drive it through the API instead. */
  var inPage = typeof document !== 'undefined' && typeof location !== 'undefined';
  if (inPage && !global.__NWA_COLLECTOR_NO_AUTORUN__ && SOURCES_BY_HOST[location.hostname]) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { runInPageWithOverlay(); });
    } else {
      runInPageWithOverlay();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
