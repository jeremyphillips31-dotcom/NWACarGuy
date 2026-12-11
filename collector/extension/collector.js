/* =====================================================================
   NWA Car Guy — browser inventory collector
   =====================================================================
   Runs INSIDE a real Chrome browser on the Lewis Automotive dealer
   sites. The dealer sites block server-side fetching, so the
   collection happens here, in the page, and the finished vehicle
   rows are pushed to the nwacarguy.com importer:

       POST https://nwa-inventory-importer.jeremyphillips31.workers.dev/push

   v1.3.0 (2026-12-10): shared server gallery queue — stored thin
   vehicles are claimed in leased chunks, so 2-3 instances split a
   backfill without duplicating VINs. Inventory stays single-runner.

   v1.2.2 (2026-12-09): cross-run overlap lock — a run stamps a
   heartbeat into chrome.storage and every start (manual, page
   auto-collect, or the self-run scheduler) checks it first, so
   two runs can never collect at the same time. See the Overlap
   lock section below.

   v1.2.1 (2026-12-08): the gallery pass banks its photo updates
   every 25 vehicles during the run instead of writing once at the
   very end, so an interrupted harvest loses minutes, not the run.

   v1.2.0 (2026-12-08): adds the gallery pass (full photo sets from
   each vehicle's own page — see the Gallery pass section) and the
   shouldAutoRun catch-up rule the extension's self-run mode uses
   on Jeremy's dedicated laptop.

   v2 (2026-12-07): the preferred collection mode asks the site's
   own inventory data service (the Dealer.com "ws-inv-data" API —
   the June 2026 approach, ported from the recovered springdalefordai
   Worker and verified live from a real browser) instead of parsing
   page HTML. The v1 SRP JSON-LD parser below remains as the
   automatic fallback for any source whose data-service call fails,
   and the run summary says which mode each source used.

   The SRP parsing/mapping logic is a faithful port of parseCards /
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

  // Sources per host — ACTIVE list (Jeremy, 2026-12-08, revised
  // same evening after the portal trial): lewiscars.com new + used
  // (the group portal carries every store except NEW CDJR — trial
  // verified 405 new + 340 used via ddc), plus
  // lewischryslerdodge.com NEW only for new CDJR — the proven
  // store source (148 via ddc in run 3). lewiscdjr.com new was
  // tried in the portal trial and collected 0 (config-missing;
  // SRP fallback failed page 1) — it sits in the disabled block
  // below. Per-vehicle store attribution still comes from each
  // row's accountId / accountName / URL slug (see ACCOUNT_STORES
  // / storeFor) — the portal is group-wide, so the feed value is
  // only a last-resort hint ('group' = no default store; 'cdjr'
  // = the CDJR store).
  var SOURCES_BY_HOST = {
    'www.lewiscars.com': [
      { site: 'www.lewiscars.com', condition: 'new', feed: 'group', label: 'Lewis Cars group portal new (all group stores)' },
      { site: 'www.lewiscars.com', condition: 'used', feed: 'group', label: 'Lewis Cars group portal used (all group stores)' }
    ],
    'www.lewischryslerdodge.com': [
      { site: 'www.lewischryslerdodge.com', condition: 'new', feed: 'cdjr', label: 'Lewis Chrysler Dodge Jeep Ram new' }
    ]
  };
  var ALL_SOURCES = [
    SOURCES_BY_HOST['www.lewiscars.com'][0],
    SOURCES_BY_HOST['www.lewiscars.com'][1],
    SOURCES_BY_HOST['www.lewischryslerdodge.com'][0]
  ];

  /* DISABLED fallback sources — the pre-2026-12-08 store-site list
     (mirrors SOURCES in worker/src/index.js), plus both
     lewiscdjr.com entries. NOT in the active list and NOT run.
     To revert any source, point SOURCES_BY_HOST / ALL_SOURCES at
     its entry again (one-line move).
     lewiscdjr.com NEW is disabled after the 2026-12-08 portal
     trial: "config-missing" (no DDC widget config discoverable
     on the domain) and the SRP fallback failed page 1 with
     "Failed to fetch" — 0 collected. lewiscdjr.com used stays
     disabled because lewiscars.com used covers used CDJR. */
  var DISABLED_SOURCES_BY_HOST = {
    'www.springdale-ford.com': [
      { site: 'www.springdale-ford.com', condition: 'new', feed: 'shared', label: 'Springdale-area new (Springdale Ford + Lewis Ford Fayetteville + CDJR used feed)' },
      { site: 'www.springdale-ford.com', condition: 'used', feed: 'shared', label: 'Springdale-area used' }
    ],
    'www.lewisfarmington.com': [
      { site: 'www.lewisfarmington.com', condition: 'new', feed: 'farmington', label: 'Lewis Automotive Farmington new' }
    ],
    'www.lewiscdjr.com': [
      { site: 'www.lewiscdjr.com', condition: 'new', feed: 'cdjr', label: 'Lewis CDJR new (group CDJR portal — failed in 2026-12-08 trial, disabled)' },
      { site: 'www.lewiscdjr.com', condition: 'used', feed: 'cdjr', label: 'Lewis CDJR used (covered by lewiscars.com used — disabled)' }
    ]
  };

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

  /* Store attribution table — Dealer.com account fragment -> store
     name. December's importer keyed it on the JSON-LD seller @id;
     the DDC data service carries the same account IDs in each item's
     accountId, so this one table serves both modes. Renamed
     ACCOUNT_STORES in v2 (contents unchanged); SELLER_STORES stays
     as an alias for the v1 code paths.

       account / seller id      -> store                          (evidence)
       springdalefordfd         -> Springdale Ford                (proven, Dec data)
       lewisfordfd              -> Lewis Ford Fayetteville        (proven, Dec data)
       lewischryslerdodgecllc   -> Lewis Chrysler Dodge Jeep Ram  (proven, Dec data)

     DDC rows whose accountId misses this table fall back to
     accountName patterns (PATTERNED — written from the store names,
     not yet observed live; see storeFromAccountName), then to
     storeFor(). Unknown account IDs/names are printed in the run
     summary — a mapping miss must be visible, never silent. */
  var ACCOUNT_STORES = {
    springdalefordfd: 'Springdale Ford',
    lewisfordfd: 'Lewis Ford Fayetteville',
    lewischryslerdodgecllc: 'Lewis Chrysler Dodge Jeep Ram'
  };
  var SELLER_STORES = ACCOUNT_STORES;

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
        // JSON-LD image: a string, an array, or an ImageObject. Take
        // the first USABLE entry — the photo blocklist applies here
        // too (an AutoCheck logo rode in as a lead photo on SRP rows).
        var srpPhoto = null;
        var imgCands = Array.isArray(it.image) ? it.image : [it.image];
        for (var pi = 0; pi < imgCands.length; pi++) {
          var cand = imgCands[pi];
          var candText = typeof cand === 'string' ? cand : ddcValue(cand);
          if (!candText && cand && typeof cand === 'object' && cand.contentUrl) candText = String(cand.contentUrl);
          var candUrl = stripThumb(absoluteUrl(candText, 'https://' + source.site));
          if (candUrl && isUsablePhotoUrl(candUrl)) { srpPhoto = candUrl; break; }
        }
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
          photo_url: srpPhoto,
          vehicle_url: it.url || null,
          is_active: true
        });
      }
    }
    for (var v = 0; v < vehicles.length; v++) vehicles[v].store = storeFor(vehicles[v], source.feed);
    return { vehicles: vehicles, total: total };
  }

  /* ==================================================================
     v2 — Dealer.com inventory data service (DDC API) mode
     ==================================================================
     Ported from the June 2026 Worker (springdalefordai): instead of
     parsing SRP HTML, ask the site's own inventory widget service —

         POST https://<site>/api/widget/ws-inv-data/getInventoryAndFacets

     — the same request the site's own inventory pages make. It only
     answers from inside a real browser session (server-side fetches
     are refused with the same Akamai 403), which is exactly where
     this collector runs. Verified live from Jeremy's Chrome on
     springdale-ford.com, 2026-12-07: HTTP 200, 24 vehicles,
     pageInfo.totalCount 399, full VINs.

     DDC mode is preferred. If a source's FIRST DDC request fails,
     that source falls back to the v1 SRP parser (api.mode
     'srp-fallback'); a failure mid-pagination keeps the rows already
     collected and reports 'ddc-failed' — it does NOT fall back, so
     nothing is ever collected twice.
     ================================================================== */
  var DDC_ENDPOINT_PATH = '/api/widget/ws-inv-data/getInventoryAndFacets';
  var DDC_PAGE_SIZE = 24;
  var DDC_MAX_PAGES = 80; // June's cap

  /* --- June helper ports -------------------------------------------
     ddcValue unwraps a DDC field that may be a scalar or an object
     ({value|displayValue|label|href|src|url}). getDdcAttribute finds
     a named entry across the item's attributes / trackingAttributes /
     highlightedAttributes lists. toInt / firstInt / cleanText /
     findNestedString / normalizeCondition are June's, unchanged in
     behavior. */
  function ddcValue(value) {
    if (value == null) return '';
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    // `uri` LAST: real DDC photo entries are {id, alt, title, uri,
    // provider} — the photo URL lives in `uri`, and missing it here
    // silently dropped every real photo (see the photo section).
    if (typeof value === 'object') return String(value.value || value.displayValue || value.label || value.href || value.src || value.url || value.uri || '');
    return String(value);
  }

  function getDdcAttribute(item, name) {
    var lists = [item.attributes, item.trackingAttributes, item.highlightedAttributes].filter(Array.isArray);
    var target = String(name).toLowerCase();
    for (var i = 0; i < lists.length; i++) {
      var list = lists[i];
      for (var j = 0; j < list.length; j++) {
        var a = list[j];
        if (a && String(a.name || a.label || '').toLowerCase() === target) {
          return ddcValue(a.value ?? a.displayValue ?? a.labelValue ?? a.normalizedValue);
        }
      }
    }
    return null;
  }

  function toInt(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
    var s = String(value).replace(/[^0-9.-]/g, '');
    if (!s || s === '-' || s === '.') return null;
    var n = Number(s);
    return Number.isFinite(n) ? Math.round(n) : null;
  }

  function firstInt() {
    for (var i = 0; i < arguments.length; i++) {
      var n = toInt(ddcValue(arguments[i]));
      if (n !== null && !Number.isNaN(n)) return n;
    }
    return null;
  }

  function cleanText(value) {
    if (value === null || value === undefined) return null;
    var s = String(value).replace(/\s+/g, ' ').trim();
    return s || null;
  }

  function findNestedString(obj, predicate, depth, seen) {
    depth = depth || 0;
    seen = seen || new Set();
    if (depth > 5 || obj == null) return null;
    if (typeof obj === 'string') return predicate(obj) ? obj : null;
    if (typeof obj !== 'object') return null;
    if (seen.has(obj)) return null;
    seen.add(obj);
    var values = Array.isArray(obj) ? obj : Object.values(obj);
    for (var i = 0; i < values.length; i++) {
      var found = findNestedString(values[i], predicate, depth + 1, seen);
      if (found) return found;
    }
    return null;
  }

  // June's absoluteVehicleUrl, parameterized on the source's origin
  // (June hardcoded springdale-ford.com).
  function absoluteUrl(value, origin) {
    var s = cleanText(value);
    if (!s) return null;
    try { return new URL(s, origin).toString(); } catch (e) { return s; }
  }

  function stripThumb(url) {
    return url ? String(url).replace(/thumb_/g, '') : null;
  }

  function normalizeCondition(value) {
    var s = String(value || '').toLowerCase();
    if (s.includes('new')) return 'new';
    if (s.includes('used') || s.includes('pre-owned') || s.includes('preowned')) return 'used';
    return 'unknown';
  }

  function findDdcVehicleUrl(item, origin) {
    var direct = ddcValue(item.link || item.url || item.vdpUrl || item.vehicleUrl || item.detailsUrl || item.inventoryUrl);
    if (direct) return absoluteUrl(direct, origin);
    var found = findNestedString(item, function (s) { return /\/(new|used)\/.+\.htm/i.test(s); });
    return found ? absoluteUrl(found, origin) : null;
  }

  /* ------------------------------------------------------------------
     PHOTOS — the 2026-12-08 fix.

     Diagnosis (proven from real DDC items preserved in the vehicles
     table's raw_data — June captures of this same API): the payload's
     photo array is item.images, whose entries are OBJECTS shaped
     {id, alt, title, uri, provider} — the URL lives in `uri`. The old
     resolver (a) unwrapped entries via ddcValue, which did not know
     `uri`, so every real photo was silently dropped, and (b) fell
     back to findNestedString — a blind depth-first search for the
     first image-extension string anywhere in the item — which lands
     on merchandising graphics that ride along in the payload: a red
     "Trade Value" button on Ford-account items (745 vehicles ended
     up sharing it as their only "photo") and a "Lewis Guarantee"
     promo on new-CDJR items. June's import had the same resolver and
     stored photo_url NULL on all 600 rows — same flaw, older
     symptom. Jeremy (2026-12-08): every vehicle on the Lewis sites
     carries at least 1-2 real photos (appraisal / trade-in photos
     upload automatically), so a vehicle resolving to zero real
     photos means the resolver is looking in the wrong field.

     The harvest below therefore reads, in order: the images / photos
     / media / gallery arrays in payload order (string entries or
     {uri|url|src|href} objects — the payload leads with the exterior
     shot), then the direct scalar fields, then a deep walk for
     photo-shaped entries under any other key (appraisal photos may
     live in a differently-named array). Every candidate must pass
     isUsablePhotoUrl. The blind nested fallback is GONE: a vehicle
     with no usable photo gets NO photo, and the site renders its
     honest "photos coming" panel for it.
     ------------------------------------------------------------------ */
  var BLOCKED_PHOTO_MARKERS = [
    'd845a129e6e99b98b46f206731eabcfbx', // red "Trade Value" button — Ford-account page furniture
    'f45e0082a3a9fab741bc4de6ee065067',  // "Lewis Guarantee" promo graphic — Jeremy's rule: never, on any vehicle
    'logo-certified-autocheck',          // AutoCheck logo (site furniture)
    // Added 2026-12-09 (gallery cleanup sweep): dealer graphics found
    // riding inside harvested galleries — visually verified one by one.
    // The filename hash is the fingerprint; the same graphic recurs
    // under several dealer paths, so match the hash, not the full URL.
    'bc218c58c463c342aa3f20ab50d001b5',  // Lewis "L" icon (32x32 page furniture)
    '1a091259aaeba76cf102a9df95d96e8e',  // "Special Courtesy" banner graphic
    '677c3ef6ace73f4b05673702723b8ed4',  // "Lewis Guarantee" promo graphic (variant)
    'e72a6b6f6111784d3dbcce1e47bb5ef1',  // "Lewis Guarantee" promo graphic (variant)
    'e0aaa65314d69296bc4378bfe7dc0a6e',  // "Lewis Guarantee" promo graphic (variant)
    'eaf6be31f5220ffccf029b7ce44acaff',  // "Lewis Guarantee" promo graphic (variant)
    '950695eb8d8b69df0ca203888f45761c',  // "Wagoneer Certified" badge graphic
    'b24cfdf485ca1078e57aec993a70efdb',  // "New Arrival / Reserve Now" Lewis Fayetteville graphic
    // Added 2026-12-10 (second sweep): dealer graphics found riding
    // inside stored galleries — visually verified one by one. These
    // are .png files, so the hash is the full filename stem.
    'a5cf0079608b49a3b642f0e755da6271',  // "Lewis 80+ Years Strong" Springdale Ford logo graphic
    '6efd7ccedf9e44d2ba982cc4efd96494',  // "Lewis Guarantee" used-vehicles card graphic
    'fcb0b09615054c96a54d147993a3e4b2',  // "Lewis Guarantee" banner graphic (CDJR path)
    '2d59d3ab9cfc4d339e1a6fb01aafe301',  // "Lewis Guarantee" banner graphic (Springdale path, same image)
    '31005c19eca244d6aca64e45bf87df5e'   // "Lewis 80+ Years Strong" CDJR logo graphic
  ];

  function isBlockedPhotoUrl(url) {
    if (!url) return true;
    var u = String(url).toLowerCase();
    for (var i = 0; i < BLOCKED_PHOTO_MARKERS.length; i++) {
      if (u.includes(BLOCKED_PHOTO_MARKERS[i])) return true;
    }
    if (u.includes('/static/')) return true; // dealer-site furniture assets, not vehicle photos
    if (u.includes('guarantee') || u.includes('warranty')) return true; // promo graphics, incl. any future Lewis Guarantee variant
    var file = u.split('?')[0].split('/').pop() || '';
    if (file.includes('logo') || file.includes('button')) return true;
    return false;
  }

  function isUsablePhotoUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (!/^https?:\/\//i.test(url)) return false;
    if (!/\.(jpg|jpeg|png|webp)(\?|$)/i.test(url)) return false;
    return !isBlockedPhotoUrl(url);
  }

  // All real photo URLs on a DDC item: payload order, thumb_ stripped,
  // deduped, capped at 40 (the worker's enrichment cap).
  function extractDdcPhotos(item, origin) {
    var out = [];
    function add(raw) {
      var t = stripThumb(absoluteUrl(ddcValue(raw), origin));
      if (t && isUsablePhotoUrl(t) && !out.includes(t)) out.push(t);
    }
    function addList(list) {
      if (!Array.isArray(list)) return;
      for (var j = 0; j < list.length; j++) add(list[j]);
    }
    if (!item || typeof item !== 'object') return out;
    // 1 — the named photo arrays, in the payload's own order.
    addList(item.images);
    addList(item.photos);
    if (Array.isArray(item.media)) addList(item.media);
    else if (item.media && typeof item.media === 'object') { addList(item.media.images); addList(item.media.photos); }
    addList(item.gallery);
    // 2 — direct scalar fields (primary_image may also ride in the
    // attributes array).
    add(item.photoUrl); add(item.image); add(item.thumbnail);
    add(item.primary_image); add(item.primaryImage);
    add(getDdcAttribute(item, 'primary_image'));
    // 3 — deep harvest: image-URL strings and photo-shaped entries
    // under any other key, anywhere in the item. The blocklist and
    // the extension check keep buttons, promos and videos out.
    (function walk(node, hint, depth, seen) {
      if (depth > 5 || node == null || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        if (hint) for (var j = 0; j < node.length; j++) add(node[j]);
        for (var i = 0; i < node.length; i++) walk(node[i], hint, depth + 1, seen);
        return;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        var v = node[key];
        if (typeof v === 'string') {
          if (hint || /(uri|url|src|href|image|photo)/i.test(key)) add(v);
        } else {
          walk(v, hint || /(image|photo|media|gallery)/i.test(key), depth + 1, seen);
        }
      }
    })(item, false, 0, new Set());
    return out.slice(0, 40);
  }

  function findDdcPhotoUrl(item, origin) {
    var photos = extractDdcPhotos(item, origin);
    return photos.length ? photos[0] : null;
  }

  /* ------------------------------------------------------------------
     Cross-vehicle shared-photo guard. A real photo belongs to ONE
     vehicle; a graphic shows up on vehicle after vehicle. After a
     run's rows are collected, any image URL stored for more than
     SHARED_PHOTO_VIN_LIMIT distinct VINs is a shared graphic, not a
     photo — drop it from every row (photo_url re-leads from the
     remaining photos, or goes null and the site shows its "photos
     coming" panel until a later run finds the real photos).
     ------------------------------------------------------------------ */
  var SHARED_PHOTO_VIN_LIMIT = 5;

  function applySharedPhotoGuard(rows) {
    var vinsByUrl = new Map();
    function note(url, vin) {
      if (!url) return;
      if (!vinsByUrl.has(url)) vinsByUrl.set(url, new Set());
      vinsByUrl.get(url).add(vin);
    }
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].photo_url) note(rows[i].photo_url, rows[i].vin);
      if (Array.isArray(rows[i].photos)) {
        for (var j = 0; j < rows[i].photos.length; j++) note(rows[i].photos[j], rows[i].vin);
      }
    }
    var dropped = new Set();
    vinsByUrl.forEach(function (vins, url) { if (vins.size > SHARED_PHOTO_VIN_LIMIT) dropped.add(url); });
    if (!dropped.size) return { droppedUrls: 0, affectedVehicles: 0 };
    var affected = 0;
    for (var k = 0; k < rows.length; k++) {
      var row = rows[k];
      var touched = false;
      if (Array.isArray(row.photos)) {
        var kept = row.photos.filter(function (u) { return !dropped.has(u); });
        if (kept.length !== row.photos.length) touched = true;
        row.photos = kept.length ? kept : null;
      }
      if (row.photo_url && dropped.has(row.photo_url)) touched = true;
      if (Array.isArray(row.photos)) row.photo_url = row.photos[0];
      else if (row.photos === null) row.photo_url = null;
      else if (touched) row.photo_url = null; // SRP-shaped row: no photos key, lead was dropped
      if (touched) affected++;
    }
    return { droppedUrls: dropped.size, affectedVehicles: affected };
  }

  /* ==================================================================
     Gallery pass — full photo sets from each vehicle's own page (VDP)
     ==================================================================
     The listing payload carries exactly ONE real photo per vehicle
     (verified 2026-12-08: 827/902 vehicles at exactly 1). The full
     gallery (typically 20-40 photos) lives on the vehicle's own
     detail page. This pass visits each thin vehicle's VDP and lifts
     the gallery into the site.

     Extraction is adapted from Jeremy's June 2026 extension
     ("Springdale Ford AI Helper", scrapePhotoLinks in
     june-extension/popup.js): regex the page HTML for
     pictures.dealer.com .jpg URLs, strip query strings, drop
     thumbnail/small/icon/logo URLs, dedupe. June's version ran
     UNSCOPED — a VDP also embeds OTHER vehicles' photos in its
     similar-vehicle carousels, and a hand-checked ZIP download
     could shrug that off; an automated pass over ~900 vehicles
     cannot. So the harvest is scoped, in order:
       1. The page's JSON-LD structured data for THIS vehicle
          (object whose vehicleIdentificationNumber matches the
          VIN; the same source the worker's parseVDP trusts). Two
          or more photos there = the gallery; the sweep never runs.
       2. Only when structured data is missing/thin, June's sweep —
          with the photo blocklist applied on top of June's filters.
     Every candidate passes isUsablePhotoUrl (blocklist included),
     thumb_ is stripped to the full-size URL, payload order is kept,
     cap 40.

     Data safety: a harvest NEVER replaces a stored set with a
     smaller one (mergeGalleryPhotos), and updates reach the
     database as minimal /push rows (vin + photo_url + photos +
     store) — the same shape the worker's own VDP enrichment uses,
     so no other column is touched.
     ================================================================== */
  var GALLERY_PHOTO_CAP = 40;
  var GALLERY_BREAKER_LIMIT = 5; // consecutive page failures before stopping
  var GALLERY_FLUSH_SIZE = 25;   // update rows banked per mid-run /push flush

  function storedPhotoCount(v) {
    if (!v) return 0;
    if (Array.isArray(v.photos)) return v.photos.filter(Boolean).length;
    return v.photo_url ? 1 : 0;
  }

  function storedPhotosOf(v) {
    if (v && Array.isArray(v.photos) && v.photos.filter(Boolean).length) return v.photos.filter(Boolean);
    return v && v.photo_url ? [v.photo_url] : [];
  }

  // One candidate URL -> its clean full-size form, or null. June's
  // filters (thumbnail/small/icon/logo substrings) run AFTER thumb_
  // stripping, so a thumb_-prefixed real photo survives as its
  // full-size self while true thumbnail paths are still dropped.
  function normalizeGalleryUrl(raw) {
    var s = null;
    if (typeof raw === 'string') s = raw;
    else if (raw && typeof raw === 'object') s = ddcValue(raw) || (typeof raw.contentUrl === 'string' ? raw.contentUrl : null);
    if (!s) return null;
    s = String(s).replace(/&amp;/g, '&').split('?')[0];
    s = stripThumb(s);
    var lower = s.toLowerCase();
    if (lower.includes('thumbnail') || lower.includes('small') || lower.includes('icon')) return null;
    if (!isUsablePhotoUrl(s)) return null; // blocklist + logo/button patterns + extension check
    return s;
  }

  // Find this vehicle's image list in the page's JSON-LD. Prefers the
  // object whose VIN matches; falls back to the largest Car/Product
  // image set on the page. Returns raw image values (un-normalized).
  function findLdVehicleImages(html, vin) {
    var blocks = [...String(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map(function (x) { return x[1]; });
    var byVin = null;
    var biggest = null;
    function imagesOf(obj) {
      if (!obj || typeof obj !== 'object' || obj.image == null) return null;
      return Array.isArray(obj.image) ? obj.image : [obj.image];
    }
    function visit(node, depth) {
      if (!node || typeof node !== 'object' || depth > 6) return;
      if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) visit(node[i], depth + 1); return; }
      var imgs = imagesOf(node);
      if (imgs) {
        var objVin = node.vehicleIdentificationNumber || node.vin || null;
        if (vin && objVin && String(objVin).toUpperCase() === String(vin).toUpperCase()) {
          if (!byVin || imgs.length > byVin.length) byVin = imgs;
        }
        var type = String(node['@type'] || '');
        if (/car|product|vehicle/i.test(type) && (!biggest || imgs.length > biggest.length)) biggest = imgs;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) {
        if (keys[k] !== 'image') visit(node[keys[k]], depth + 1);
      }
    }
    for (var b = 0; b < blocks.length; b++) {
      var data;
      try { data = JSON.parse(blocks[b]); } catch (e) { continue; }
      visit(data, 0);
    }
    return byVin || biggest || [];
  }

  // Extract a vehicle's full gallery from its VDP HTML.
  function extractVdpPhotos(html, vehicle) {
    if (!html) return [];
    var fixed = String(html).replace(/\\\//g, '/').replace(/&amp;/g, '&');
    var out = [];
    function add(raw) {
      var u = normalizeGalleryUrl(raw);
      if (u && !out.includes(u)) out.push(u);
    }
    // 1 — structured data for this vehicle.
    var structuredRaw = findLdVehicleImages(fixed, vehicle && vehicle.vin);
    for (var i = 0; i < structuredRaw.length; i++) add(structuredRaw[i]);
    if (out.length >= 2) return out.slice(0, GALLERY_PHOTO_CAP);
    // 2 — June's broad sweep (fallback only; carousel photos from
    // other vehicles can ride along here — the structured path
    // above is the scoped one and wins whenever it has the goods).
    var swept = [];
    var matches = fixed.match(/https:\/\/pictures\.dealer\.com\/[^"'<>\\\s]+?\.jpg/gi) || [];
    for (var j = 0; j < matches.length; j++) {
      var u2 = normalizeGalleryUrl(matches[j]);
      if (u2 && !swept.includes(u2)) swept.push(u2);
    }
    return (swept.length > out.length ? swept : out).slice(0, GALLERY_PHOTO_CAP);
  }

  // Vehicles the pass should visit: has a page URL and a thin stored
  // set (<= 1 photo). A vehicle already carrying a gallery is
  // skipped — which is also what makes an interrupted run resumable.
  function planGalleryTargets(vehicles) {
    return (vehicles || []).filter(function (v) {
      return !!(v && v.vehicle_url) && storedPhotoCount(v) <= 1;
    });
  }

  // Merge rule: the harvested set wins only when it is LARGER than
  // the stored set. The stored lead photo is preserved at the front
  // when the harvest doesn't contain it (it is this vehicle's one
  // proven photo). Returns { photos, improved }.
  function mergeGalleryPhotos(storedPhotos, harvestedPhotos) {
    var stored = (Array.isArray(storedPhotos) ? storedPhotos : []).filter(Boolean);
    var merged = (Array.isArray(harvestedPhotos) ? harvestedPhotos : []).filter(Boolean).slice();
    var lead = stored[0];
    if (lead && !merged.includes(lead)) merged.unshift(lead);
    merged = merged.slice(0, GALLERY_PHOTO_CAP);
    if (merged.length > stored.length) return { photos: merged, improved: true };
    return { photos: stored, improved: false };
  }

  // Minimal /push row for a photo update — vin + photo fields +
  // store only, so the upsert touches nothing else on the row.
  function buildPhotoUpdateRow(vehicle, photos) {
    var list = (Array.isArray(photos) ? photos : []).filter(Boolean);
    var row = {
      vin: vehicle.vin,
      photo_url: list.length ? list[0] : null,
      photos: list.length ? list.slice() : null,
      is_active: true
    };
    if (vehicle.store) row.store = vehicle.store;
    return row;
  }

  /* ------------------------------------------------------------------
     Cross-run overlap lock (v1.2.2). The page's busy flag only
     guards ONE tab; nothing stopped the self-run scheduler from
     opening a second run alongside a multi-hour harvest (it did,
     once, around midnight 2026-12-08/09 — no damage, but the work
     was duplicated). The lock is a stamp in chrome.storage
     (key RUN_LOCK_KEY): { token, kind, startedAt, heartbeatAt }.
     Whoever starts a run — a button click, the page's open-and-
     collect, or an auto-run — acquires it first; the running page
     refreshes heartbeatAt while it works (the pure refresh rule is
     here; the page beats every ~30s and on progress events). A
     stamp whose heartbeat is older than RUN_LOCK_STALE_MS is dead
     and the next start takes over, so a crashed or closed run can
     never deadlock the collector.

     Why 3 minutes: beats land every ~30s at worst (the page also
     beats on progress events, which fire every few seconds during
     a run), but Chrome throttles timers in hidden tabs — an
     auto-run tab is backgrounded — down to about once a minute.
     3 minutes is at least two missed beats even fully throttled,
     so a live run is never falsely evicted, while a dead run
     frees the lock long before the next ~3h alarm tick. */
  var RUN_LOCK_KEY = 'nwaRunLock';
  var RUN_LOCK_STALE_MS = 3 * 60 * 1000;
  function isRunLockFresh(lock, now, staleAfterMs) {
    if (!lock || typeof lock.heartbeatAt !== 'number') return false;
    var t = typeof now === 'number' ? now : Date.now();
    var staleMs = typeof staleAfterMs === 'number' ? staleAfterMs : RUN_LOCK_STALE_MS;
    return t - lock.heartbeatAt < staleMs;
  }
  function acquireRunLock(lock, opts) {
    opts = opts || {};
    var now = typeof opts.now === 'number' ? opts.now : Date.now();
    var token = opts.token || ('run-' + now);
    if (isRunLockFresh(lock, now, opts.staleAfterMs)) {
      if (lock.token !== token) return { acquired: false, reason: 'locked', heldBy: lock };
      // Same owner re-stamping (e.g. a collect chained into a
      // harvest): keep the original start time, refresh the beat.
      return { acquired: true, tookOver: false, lock: { token: token, kind: lock.kind || opts.kind || 'run', startedAt: lock.startedAt, heartbeatAt: now } };
    }
    return {
      acquired: true,
      tookOver: !!(lock && lock.token !== token),
      lock: { token: token, kind: opts.kind || 'run', startedAt: now, heartbeatAt: now }
    };
  }
  function refreshRunLock(lock, token, now) {
    if (!lock || lock.token !== token) return null;
    var t = typeof now === 'number' ? now : Date.now();
    return { token: lock.token, kind: lock.kind, startedAt: lock.startedAt, heartbeatAt: t };
  }
  function releaseRunLock(lock, token) {
    return !!(lock && lock.token === token);
  }

  /* Auto-run catch-up decision (pure; the extension's background
     worker and page both consult the same rule):
       disabled            -> never run
       a run is live       -> skip (the overlap lock is held)
       ran < minInterval   -> skip (an alarm + a startup catch-up
                              must not double-fire)
       never ran           -> run
       last success stale  -> run (default: older than ~22 hours)
       otherwise           -> skip (fresh) */
  /* Once-a-day cadence (Jeremy, 2026-12-09): the ~4h rule had the
     laptop re-collecting every ~3 hours around the clock, which is
     more churn than a daily-refreshed inventory site needs. 22h
     stale + 20h minimum interval = at most one auto-run per day,
     fired by the first alarm tick (or startup catch-up) past the
     bar, so a night asleep or powered off self-heals on wake. */
  var AUTORUN_STALE_MS = 22 * 60 * 60 * 1000;
  var AUTORUN_MIN_INTERVAL_MS = 20 * 60 * 60 * 1000;
  function shouldAutoRun(opts) {
    opts = opts || {};
    if (!opts.enabled) return { run: false, reason: 'disabled' };
    var now = typeof opts.now === 'number' ? opts.now : Date.now();
    if (isRunLockFresh(opts.runLock, now, opts.lockStaleAfterMs)) return { run: false, reason: 'locked' };
    var last = typeof opts.lastSuccessAt === 'number' && opts.lastSuccessAt > 0 ? opts.lastSuccessAt : null;
    var staleMs = typeof opts.staleAfterMs === 'number' ? opts.staleAfterMs : AUTORUN_STALE_MS;
    var minMs = typeof opts.minIntervalMs === 'number' ? opts.minIntervalMs : AUTORUN_MIN_INTERVAL_MS;
    if (last !== null && now - last < minMs) return { run: false, reason: 'recent' };
    if (last === null) return { run: true, reason: 'never-ran' };
    if (now - last >= staleMs) return { run: true, reason: 'stale' };
    return { run: false, reason: 'fresh' };
  }

  /* Run the gallery pass over a vehicle list. deps.fetchVdpHtml(url)
     returns the VDP's HTML (the extension page supplies a
     background-tab fetcher; tests supply fixtures). deps.sleep(ms)
     is injectable for tests; production pacing is 2.5–4.5s with
     jitter between page loads. Stops early after breakerLimit
     consecutive page failures. Photo updates are pushed through the
     normal pushVehicles batches unless deps.push === false — in
     BANKED flushes of GALLERY_FLUSH_SIZE rows during the run (plus
     a final flush for the remainder), never held to the very end:
     an interrupted pass loses at most the rows gathered since the
     last flush. (v1.2.0 pushed once after the loop; an hour into
     the first live harvest the database still showed zero
     galleries, and a closed tab would have lost the whole run.) */
  async function runGalleryPass(vehicles, deps, progress) {
    deps = deps || {};
    var sleepFn = typeof deps.sleep === 'function' ? deps.sleep : function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var minDelay = typeof deps.delayMinMs === 'number' ? deps.delayMinMs : 2500;
    var maxDelay = typeof deps.delayMaxMs === 'number' ? deps.delayMaxMs : 4500;
    var breakerLimit = typeof deps.breakerLimit === 'number' ? deps.breakerLimit : GALLERY_BREAKER_LIMIT;
    var list = Array.isArray(vehicles) ? vehicles : [];
    var targets = planGalleryTargets(list);
    var summary = {
      targets: targets.length, visited: 0, filled: 0, keptStored: 0,
      skippedNoUrl: list.filter(function (v) { return v && !v.vehicle_url && storedPhotoCount(v) <= 1; }).length,
      failures: [], stoppedEarly: false, updates: 0, pushed: 0, visitedVins: [], filledVins: [], keptVins: [],
      pushFailures: [], pushRejected: [], medianPhotosAfter: null
    };
    var updates = [];
    async function flushUpdates() {
      if (!updates.length) return;
      var chunk = updates;
      updates = [];
      var res = await pushVehicles(chunk, progress);
      summary.pushed += res.pushed;
      summary.pushFailures = summary.pushFailures.concat(res.failures || []);
      summary.pushRejected = summary.pushRejected.concat(res.rejected || []);
      if (progress) progress({ type: 'gallery-flush', banked: summary.pushed, updates: chunk.length });
    }
    var consecutiveFailures = 0;
    for (var i = 0; i < targets.length; i++) {
      var v = targets[i];
      if (i > 0) await sleepFn(minDelay + Math.random() * Math.max(0, maxDelay - minDelay));
      var html = null;
      var failError = null;
      try {
        html = await deps.fetchVdpHtml(v.vehicle_url);
        if (!html) failError = new Error('empty page');
      } catch (e) { failError = e; }
      if (failError) {
        consecutiveFailures++;
        var ferr = { vin: v.vin, stock_number: v.stock_number || null, error: String(failError && failError.message || failError).slice(0, 200) };
        summary.failures.push(ferr);
        if (progress) progress({ type: 'gallery-fail', vehicle: v, error: ferr.error });
        if (consecutiveFailures >= breakerLimit) { summary.stoppedEarly = true; break; }
        continue;
      }
      consecutiveFailures = 0;
      summary.visited++;
      summary.visitedVins.push(v.vin);
      var harvested = extractVdpPhotos(html, v);
      var stored = storedPhotosOf(v);
      var merged = mergeGalleryPhotos(stored, harvested);
      if (merged.improved) {
        updates.push(buildPhotoUpdateRow(v, merged.photos));
        summary.updates++;
        v.photos = merged.photos;
        v.photo_url = merged.photos[0];
        summary.filled++;
        summary.filledVins.push(v.vin);
      } else {
        summary.keptStored++;
        summary.keptVins.push(v.vin);
      }
      if (progress) progress({ type: 'gallery-vehicle', vehicle: v, harvested: harvested.length, stored: stored.length, improved: merged.improved, done: summary.visited + summary.failures.length, total: targets.length });
      if (deps.push !== false && updates.length >= GALLERY_FLUSH_SIZE) await flushUpdates();
    }
    var counts = list.map(storedPhotoCount).sort(function (a, b) { return a - b; });
    if (counts.length) {
      var mid = Math.floor(counts.length / 2);
      summary.medianPhotosAfter = counts.length % 2 ? counts[mid] : (counts[mid - 1] + counts[mid]) / 2;
    }
    if (deps.push !== false && updates.length) await flushUpdates();
    if (progress && deps.emitDone !== false) progress({ type: 'gallery-done', summary: summary });
    return summary;
  }


  /* Shared gallery queue client (v1.3.0). The Worker scans stored
     data and atomically leases chunks; this instance only processes
     VINs it won, banks them through runGalleryPass, reports attempted
     VINs, releases the rest, then claims again. Seen VINs are excluded
     for this session so failures cannot loop. A crashed instance needs
     no cleanup: its server lease expires. */
  var GALLERY_QUEUE_CHUNK_SIZE = 25;
  async function galleryQueuePost(path, body, fetchFn) {
    var res = await (fetchFn || fetch)(PUSH_URL.replace(/\/push$/, '') + path, {
      method: 'POST',
      headers: { 'x-import-secret': IMPORT_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    var j = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(j.error || ('gallery queue HTTP ' + res.status));
    return j;
  }
  async function runSharedGalleryQueue(deps, progress) {
    deps = deps || {};
    var workerId = deps.workerId || ('gallery-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
    var claimFn = deps.claim || function (body) { return galleryQueuePost('/gallery/claim', body, deps.fetch); };
    var completeFn = deps.complete || function (body) { return galleryQueuePost('/gallery/complete', body, deps.fetch); };
    var heartbeatFn = deps.heartbeat || function (body) { return galleryQueuePost('/gallery/heartbeat', body, deps.fetch); };
    var seen = [], chunkNo = 0;
    var summary = { workerId: workerId, targets: 0, claimed: 0, chunks: 0, visited: 0,
      filled: 0, keptStored: 0, failures: [], stoppedEarly: false, workersFull: false,
      updates: 0, pushed: 0, pushFailures: [], pushRejected: [], medianPhotosAfter: null };
    while (true) {
      var claim = await claimFn({ worker_id: workerId,
        chunk_size: deps.chunkSize || GALLERY_QUEUE_CHUNK_SIZE, exclude_vins: seen });
      if (!chunkNo) {
        summary.targets = claim.thin_total || 0;
        if (progress) progress({ type: 'gallery-queue-scan', thinTotal: summary.targets,
          claimable: claim.claimable || 0, activeWorkers: claim.active_workers || 0,
          maxWorkers: claim.max_workers || 3 });
      }
      var vehicles = Array.isArray(claim.vehicles) ? claim.vehicles : [];
      if (!vehicles.length) {
        summary.workersFull = claim.reason === 'workers_full';
        if (progress) progress({ type: 'gallery-queue-empty', reason: claim.reason || 'empty',
          thinTotal: claim.thin_total || 0, activeWorkers: claim.active_workers || 0 });
        break;
      }
      chunkNo++; summary.chunks = chunkNo; summary.claimed += vehicles.length;
      var vins = vehicles.map(function (v) { return v.vin; });
      seen = seen.concat(vins);
      if (progress) progress({ type: 'gallery-queue-claim', chunk: chunkNo, count: vehicles.length,
        stocks: vehicles.map(function (v) { return v.stock_number || v.vin; }),
        thinTotal: claim.thin_total || 0, activeWorkers: claim.active_workers || 0 });
      var lastBeat = 0, result = null;
      function chunkProgress(evt) {
        if (Date.now() - lastBeat >= 60000) {
          lastBeat = Date.now();
          Promise.resolve(heartbeatFn({ worker_id: workerId, vins: vins })).catch(function () {});
        }
        if (progress) progress(evt);
      }
      try {
        result = await runGalleryPass(vehicles, Object.assign({}, deps, { emitDone: false }), chunkProgress);
      } finally {
        var attempted = [];
        if (result) {
          attempted = (result.keptVins || []).slice();
          if (!(result.pushFailures || []).length) {
            var rejected = (result.pushRejected || []).map(function (r) { return r.vin; });
            attempted = attempted.concat((result.filledVins || []).filter(function (v) { return !rejected.includes(v); }));
          }
        }
        await completeFn({ worker_id: workerId, attempted_vins: attempted, release_vins: vins });
      }
      summary.visited += result.visited; summary.filled += result.filled;
      summary.keptStored += result.keptStored; summary.updates += result.updates;
      summary.pushed += result.pushed; summary.failures = summary.failures.concat(result.failures);
      summary.pushFailures = summary.pushFailures.concat(result.pushFailures);
      summary.pushRejected = summary.pushRejected.concat(result.pushRejected);
      if (progress) progress({ type: 'gallery-queue-chunk-done', chunk: chunkNo,
        filled: result.filled, keptStored: result.keptStored, failed: result.failures.length,
        claimedTotal: summary.claimed, filledTotal: summary.filled });
      if (result.stoppedEarly) { summary.stoppedEarly = true; break; }
    }
    if (progress) progress({ type: 'gallery-done', summary: summary });
    return summary;
  }

  /* Store fallback #2 for DDC rows: accountName patterns.
     PATTERNED — written from the store names themselves, not yet
     observed live (see the ACCOUNT_STORES comment for the evidence
     table). Returns null when nothing matches. */
  function storeFromAccountName(name) {
    var n = String(name || '').toLowerCase();
    if (!n) return null;
    if (n.includes('springdale')) return STORES.springdale;
    if (n.includes('lewis ford') && n.includes('fayetteville')) return STORES.fayettevilleFord;
    if (/(chrysler|dodge|jeep|ram)/.test(n) && n.includes('fayetteville')) return STORES.fayettevilleCdjr;
    if (n.includes('farmington')) return STORES.farmington;
    return null;
  }

  function storeForDdc(row, source) {
    if (row.account_id && ACCOUNT_STORES[row.account_id]) return ACCOUNT_STORES[row.account_id];
    var byName = storeFromAccountName(row.account_name);
    if (byName) return byName;
    return storeFor(row, source.feed);
  }

  // Features from a DDC item's equipment / options lists. Entries may
  // be plain strings or objects ({name|label|value} — unwrapped via
  // ddcValue, with .name as a last resort). Deduped, capped at 100.
  function ddcFeatures(item) {
    var out = [];
    var lists = [item.equipment, item.options];
    for (var i = 0; i < lists.length; i++) {
      var list = lists[i];
      var entries = Array.isArray(list) ? list : (list != null ? [list] : []);
      for (var j = 0; j < entries.length; j++) {
        var e = entries[j];
        var t = null;
        if (typeof e === 'string') t = cleanText(decodeEntities(e));
        else if (e && typeof e === 'object') {
          t = cleanText(decodeEntities(ddcValue(e)));
          if (!t && typeof e.name === 'string') t = cleanText(decodeEntities(e.name));
        } else if (e != null) t = cleanText(decodeEntities(String(e)));
        if (t && !out.includes(t)) out.push(t);
        if (out.length >= 100) return out;
      }
    }
    return out;
  }

  // (Photo extraction lives in extractDdcPhotos above — the old
  // ddcPhotos helper read only item.images / item.photos through a
  // ddcValue that could not unwrap the entries' `uri` field, which
  // is exactly how the real photos were lost.)

  /* ------------------------------------------------------------------
     normalizeDdcItem — June's normalizeDdcVehicle, re-aimed at the
     current /push row shape with the v1 rules layered on:
       - make/model/trim/title pass through decodeEntities;
       - price walks June's candidate chain, but EACH candidate must
         pass sanePrice on its own — a "Please Call" residue figure
         ($129/$250) in internetPrice must not shadow a real
         askingPrice further down the chain; no surviving candidate
         means price: null;
       - enrichment fields ride along (see below);
       - June's msrp and rawDdcId are NEVER emitted — /push upserts
         rows verbatim and PostgREST rejects unknown columns.
     Returns null when the item has no VIN (the database keys on VIN).
     The row carries internal account_id / account_name fields for
     store attribution; toPushRow strips them before sending, exactly
     like v1's seller_id.
     ------------------------------------------------------------------ */
  function normalizeDdcItem(item, source) {
    if (!item || typeof item !== 'object') return null;
    var origin = 'https://' + source.site;

    var vin = cleanText(ddcValue(item.vin || getDdcAttribute(item, 'vin')));
    if (!vin) return null;

    var condRaw = normalizeCondition(item.condition || item.type || '');
    var condition = condRaw === 'unknown' ? source.condition : condRaw;
    var year = toInt(ddcValue(item.year || getDdcAttribute(item, 'year')));
    var make = cleanText(decodeEntities(ddcValue(item.make || getDdcAttribute(item, 'make'))));
    var model = cleanText(decodeEntities(ddcValue(item.model || getDdcAttribute(item, 'model'))));
    var trim = cleanText(decodeEntities(ddcValue(item.trim || item.gvTrim || getDdcAttribute(item, 'trim'))));
    var title = [year, make, model, trim].filter(Boolean).join(' ')
      || cleanText(decodeEntities(ddcValue(item.title || item.marketingTitle)));

    var pricing = item.trackingPricing || {};
    var priceCandidates = [pricing.internetPrice, item.internetPrice, pricing.askingPrice, item.askingPrice, item.salePrice, pricing.salePrice, pricing.retailValue];
    var price = null;
    for (var ci = 0; ci < priceCandidates.length; ci++) {
      var cand = toInt(ddcValue(priceCandidates[ci]));
      if (cand === null) continue;
      var sane = sanePrice(cand, condition);
      if (sane !== null) { price = sane; break; }
    }

    var miles = firstInt(item.mileage, item.odometer, getDdcAttribute(item, 'odometer'), getDdcAttribute(item, 'mileage'));
    var photos = extractDdcPhotos(item, origin);
    var photoUrl = photos.length ? photos[0] : null;
    var vehicleUrl = findDdcVehicleUrl(item, origin);
    var accountId = cleanText(ddcValue(item.accountId || getDdcAttribute(item, 'accountId')));
    var accountName = cleanText(ddcValue(item.accountName || getDdcAttribute(item, 'accountName')));

    var row = {
      vin: vin,
      account_id: accountId,
      account_name: accountName,
      stock_number: cleanText(ddcValue(item.stockNumber || item.stock || getDdcAttribute(item, 'stockNumber'))),
      condition: condition,
      source: condition,
      year: toInt(year), make: make, model: model, trim: trim,
      title: title,
      price: price,
      mileage: condition === 'new' ? (miles != null ? toInt(miles) : 0) : toInt(miles),
      photo_url: photoUrl,
      vehicle_url: vehicleUrl,
      is_active: true
    };

    /* Enrichment — the DDC payload already carries the detail-page
       fields (the Dec 7 migration columns; the same key set the
       worker's parseVDP produces), so one DDC run delivers base data
       AND enrichment together. Keys are emitted only when non-empty.
       mpg_city / mpg_hwy are NOT emitted: the June attribute request
       list carries no MPG fields, so those stay with VDP enrichment.
       drivetrain is DDC's human text ('4WD', 'Four Wheel Drive', …),
       cleaned but NOT forced into the VDP parser's enum. */
    var engine = cleanText(decodeEntities(ddcValue(item.engine || getDdcAttribute(item, 'engine'))));
    if (engine) row.engine = engine;
    var transmission = cleanText(decodeEntities(ddcValue(item.transmission || getDdcAttribute(item, 'transmission'))));
    if (transmission) row.transmission = transmission;
    var drivetrain = cleanText(decodeEntities(ddcValue(item.driveLine || item.drivetrain || getDdcAttribute(item, 'driveLine'))));
    if (drivetrain) row.drivetrain = drivetrain;
    var bodyStyle = cleanText(decodeEntities(ddcValue(item.bodyStyle || getDdcAttribute(item, 'bodyStyle'))));
    if (bodyStyle) row.body_style = bodyStyle;
    var extColor = cleanText(decodeEntities(ddcValue(item.exteriorColor || item.extColor || getDdcAttribute(item, 'exteriorColor') || getDdcAttribute(item, 'extColor'))));
    if (extColor) row.exterior_color = extColor;
    var intColor = cleanText(decodeEntities(ddcValue(item.interiorColor || item.intColor || getDdcAttribute(item, 'interiorColor') || getDdcAttribute(item, 'intColor'))));
    if (intColor) row.interior_color = intColor;

    var features = ddcFeatures(item);
    if (features.length) row.features = features;

    // Always emitted — the array, or null when the payload carried
    // no usable photo. A null clears any graphic an earlier buggy
    // run stored in the photos column instead of leaving it live.
    row.photos = photos.length ? photos : null;

    row.store = storeForDdc(row, source);
    return row;
  }

  /* ------------------------------------------------------------------
     DDC widget config — per-domain siteId / pageIds / facet suffix.
     Springdale's constants are June's, LIVE-VERIFIED 2026-12-07.
     CDJR's siteId is patterned from its December-proven Dealer.com
     account ID (pageIds follow June's naming pattern). Farmington
     has NO entry: its siteId is unknown, so discovery is the only
     path there and failure lands in 'config-missing' + SRP fallback.
     Discovery runs first on every domain and overrides this table.
     ------------------------------------------------------------------ */
  var DDC_SITE_CONFIGS = {
    'www.springdale-ford.com': {
      siteId: 'springdalefordfd',
      pageIdNew: 'springdalefordfd_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_NEW_V1_1',
      pageIdUsed: 'springdalefordfd_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_USED_V1_1',
      facetSuffix: '1409943706'
    },
    'www.lewischryslerdodge.com': {
      siteId: 'lewischryslerdodgecllc',
      pageIdNew: 'lewischryslerdodgecllc_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_NEW_V1_1',
      pageIdUsed: 'lewischryslerdodgecllc_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_USED_V1_1',
      facetSuffix: null
    }
  };

  /* Config discovery: the ws-inv-data widget's own parameters are
     embedded in the SRP page's HTML / inline scripts. Scan for the
     pageId pattern (which contains the siteId) and the facet
     instance id. Returns null when no pageId is found. */
  function discoverDdcConfig(html) {
    if (!html) return null;
    var found = {};
    var re = /([a-z0-9]+)_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_(NEW|USED)_V1_1/g;
    var m;
    while ((m = re.exec(html)) !== null) {
      if (!found.siteId) found.siteId = m[1];
      if (m[2] === 'NEW' && !found.pageIdNew) found.pageIdNew = m[1] + '_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_NEW_V1_1';
      if (m[2] === 'USED' && !found.pageIdUsed) found.pageIdUsed = m[1] + '_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_USED_V1_1';
    }
    if (!found.siteId) return null;
    if (!found.pageIdNew && found.pageIdUsed) found.pageIdNew = found.pageIdUsed.replace('_AUTO_USED_', '_AUTO_NEW_');
    if (!found.pageIdUsed && found.pageIdNew) found.pageIdUsed = found.pageIdNew.replace('_AUTO_NEW_', '_AUTO_USED_');
    var fm = String(html).match(/INVENTORY_LISTING_DEFAULT_AUTO_(?:NEW|USED):inventory-listing1_(\d+)/);
    found.facetSuffix = fm ? fm[1] : null;
    return found;
  }

  /* June's request body, parameterized on the discovered/configured
     widget config. facetInstanceId is included only when a suffix is
     known (Springdale's constant, or a discovered one) — it is that
     site's widget instance id and a wrong one is worse than none. */
  function buildDdcBody(config, condition, start) {
    var isUsed = condition === 'used';
    var listingConfigId = isUsed ? 'auto-used' : 'auto-new';
    var pageAlias = isUsed ? 'INVENTORY_LISTING_DEFAULT_AUTO_USED' : 'INVENTORY_LISTING_DEFAULT_AUTO_NEW';
    var body = {
      siteId: config.siteId,
      locale: 'en_US',
      device: 'DESKTOP',
      pageAlias: pageAlias,
      pageId: isUsed ? config.pageIdUsed : config.pageIdNew,
      windowId: 'inventory-data-bus2',
      widgetName: 'ws-inv-data',
      inventoryParameters: { start: [String(start)] },
      preferences: {
        pageSize: '24',
        'listing.config.id': listingConfigId,
        'listing.boost.order': 'account,make,model,bodyStyle,trim,optionCodes,modelCode,fuelType',
        removeEmptyFacets: 'true',
        removeEmptyConstraints: 'true',
        'required.display.sets': 'TITLE,IMAGE_ALT,IMAGE_TITLE,PRICE,FEATURED_ITEMS,CALLOUT,LISTING,HIGHLIGHTED_ATTRIBUTES,SUPPLEMENTAL_TITLE',
        'required.display.attributes': 'accountCity,accountCountry,accountId,accountName,accountState,accountZipcode,askingPrice,attributes,bed,bodyStyle,cab,categoryName,certified,classification,classificationName,comments,daysOnLot,doors,driveLine,engine,engineSize,equipment,extColor,exteriorColor,fuelType,hideInternetPrice,id,incentives,intColor,interiorColor,internetComments,internetPrice,inventoryDate,invoicePrice,key,location,make,marketingTitle,mileage,model,modelCode,msrp,odometer,oemSerialNumber,optionCodes,options,packageCode,parent,parentId,paymentMonthly,payments,primary_image,retailValue,salePrice,status,stockNumber,transmission,trim,type,uuid,video,vin,warrantyDescription,year',
        geoLocationEnabled: 'false',
        showFranchiseVehiclesOnly: 'true',
        sorts: 'year,odometer,internetPrice',
        sortsTitles: 'YEAR,MILEAGE,PRICE',
        removeOdometerOnNew: 'true'
      },
      includePricing: true,
      flags: {
        'vcda-js-environment': 'live',
        'ws-itemlist-service-version': 'v5',
        'ws-inv-data-model-version': 'v1',
        'ws-inv-data-fetch-timeout': 30000,
        'ws-inv-data-fetch-retries': 2
      }
    };
    if (config.facetSuffix) body.preferences.facetInstanceId = pageAlias + ':inventory-listing1_' + config.facetSuffix;
    return body;
  }

  async function fetchDdcPage(source, config, start) {
    var lastErr = null;
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        var res = await fetch('https://' + source.site + DDC_ENDPOINT_PATH, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', 'accept': 'application/json, text/plain, */*' },
          body: JSON.stringify(buildDdcBody(config, source.condition, start))
        });
        if (res.ok) return await res.json();
        lastErr = new Error('DDC HTTP ' + res.status + ' at start ' + start);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('DDC request failed at start ' + start);
  }

  /* Collect one source via the DDC data service, with the fallback
     rules from the header of this section. Returns
     { vehicles, error, api: { mode, totalCount, note } }. */
  async function collectSourceDdc(source, progress) {
    // 1 — widget config: discover from the site's own SRP first (the
    // page we're standing on when it IS this source's site, else a
    // fetched SRP), then the built-in constants table.
    var config = null;
    var configHow = '';
    var pageHtml = null;
    if (typeof document !== 'undefined' && typeof location !== 'undefined' && location.hostname === source.site && document.documentElement) {
      pageHtml = document.documentElement.outerHTML;
    }
    if (!pageHtml) {
      try {
        pageHtml = await fetchPageHtml('https://' + source.site + '/' + source.condition + '-inventory/index.htm?start=0');
      } catch (e) { /* discovery is best-effort */ }
    }
    if (pageHtml) {
      config = discoverDdcConfig(pageHtml);
      if (config) configHow = 'discovered from the page';
    }
    if (!config && DDC_SITE_CONFIGS[source.site]) {
      config = DDC_SITE_CONFIGS[source.site];
      configHow = 'built-in constants';
    }
    if (!config) {
      var miss = await collectSource(source, progress);
      return {
        vehicles: miss.vehicles, error: miss.error,
        api: { mode: 'config-missing', totalCount: null, note: 'no DDC widget config discovered or known for ' + source.site + ' — SRP mode used' }
      };
    }

    // 2 — paginate the data service until pageInfo.totalCount is
    // covered (trusting pageInfo.pageSize when present).
    var all = [];
    var seen = new Set();
    var unknown = [];
    var total = null;
    var pageSize = DDC_PAGE_SIZE;
    var start = 0;
    var pages = 0;
    var error = null;
    var firstPage = true;
    while (pages < DDC_MAX_PAGES) {
      var data;
      try {
        data = await fetchDdcPage(source, config, start);
      } catch (e) {
        if (firstPage) {
          var fb1 = await collectSource(source, progress);
          return {
            vehicles: fb1.vehicles, error: fb1.error,
            api: { mode: 'srp-fallback', totalCount: null, note: 'DDC request failed (' + (e && e.message || e) + ') — SRP mode used' }
          };
        }
        error = 'DDC stopped at start ' + start + ': ' + (e && e.message || e) + ' — keeping the ' + all.length + ' vehicles already collected';
        break;
      }
      if (!data || !Array.isArray(data.inventory)) {
        if (firstPage) {
          var fb2 = await collectSource(source, progress);
          return {
            vehicles: fb2.vehicles, error: fb2.error,
            api: { mode: 'srp-fallback', totalCount: null, note: 'DDC response had no inventory array — SRP mode used' }
          };
        }
        error = 'DDC response at start ' + start + ' had no inventory array — keeping the ' + all.length + ' vehicles already collected';
        break;
      }
      firstPage = false;
      if (data.pageInfo) {
        if (data.pageInfo.totalCount != null && Number(data.pageInfo.totalCount) >= 0) total = Number(data.pageInfo.totalCount);
        var ps = parseInt(data.pageInfo.pageSize, 10);
        if (ps > 0) pageSize = ps;
      }
      if (!data.inventory.length) break; // empty page — done (totalCount 0 is a success state)
      var fresh = 0;
      for (var i = 0; i < data.inventory.length; i++) {
        var row = normalizeDdcItem(data.inventory[i], source);
        if (!row || seen.has(row.vin)) continue;
        seen.add(row.vin);
        all.push(row);
        fresh++;
        if (row.account_id && !ACCOUNT_STORES[row.account_id] && !unknown.includes('accountId ' + row.account_id)) {
          unknown.push('accountId ' + row.account_id);
        }
        if (row.account_name && !storeFromAccountName(row.account_name) && !(row.account_id && ACCOUNT_STORES[row.account_id])
            && !unknown.includes('accountName "' + row.account_name + '"')) {
          unknown.push('accountName "' + row.account_name + '"');
        }
      }
      pages++;
      if (progress) progress({ type: 'page', source: source, page: pages, pages: total != null ? Math.ceil(total / pageSize) : pages, count: all.length });
      if (!fresh) break; // page repeated — end of feed
      if (total != null && all.length >= total) break;
      start += pageSize;
    }
    var note = 'config ' + configHow;
    if (unknown.length) note += '; UNKNOWN accounts (store used a fallback): ' + unknown.join(', ');
    return {
      vehicles: all,
      error: error,
      api: { mode: error ? 'ddc-failed' : 'ddc', totalCount: total, note: note }
    };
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
     Internal attribution fields are stripped right before sending —
     exactly like the worker's own import path does — because the
     vehicles table has no seller_id / account_id / account_name
     columns; the values have already done their job by then (they
     set each row's store). A failed batch retries once and is then
     reported, never silently dropped.
     ------------------------------------------------------------------ */
  function toPushRow(v) {
    var row = Object.assign({}, v);
    delete row.seller_id;
    delete row.account_id;
    delete row.account_name;
    return row;
  }

  async function pushVehicles(vehicles, progress) {
    var pushed = 0;
    var failures = [];
    var rejected = [];
    var batches = Math.ceil(vehicles.length / BATCH_SIZE);
    for (var i = 0; i < vehicles.length; i += BATCH_SIZE) {
      var batchNo = i / BATCH_SIZE + 1;
      var batch = vehicles.slice(i, i + BATCH_SIZE).map(toPushRow);
      var ok = false;
      var detail = '';
      var batchRejected = [];
      for (var attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          var res = await fetch(PUSH_URL, {
            method: 'POST',
            headers: { 'x-import-secret': IMPORT_SECRET, 'Content-Type': 'application/json' },
            body: JSON.stringify(batch)
          });
          if (res.ok) {
            var j = await res.json().catch(function () { return {}; });
            batchRejected = Array.isArray(j.failed) ? j.failed.map(function (f) {
              return {
                vin: f && f.vin ? String(f.vin) : null,
                error: String(f && f.error || 'rejected by the importer').slice(0, 200)
              };
            }) : [];
            rejected = rejected.concat(batchRejected);
            pushed += (typeof j.pushed === 'number' ? j.pushed : batch.length - batchRejected.length);
            ok = true;
          } else {
            detail = 'HTTP ' + res.status;
          }
        } catch (e) {
          detail = String(e && e.message || e);
        }
      }
      if (!ok) failures.push({ batch: batchNo, count: batch.length, error: detail });
      if (progress) progress({
        type: 'push', batch: batchNo, batches: batches, ok: ok, count: batch.length,
        error: detail, rejected: batchRejected, rejectedCount: batchRejected.length
      });
    }
    return { pushed: pushed, failures: failures, rejected: rejected };
  }

  /* ------------------------------------------------------------------
     Run a list of sources end to end: collect each, push each.
     Returns a summary object (also what the Mac runner logs).
     ------------------------------------------------------------------ */
  async function runSources(sources, progress, opts) {
    var summary = { sources: [], totalCollected: 0, totalPushed: 0, totalRejected: 0, failures: [], rejected: [], stores: {}, photoGuard: null };
    var pending = []; // { source, entry, vehicles } — pushed after the guard
    // Phase 1 — collect every source first. The shared-photo guard
    // needs the whole run's rows in hand before anything is pushed:
    // a graphic is only provably shared once every source has spoken.
    for (var s = 0; s < sources.length; s++) {
      var source = sources[s];
      if (progress) progress({ type: 'source-start', source: source });
      var collected = await collectSourceDdc(source, progress);
      // Per-store breakdown of what this source collected — the
      // group portals mix every store's vehicles into one stream,
      // so the store split (from each row's attributed store) is
      // the only way to see coverage per store in the summary.
      var storeCounts = {};
      for (var vi = 0; vi < collected.vehicles.length; vi++) {
        var storeName = collected.vehicles[vi].store || '(unattributed)';
        storeCounts[storeName] = (storeCounts[storeName] || 0) + 1;
        summary.stores[storeName] = (summary.stores[storeName] || 0) + 1;
      }
      var entry = {
        source: source.site + '/' + source.condition,
        label: source.label || source.site + ' ' + source.condition,
        collected: collected.vehicles.length,
        stores: storeCounts,
        pushed: 0,
        rejected: [],
        error: collected.error || null,
        failures: [],
        api: collected.api || null
      };
      if (progress) progress({ type: 'api-status', source: source, api: entry.api });
      summary.sources.push(entry);
      summary.totalCollected += entry.collected;
      pending.push({ source: source, entry: entry, vehicles: collected.vehicles });
    }
    // Phase 2 — the cross-vehicle shared-photo guard over ALL rows.
    var allRows = [];
    for (var p = 0; p < pending.length; p++) allRows.push(...pending[p].vehicles);
    summary.photoGuard = applySharedPhotoGuard(allRows);
    if (progress) progress({ type: 'photo-guard', guard: summary.photoGuard });
    // The extension page's gallery pass needs the collected rows
    // themselves; opt-in only, so the Mac runner's logged summary
    // stays small.
    if (opts && opts.keepVehicles) summary.vehicles = allRows;
    // Phase 3 — push each source's (now guarded) rows.
    for (var q = 0; q < pending.length; q++) {
      var pend = pending[q];
      var pentry = pend.entry;
      if (pend.vehicles.length) {
        var res = await pushVehicles(pend.vehicles, progress);
        pentry.pushed = res.pushed;
        pentry.failures = res.failures;
        pentry.rejected = res.rejected || [];
        summary.failures = summary.failures.concat(res.failures.map(function (f) {
          return { source: pentry.source, batch: f.batch, count: f.count, error: f.error };
        }));
        summary.rejected = summary.rejected.concat(pentry.rejected.map(function (f) {
          return { source: pentry.source, vin: f.vin, error: f.error };
        }));
        summary.totalRejected += pentry.rejected.length;
      }
      summary.totalPushed += pentry.pushed;
      if (progress) progress({ type: 'source-done', source: pend.source, entry: pentry });
    }
    return summary;
  }

  // Collect + push whatever sources belong to the page we're on.
  async function runForCurrentHost(progress) {
    var host = (typeof location !== 'undefined' && location.hostname) || '';
    var sources = SOURCES_BY_HOST[host];
    if (!sources) {
      return { error: 'This is not a supported dealer site (' + (host || 'unknown host') + '). Open one of: ' + Object.keys(SOURCES_BY_HOST).join(', '), sources: [], totalCollected: 0, totalPushed: 0, totalRejected: 0, failures: [], rejected: [], stores: {}, photoGuard: null };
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
      } else if (evt.type === 'api-status') {
        var a = evt.api || {};
        ui.line('  inventory via: ' + (a.mode || 'unknown') + (a.totalCount != null ? ' — ' + a.totalCount + ' vehicles listed' : '') + (a.note ? ' — ' + a.note : ''), a.mode === 'ddc' ? '#9fd89f' : '#ffb060');
      } else if (evt.type === 'photo-guard') {
        var g = evt.guard || {};
        if (g.droppedUrls) ui.line('  photo guard: dropped ' + g.droppedUrls + ' shared graphic URL(s) from ' + g.affectedVehicles + ' vehicle(s)', '#ffb060');
      } else if (evt.type === 'push') {
        if (evt.ok) {
          ui.line('  pushed batch ' + evt.batch + '/' + evt.batches + ' (' + evt.count + ' vehicles) ✓');
          if (evt.rejected && evt.rejected.length) {
            var firstPushRejection = evt.rejected[0];
            ui.line('  ' + evt.rejected.length + ' rejected (first: ' + (firstPushRejection.vin || 'unknown VIN') + ' — ' + firstPushRejection.error + ')', '#ffb060');
          }
        } else ui.line('  BATCH ' + evt.batch + '/' + evt.batches + ' FAILED (' + evt.error + ') — ' + evt.count + ' vehicles NOT pushed', '#ff8080');
      } else if (evt.type === 'source-done') {
        var e = evt.entry;
        if (e.error) ui.line('  stopped early: ' + e.error, '#ffb060');
        var rejectedNote = '';
        if (e.rejected && e.rejected.length) {
          var firstRejection = e.rejected[0];
          rejectedNote = ' — ' + e.rejected.length + ' rejected (first: ' + (firstRejection.vin || 'unknown VIN') + ' — ' + firstRejection.error + ')';
        }
        ui.line('  collected ' + e.collected + ', pushed ' + e.pushed + rejectedNote + (e.failures.length ? ' — ' + e.failures.length + ' batch(es) failed' : ''), e.failures.length || (e.rejected && e.rejected.length) ? '#ff8080' : '#9fd89f');
        if (e.stores) {
          var storeParts = Object.keys(e.stores).sort().map(function (k) { return k + ': ' + e.stores[k]; });
          if (storeParts.length) ui.line('  stores collected — ' + storeParts.join(' · '));
        }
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
      } else if (summary.failures.length || (summary.rejected && summary.rejected.length)) {
        ui.line('DONE WITH ERRORS — collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + (summary.totalRejected ? ', ' + summary.totalRejected + ' rejected' : '') + '. See the lines above for details.', '#ff8080');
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
    DISABLED_SOURCES_BY_HOST: DISABLED_SOURCES_BY_HOST,
    decodeEntities: decodeEntities,
    sanePrice: sanePrice,
    storeFor: storeFor,
    parseCards: parseCards,
    collectSource: collectSource,
    ACCOUNT_STORES: ACCOUNT_STORES,
    storeFromAccountName: storeFromAccountName,
    normalizeDdcItem: normalizeDdcItem,
    isBlockedPhotoUrl: isBlockedPhotoUrl,
    isUsablePhotoUrl: isUsablePhotoUrl,
    extractDdcPhotos: extractDdcPhotos,
    findDdcPhotoUrl: findDdcPhotoUrl,
    applySharedPhotoGuard: applySharedPhotoGuard,
    storedPhotoCount: storedPhotoCount,
    extractVdpPhotos: extractVdpPhotos,
    planGalleryTargets: planGalleryTargets,
    mergeGalleryPhotos: mergeGalleryPhotos,
    buildPhotoUpdateRow: buildPhotoUpdateRow,
    RUN_LOCK_KEY: RUN_LOCK_KEY,
    RUN_LOCK_STALE_MS: RUN_LOCK_STALE_MS,
    isRunLockFresh: isRunLockFresh,
    acquireRunLock: acquireRunLock,
    refreshRunLock: refreshRunLock,
    releaseRunLock: releaseRunLock,
    shouldAutoRun: shouldAutoRun,
    runGalleryPass: runGalleryPass,
    runSharedGalleryQueue: runSharedGalleryQueue,
    galleryQueuePost: galleryQueuePost,
    buildDdcBody: buildDdcBody,
    discoverDdcConfig: discoverDdcConfig,
    DDC_SITE_CONFIGS: DDC_SITE_CONFIGS,
    collectSourceDdc: collectSourceDdc,
    toPushRow: toPushRow,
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
