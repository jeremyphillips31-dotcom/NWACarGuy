/* =====================================================================
   NWA Car Guy — browser inventory collector
   =====================================================================
   Runs INSIDE a real Chrome browser on the Lewis Automotive dealer
   sites. The dealer sites block server-side fetching, so the
   collection happens here, in the page, and the finished vehicle
   rows are pushed to the nwacarguy.com importer:

       POST https://nwa-inventory-importer.jeremyphillips31.workers.dev/push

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
    if (typeof value === 'object') return String(value.value || value.displayValue || value.label || value.href || value.src || value.url || '');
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

  function findDdcPhotoUrl(item, origin) {
    var direct = ddcValue(item.photoUrl || item.image || item.thumbnail || item.primary_image || item.primaryImage);
    if (direct) return stripThumb(absoluteUrl(direct, origin));
    var found = findNestedString(item, function (s) { return /\.(jpg|jpeg|png|webp)(\?|$)/i.test(s); });
    return found ? stripThumb(absoluteUrl(found, origin)) : null;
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

  // Photo list from a DDC item's images / photos arrays (string or
  // {url|src|href} entries), lead photo first, thumb_ stripped,
  // deduped, capped at 40 (matching the worker's enrichment cap).
  function ddcPhotos(item, photoUrl, origin) {
    var out = [];
    function add(u) {
      var t = stripThumb(absoluteUrl(ddcValue(u), origin));
      if (t && !out.includes(t)) out.push(t);
    }
    add(photoUrl); // lead photo first, always
    var lists = [item.images, item.photos];
    for (var i = 0; i < lists.length; i++) {
      if (!Array.isArray(lists[i])) continue;
      for (var j = 0; j < lists[i].length; j++) add(lists[i][j]);
    }
    return out.slice(0, 40);
  }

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
    var photoUrl = findDdcPhotoUrl(item, origin);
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

    var photos = ddcPhotos(item, photoUrl, origin);
    if (photos.length) row.photos = photos;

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
  async function runSources(sources, progress) {
    var summary = { sources: [], totalCollected: 0, totalPushed: 0, totalRejected: 0, failures: [], rejected: [], stores: {} };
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
      if (collected.vehicles.length) {
        var res = await pushVehicles(collected.vehicles, progress);
        entry.pushed = res.pushed;
        entry.failures = res.failures;
        entry.rejected = res.rejected || [];
        summary.failures = summary.failures.concat(res.failures.map(function (f) {
          return { source: entry.source, batch: f.batch, count: f.count, error: f.error };
        }));
        summary.rejected = summary.rejected.concat(entry.rejected.map(function (f) {
          return { source: entry.source, vin: f.vin, error: f.error };
        }));
        summary.totalRejected += entry.rejected.length;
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
      return { error: 'This is not a supported dealer site (' + (host || 'unknown host') + '). Open one of: ' + Object.keys(SOURCES_BY_HOST).join(', '), sources: [], totalCollected: 0, totalPushed: 0, totalRejected: 0, failures: [], rejected: [], stores: {} };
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
