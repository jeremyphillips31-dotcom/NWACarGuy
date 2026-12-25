// NWA Car Guy — inventory importer Worker
// =========================================
// Runs on a cron (see wrangler.toml, every 6 hours) and can also be triggered
// manually:  POST /import  with header  x-import-secret: <IMPORT_SECRET>
// Fallback:  POST /push    with header  x-import-secret: <IMPORT_SECRET>
//            and a JSON array of vehicle objects in the LIVE Supabase
//            vehicles shape (stock_number, is_active, photo_url,
//            vehicle_url, store, ...) — used when the dealer sites block
//            server-side fetching and the data has to be collected
//            through a real browser instead.
// Enrichment: after each part's base upsert, the part spends its leftover
//            subrequest budget fetching vehicle detail pages (VDPs) for a
//            rotating slice of its vehicles and stores the photo gallery,
//            colors, engine/transmission/drivetrain, body style, MPG and
//            the features list (columns added by
//            supabase/migrations/2026-12-07-vehicle-enrichment.sql).
//            Manual kick: POST /enrich?part=<part> with the same secret.
//            Enrichment is strictly best-effort — it can never break or
//            block the base import.
// Site rebuild: the site's SEO static vehicle pages are generated at
//            Pages build time from Supabase, so they refresh only when
//            the site rebuilds. POST /rebuild-site (same secret) fires
//            the Pages deploy hook in the PAGES_DEPLOY_HOOK_URL secret;
//            the '15 */6 * * *' cron also fires it when any active
//            vehicle's updated_at moved within the last 13 hours.
//
// Sources (Dealer.com sites, server-rendered SRP pages, 24 vehicles/page):
//   - springdale-ford.com new+used  -> shared feed: Springdale Ford,
//     Lewis Ford Fayetteville, Lewis CDJR (used)
//   - lewischryslerdodge.com new    -> Lewis CDJR new inventory
//   - lewisfarmington.com new+used  -> Lewis Automotive Farmington
//
// Store attribution comes from the city in each vehicle's detail-page URL
// slug (springdale / fayetteville / farmington). Fayetteville is split
// Ford vs CDJR by make. NOTE: the parser is defensive (several fallbacks)
// but should be calibrated once against a captured SRP page — Dealer.com
// changes markup periodically.

const PAGE_SIZE = 24;
const MAX_PAGES_PER_SOURCE = 60; // safety stop

const SOURCES = [
  { site: 'www.springdale-ford.com', condition: 'new', feed: 'shared' },
  { site: 'www.springdale-ford.com', condition: 'used', feed: 'shared' },
  { site: 'www.lewischryslerdodge.com', condition: 'new', feed: 'cdjr' },
  { site: 'www.lewisfarmington.com', condition: 'new', feed: 'farmington' }
];

const CDJR_MAKES = ['chrysler', 'dodge', 'jeep', 'ram'];

const STORES = {
  springdale: 'Springdale Ford',
  farmington: 'Lewis Automotive Farmington',
  fayettevilleFord: 'Lewis Ford Fayetteville',
  fayettevilleCdjr: 'Lewis Chrysler Dodge Jeep Ram'
};

const SELLER_STORES = {
  springdalefordfd: 'Springdale Ford',
  lewisfordfd: 'Lewis Ford Fayetteville',
  lewischryslerdodgecllc: 'Lewis Chrysler Dodge Jeep Ram'
};

function storeFor(vehicle, feed) {
  if (vehicle.seller_id && SELLER_STORES[vehicle.seller_id]) return SELLER_STORES[vehicle.seller_id];
  const slug = (vehicle.vehicle_url || '').toLowerCase();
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

const VIN_RE = /\b[A-HJ-NPR-Z0-9]{17}\b/;

function text(html) {
  return html.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

// Dealer.com JSON-LD carries raw HTML entities in some names
// (e.g. trim "Lariat&reg;"). Decode at ingest so stored data is clean.
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', trade: '™', copy: '©', deg: '°', mdash: '—', ndash: '–', hellip: '…' };
function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === '#') {
      const code = (body[1] === 'x' || body[1] === 'X') ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : m;
  });
}

// Dealer.com computes offers.price as base price − savings + dealer
// packages + Service & Handling fee. For units the dealer has not priced
// (base shows as "Please Call"), the JSON-LD still emits a number: just
// the add-on residue — $379/$1,000/$1,500 on new units, $129 (Ford) /
// $250 (CDJR) on used. There is no real selling price anywhere else in
// the feed for those units, so treat plainly impossible prices as
// missing (null) and let the site render "Call or text for price".
function sanePrice(price, condition) {
  if (price == null || !(Number(price) > 0)) return null;
  const p = Number(price);
  if (condition === 'new' && p < 5000) return null;
  if (condition === 'used' && p < 500) return null;
  return p;
}

// Applied to every row right before upsert, so both the SRP parser and
// the /push fallback path store clean names and sane prices. The price
// is only touched when the row actually carries one — enrichment rows
// (vin + detail fields only) must never null out a stored price.
function coerceFormattedInteger(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : undefined;
  if (typeof value !== 'string') return undefined;
  const match = value.replace(/[,\s]/g, '').match(/^[+-]?\d+(?:\.\d+)?/);
  if (!match) return undefined;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? Math.round(parsed) : undefined;
}

function cleanVehicle(v) {
  const out = { ...v };
  for (const f of ['make', 'model', 'trim', 'title']) {
    if (typeof out[f] === 'string') out[f] = decodeEntities(out[f]);
  }
  if ('price' in out) out.price = sanePrice(out.price, (out.condition || '').toLowerCase());
  if ('year' in out) {
    const year = coerceFormattedInteger(out.year);
    if (year !== undefined) out.year = year;
  }
  if ('mileage' in out) {
    const mileage = coerceFormattedInteger(out.mileage);
    out.mileage = mileage === undefined ? null : mileage;
  }
  return out;
}

function parseCards(html, source) {
  // Primary strategy (calibrated 2026-12-03): Dealer.com SRPs embed a
  // schema.org CollectionPage JSON-LD block with one Product/Car entry
  // per vehicle — VIN, stock #, price, photo, mileage, VDP url.
  const vehicles = [];
  let total = null;
  const seen = new Set();
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map(x => x[1]);
  for (const raw of blocks) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { continue; }
    const items = data && data.about && data.about.offers && data.about.offers.itemOffered;
    if (!Array.isArray(items)) continue;
    const tm = String(data.description || '').match(/inventory of ([\d,]+) vehicles/i);
    if (tm) total = Number(tm[1].replace(/,/g, ''));
    for (const it of items) {
      const vin = it.vehicleIdentificationNumber;
      if (!vin || seen.has(vin)) continue;
      seen.add(vin);
      const condRaw = String(it.itemCondition || '');
      const condition = condRaw.includes('Used') ? 'used' : (condRaw.includes('New') ? 'new' : source.condition);
      const year = it.vehicleModelDate ? Number(it.vehicleModelDate) : null;
      const make = it.brand && it.brand.name ? decodeEntities(it.brand.name) : null;
      const model = it.model ? decodeEntities(it.model) : null;
      // Trim: whatever the name has left after "<New|Used> <year> <make> <model>".
      let trim = null;
      if (it.name && year && make && model) {
        let rest = decodeEntities(it.name).replace(/^(New|Used|Certified( Pre-Owned)?)\s+/i, '');
        rest = rest.replace(new RegExp('^' + year + '\\s+'), '');
        rest = rest.replace(new RegExp('^' + make.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+', 'i'), '');
        rest = rest.replace(new RegExp('^' + model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'i'), '');
        trim = rest.trim() || null;
      }
      const price = it.offers && it.offers.price ? Number(it.offers.price) : null;
      const miles = it.mileageFromOdometer && it.mileageFromOdometer.value != null ? Number(it.mileageFromOdometer.value) : null;
      const sellerId = it.offers && it.offers.seller && it.offers.seller['@id']
        ? String(it.offers.seller['@id']).split('#').pop() : null;
      vehicles.push({
        vin,
        seller_id: sellerId,
        stock_number: it.sku || null,
        condition,
        source: condition,
        year, make, model, trim,
        title: [year, make, model, trim].filter(Boolean).join(' ') || null,
        price: sanePrice(price, condition),
        mileage: condition === 'new' ? (miles != null ? miles : 0) : miles,
        photo_url: it.image ? String(it.image).replace(/thumb_/g, '') : null,
        vehicle_url: it.url || null,
        is_active: true
      });
    }
  }
  for (const v of vehicles) v.store = storeFor(v, source.feed);
  return { vehicles, total };
}

async function fetchSource(source) {
  const all = [];
  let error = null;
  let expectedPages = MAX_PAGES_PER_SOURCE;
  for (let page = 0; page < expectedPages; page++) {
    const url = `https://${source.site}/${source.condition}-inventory/index.htm?start=${page * PAGE_SIZE}`;
    let res;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' }
      });
    } catch (e) {
      error = `fetch threw: ${e.message}`;
      break;
    }
    if (!res.ok) { error = `HTTP ${res.status}`; break; }
    let html = await res.text();
    let parsed = parseCards(html, source);
    if (!parsed.vehicles.length && page > 0) {
      // Intermittent bot-stub page: retry this page once before giving up.
      const res2 = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' } });
      if (res2.ok) { html = await res2.text(); parsed = parseCards(html, source); }
    }
    if (parsed.total != null) expectedPages = Math.min(MAX_PAGES_PER_SOURCE, Math.ceil(parsed.total / PAGE_SIZE));
    if (!parsed.vehicles.length) break;
    const fresh = parsed.vehicles.filter(v => !all.some(a => a.vin === v.vin));
    if (!fresh.length) break; // page repeated — end of feed
    all.push(...parsed.vehicles);
  }
  return { vehicles: all, error };
}

async function postVehicleBatch(env, batch) {
  const url = `${(env.SUPABASE_URL || '').trim()}/rest/v1/vehicles?on_conflict=vin`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: (env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
      Authorization: `Bearer ${(env.SUPABASE_SERVICE_ROLE_KEY || '').trim()}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates'
    },
    body: JSON.stringify(batch)
  });
  if (!res.ok) throw new Error(`Supabase upsert failed ${res.status}: ${await res.text()}`);
}

function upsertErrorText(e) {
  return String(e && e.message || e).slice(0, 200);
}

// Isolation for a batch that fails as a whole: split it in half and
// retry each half, recursing down to single rows. One bad row in a
// 100-row chunk is isolated in ~15 subrequests — the previous
// row-by-row fallback burned one subrequest per row, blew through
// the free-plan ceiling of 50 subrequests per Worker invocation, and
// left most of the chunk unattempted (its rows came back rejected
// with the limit error instead of their real error). Halves that
// succeed whole are done; only genuinely unwritable single rows land
// in failed, carrying their own error.
async function upsertIsolating(env, batch) {
  try {
    await postVehicleBatch(env, batch);
    return { pushed: batch.length, failed: [] };
  } catch (err) {
    if (batch.length === 1) {
      return { pushed: 0, failed: [{ vin: batch[0].vin || null, error: upsertErrorText(err) }] };
    }
    const mid = Math.ceil(batch.length / 2);
    const left = await upsertIsolating(env, batch.slice(0, mid));
    const right = await upsertIsolating(env, batch.slice(mid));
    return { pushed: left.pushed + right.pushed, failed: left.failed.concat(right.failed) };
  }
}

// Gallery guard: a write must never SHRINK a vehicle's stored photo
// gallery. The collector's base pass carries only the lead photo, so a
// cold full pass — e.g. the first run after the runner laptop restarts
// — used to overwrite 20+ photo galleries with a single image, and the
// gallery harvest then spent hours refilling them (seen live
// 2026-12-09: 913 vehicles dropped to <=1 photo in one restart pass).
// Rule, applied to every batch right before it is posted: when the
// stored gallery is longer than the incoming photos array, keep the
// stored photos + photo_url. A row may opt out with
// photos_force: true (intentional gallery clears); the flag is
// stripped here — it is not a table column. Fails open: if the stored
// state cannot be read, the batch goes through unguarded rather than
// blocking the import.
// Blocked-graphic strip (2026-12-10): every incoming gallery is run
// through galleryRealPhotos before it is stored, so a dealer graphic
// on the blocklist can never (re)enter a stored gallery — even from a
// collector build that predates a marker. A blocked lead photo_url is
// replaced with the first real gallery photo (or null when the row
// has no real photo at all).
function stripBlockedGalleryPhotos(batch) {
  for (const row of batch) {
    if (!row || !('photos' in row)) continue;
    if (Array.isArray(row.photos)) {
      row.photos = galleryRealPhotos({ photos: row.photos, photo_url: null });
    }
    if (row.photo_url && typeof row.photo_url === 'string' &&
        !galleryRealPhotos({ photos: [], photo_url: row.photo_url }).length) {
      row.photo_url = Array.isArray(row.photos) && row.photos.length ? row.photos[0] : null;
    }
  }
}

async function applyGalleryGuard(env, batch) {
  const vins = [];
  for (const row of batch) {
    if (row.photos_force === true) row.__photosForce = true;
    delete row.photos_force;
    if (row && row.vin && 'photos' in row) vins.push(row.vin);
  }
  if (!vins.length) return;
  let stored;
  try {
    const rows = await sbFetch(env, `/rest/v1/vehicles?select=vin,photos,photo_url&vin=in.(${vins.join(',')})`);
    stored = new Map(rows.map(r => [r.vin, r]));
  } catch (e) {
    return;
  }
  for (const row of batch) {
    const force = row.__photosForce;
    delete row.__photosForce;
    if (force || !row.vin || !('photos' in row)) continue;
    const cur = stored.get(row.vin);
    if (!cur) continue;
    const have = Array.isArray(cur.photos) ? cur.photos.length : 0;
    const incoming = Array.isArray(row.photos) ? row.photos.length : 0;
    if (have > incoming) {
      row.photos = cur.photos;
      row.photo_url = cur.photo_url;
    }
  }
}

async function supabaseUpsert(env, vehicles) {
  let pushed = 0;
  const failed = [];
  const notes = [];
  for (let i = 0; i < vehicles.length; i += 100) {
    // Stamp the June-era seen/scanned columns alongside updated_at.
    // The current pipeline never wrote them, so last_seen_at froze at
    // each row's insert date and read as a dead feed (Dec 22, 2026
    // misdiagnosis). One stamp per chunk keeps the three identical.
    const stamp = new Date().toISOString();
    const batch = vehicles.slice(i, i + 100).map(v => ({ ...cleanVehicle(v), updated_at: stamp, last_seen_at: stamp, last_scanned_at: stamp }));
    // PostgREST bulk upserts reject the whole request unless every
    // object in the array carries the IDENTICAL key set ("All object
    // keys must match"). Collector rows are sparse by design —
    // enrichment fields are emitted only when non-empty — so used
    // batches arrived heterogeneous and every chunk was rejected,
    // which is what actually burned the subrequest budget in the
    // fallback. Normalize each chunk: union of keys across its rows,
    // any missing key filled with null on every row.
    const keyUnion = new Set();
    for (const row of batch) for (const k of Object.keys(row)) keyUnion.add(k);
    for (const row of batch) for (const k of keyUnion) if (!(k in row)) row[k] = null;
    stripBlockedGalleryPhotos(batch);
    await applyGalleryGuard(env, batch);
    try {
      await postVehicleBatch(env, batch);
      pushed += batch.length;
    } catch (chunkError) {
      // A malformed row can make PostgREST reject the entire chunk.
      // Record WHY the chunk failed before isolating — that original
      // error is the diagnostic; without it the fallback flies blind.
      notes.push(`chunk failed (${batch.length} rows): ${upsertErrorText(chunkError)}`);
      if (batch.length === 1) {
        failed.push({ vin: batch[0].vin || null, error: upsertErrorText(chunkError) });
        continue;
      }
      const res = await upsertIsolating(env, batch);
      pushed += res.pushed;
      failed.push(...res.failed);
    }
  }
  return { pushed, failed, notes };
}

/* ------------------------------------------------------------ enrichment
   The SRP feed carries one lead photo and basic fields only. The detail
   page (VDP) for each vehicle has the full gallery, the overview specs
   (colors, engine, transmission, drivetrain, fuel economy) and the full
   specifications/feature list. Each import part enriches a rotating
   slice of its own vehicles after its base upsert, sized to stay inside
   the free-plan 50-subrequest ceiling alongside the SRP fetches:
   never-enriched vehicles first (newest inventory first), then the
   stalest enrichments (>48h) as budget allows. A vehicle only gets its
   enriched_at stamp on a successful parse, so blocked/failed pages are
   retried on later cycles. Before the enrichment migration runs, the
   candidate query fails (unknown column) and enrichment quietly no-ops.
------------------------------------------------------------------------- */
const BROWSER_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' };

const ENRICH_BUDGET = { 'shared-new': 14, 'shared-used': 20, 'cdjr': 30, 'farmington': 30 };
const ENRICH_SLICES = {
  'shared-new': 'condition=eq.new&store=in.("Springdale Ford","Lewis Ford Fayetteville")',
  'shared-used': 'condition=eq.used',
  'cdjr': 'condition=eq.new&store=eq.Lewis Chrysler Dodge Jeep Ram',
  'farmington': 'store=eq.Lewis Automotive Farmington'
};

function ldJsonBlocks(html) {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map(x => x[1]);
}

// Find the vehicle object inside a VDP's JSON-LD (top level, @graph,
// mainEntity, or nested item), preferring an exact VIN match.
function findVehicleObject(html, vin) {
  for (const raw of ldJsonBlocks(html)) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { continue; }
    const objs = [];
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      objs.push(o);
      if (o['@graph']) walk(o['@graph']);
      if (o.mainEntity) walk(o.mainEntity);
      if (o.item) walk(o.item);
    };
    walk(data);
    const typed = objs.filter(o => /car|vehicle|product/i.test(String(o['@type'] || '')) || o.vehicleIdentificationNumber);
    if (!typed.length) continue;
    return typed.find(o => vin && o.vehicleIdentificationNumber === vin) || typed[0];
  }
  return null;
}

function ldString(x) {
  if (x == null) return null;
  if (typeof x === 'string') return decodeEntities(x).trim() || null;
  if (typeof x === 'object') {
    if (x.name) return decodeEntities(String(x.name)).trim() || null;
    if (x['@type']) {
      const tail = String(x['@type']).split('/').pop().replace(/Configuration$/, '');
      return tail || null;
    }
  }
  return null;
}

function parseMpgPair(s) {
  const m = String(s || '').match(/(\d{1,3})\s*\/\s*(\d{1,3})/);
  return m ? { city: Number(m[1]), hwy: Number(m[2]) } : null;
}

const OVERVIEW_LABELS = ['Exterior Color', 'Interior Color', 'Fuel Economy', 'Transmission', 'Drivetrain', 'Engine', 'Body Style', 'Odometer', 'MPG City', 'MPG Highway', 'City MPG', 'Highway MPG', 'VIN', 'Stock Number', 'Trim', 'MSRP', 'Price'];

// The VDP overview is a label/value list ("Exterior Color: Red, Interior
// Color: Mesa, Fuel Economy: 17/23 MPG City/Hwy, ..."). Strip a window of
// the page around it to plain text, locate every known label in it, and
// take each value as the text between its label and the next one — this
// survives both the "Label Value" markup form and the comma-separated
// "Label, Value," text form.
function overviewValue(html, label) {
  const anchor = html.search(/Exterior Color/i);
  if (anchor < 0) return null;
  const plain = text(html.slice(Math.max(0, anchor - 300), anchor + 4000));
  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hits = [];
  for (const l of OVERVIEW_LABELS) {
    const m = plain.match(new RegExp('\\b' + escRe(l) + '\\b', 'i'));
    if (m) hits.push({ label: l, start: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.start - b.start);
  const i = hits.findIndex(h => h.label === label);
  if (i < 0) return null;
  const from = hits[i].end;
  const to = i + 1 < hits.length ? hits[i + 1].start : Math.min(plain.length, from + 90);
  let val = plain.slice(from, to).replace(/^[\s:,]+/, '').replace(/[\s,]+$/, '').trim();
  if (i + 1 >= hits.length) {
    // Last label in the overview: its value runs into whatever section
    // follows on the page. Cut it at the first section-heading word.
    const cut = val.search(/\b(Specifications|Features|Equipment|Notes|Description|Highlights|Warranty|Disclaimer)\b/i);
    if (cut > 0) val = val.slice(0, cut).replace(/[\s,]+$/, '').trim();
  }
  return val && val.length <= 120 ? decodeEntities(val) : null;
}

function extractFeatures(html) {
  const heads = [...html.matchAll(/<(h2|h3|h4)[^>]*>([\s\S]*?)<\/\1>/gi)];
  let region = null;
  for (const h of heads) {
    const t = text(h[2]).toLowerCase();
    if (/full specifications|specifications|standard features|features|equipment/.test(t)) {
      region = html.slice(h.index, h.index + 80000);
      break;
    }
  }
  if (!region) return [];
  const nextHead = region.slice(20).search(/<h2|<h3/i);
  if (nextHead > 0) region = region.slice(0, nextHead + 20);
  const items = [...region.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
    .map(m => decodeEntities(text(m[1])))
    .filter(s => s.length >= 2 && s.length <= 160);
  const seen = new Set();
  const out = [];
  for (const s of items) {
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 80) break;
  }
  // A handful of items or fewer means we matched the wrong list on the
  // page (nav, footer) — the real specifications list runs to dozens.
  return out.length >= 5 ? out : [];
}

function dedupePhotos(urls) {
  const seen = new Map();
  for (const raw of urls) {
    if (!raw) continue;
    const u = String(raw).replace(/&amp;/g, '&').replace(/thumb_/g, '');
    const file = u.split('/').pop().split('?')[0];
    if (!file || !/\.(jpe?g|png)$/i.test(file)) continue;
    if (!seen.has(file)) seen.set(file, u);
  }
  return [...seen.values()];
}

// Parse one VDP page into the enrichment columns. Returns null when the
// page yielded nothing useful (bot stub, sold-vehicle redirect, ...),
// so the caller leaves enriched_at unset and the vehicle is retried.
function parseVDP(html, vehicle) {
  const out = {
    photos: null, exterior_color: null, interior_color: null,
    engine: null, transmission: null, drivetrain: null,
    body_style: null, mpg_city: null, mpg_hwy: null, features: null
  };
  const ld = findVehicleObject(html, vehicle.vin);
  const ldPhotos = [];
  if (ld) {
    const imgs = Array.isArray(ld.image) ? ld.image : (ld.image ? [ld.image] : []);
    for (const im of imgs) {
      const u = typeof im === 'string' ? im : (im && im.url);
      if (u) ldPhotos.push(u);
    }
    out.exterior_color = ldString(ld.color);
    out.interior_color = ldString(ld.vehicleInteriorColor) || ldString(ld.interiorColor);
    const eng = ld.vehicleEngine;
    if (typeof eng === 'string') out.engine = decodeEntities(eng).trim() || null;
    else if (eng && typeof eng === 'object') {
      out.engine = [eng.engineDisplacement, eng.name || eng.engineType].filter(Boolean).join(' ').trim() || null;
      if (out.engine) out.engine = decodeEntities(out.engine);
    }
    out.transmission = ldString(ld.vehicleTransmission);
    const dwc = ld.driveWheelConfiguration;
    if (typeof dwc === 'string') {
      const tail = dwc.split('/').pop().replace(/Configuration$/, '');
      out.drivetrain = ({ FourWheelDrive: '4WD', AllWheelDrive: 'AWD', FrontWheelDrive: 'FWD', RearWheelDrive: 'RWD' })[tail] || decodeEntities(dwc).trim() || null;
    } else {
      out.drivetrain = ldString(dwc);
    }
    const body = ldString(ld.bodyType) || (typeof ld.category === 'string' && !ld.category.includes('/') ? ldString(ld.category) : null);
    out.body_style = body;
    if (ld.fuelEfficiency) {
      const pair = parseMpgPair(ld.fuelEfficiency) || (() => {
        const c = String(ld.fuelEfficiency).match(/(\d{1,3})\s*(?:mpg\s*)?city/i);
        const h = String(ld.fuelEfficiency).match(/(\d{1,3})\s*(?:mpg\s*)?(?:highway|hwy)/i);
        return (c || h) ? { city: c ? Number(c[1]) : null, hwy: h ? Number(h[1]) : null } : null;
      })();
      if (pair) { out.mpg_city = pair.city; out.mpg_hwy = pair.hwy; }
    }
    if (Array.isArray(ld.additionalProperty)) {
      for (const p of ld.additionalProperty) {
        if (!p || typeof p !== 'object') continue;
        const name = String(p.name || '').toLowerCase();
        const value = p.value != null ? String(p.value).trim() : '';
        if (!value) continue;
        if (!out.exterior_color && /exterior/.test(name)) out.exterior_color = decodeEntities(value);
        else if (!out.interior_color && /interior/.test(name)) out.interior_color = decodeEntities(value);
        else if (!out.engine && /engine/.test(name)) out.engine = decodeEntities(value);
        else if (!out.transmission && /transmission/.test(name)) out.transmission = decodeEntities(value);
        else if (!out.drivetrain && /drivetrain|drive type/.test(name)) out.drivetrain = decodeEntities(value);
        else if (!out.body_style && /body/.test(name)) out.body_style = decodeEntities(value);
        else if (/fuel|mpg/.test(name)) {
          const pair = parseMpgPair(value);
          if (pair) { if (out.mpg_city == null) out.mpg_city = pair.city; if (out.mpg_hwy == null) out.mpg_hwy = pair.hwy; }
          else if (/city/.test(name) && out.mpg_city == null && /^\d{1,3}$/.test(value)) out.mpg_city = Number(value);
          else if (/highway|hwy/.test(name) && out.mpg_hwy == null && /^\d{1,3}$/.test(value)) out.mpg_hwy = Number(value);
        }
      }
    }
  }
  // HTML overview fallbacks for anything the JSON-LD did not carry.
  if (!out.exterior_color) out.exterior_color = overviewValue(html, 'Exterior Color');
  if (!out.interior_color) out.interior_color = overviewValue(html, 'Interior Color');
  if (!out.transmission) out.transmission = overviewValue(html, 'Transmission');
  if (!out.drivetrain) out.drivetrain = overviewValue(html, 'Drivetrain');
  if (!out.engine) out.engine = overviewValue(html, 'Engine');
  if (!out.body_style) out.body_style = overviewValue(html, 'Body Style');
  if (out.mpg_city == null || out.mpg_hwy == null) {
    const pair = parseMpgPair(overviewValue(html, 'Fuel Economy'));
    if (pair) {
      if (out.mpg_city == null) out.mpg_city = pair.city;
      if (out.mpg_hwy == null) out.mpg_hwy = pair.hwy;
    }
  }
  const features = extractFeatures(html);
  if (features.length) {
    out.features = features;
    if (out.mpg_city == null || out.mpg_hwy == null) {
      for (const f of features) {
        const c = f.match(/Fuel Consumption:\s*City:\s*(\d{1,3})/i);
        const h = f.match(/Fuel Consumption:\s*Highway:\s*(\d{1,3})/i);
        if (c && out.mpg_city == null) out.mpg_city = Number(c[1]);
        if (h && out.mpg_hwy == null) out.mpg_hwy = Number(h[1]);
      }
    }
  }
  const htmlPhotos = [...html.matchAll(/https?:\/\/pictures\.dealer\.com\/[^\s"'<>\\]+/gi)].map(m => m[0]);
  out.photos = dedupePhotos([vehicle.photo_url, ...ldPhotos, ...htmlPhotos]).slice(0, 40);
  const specCount = ['exterior_color', 'interior_color', 'engine', 'transmission', 'drivetrain', 'body_style'].filter(k => out[k]).length;
  if (out.photos.length <= 1 && specCount === 0 && !out.features) return null;
  if (!out.photos.length) out.photos = null;
  return out;
}

async function fetchVDP(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers: BROWSER_HEADERS });
      if (!res.ok) continue;
      const html = await res.text();
      // The Akamai bot stub is a few hundred bytes; a real VDP is large
      // and always carries dealer photo URLs or JSON-LD.
      if (html.length > 8000 && (html.includes('pictures.dealer.com') || html.includes('ld+json'))) return html;
    } catch (e) { /* retry once, then give up on this vehicle */ }
  }
  return null;
}

async function supabaseSelect(env, query) {
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = (env.SUPABASE_URL || '').trim();
  const res = await fetch(`${base}/rest/v1/vehicles?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  });
  if (!res.ok) throw new Error(`Supabase select failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function enrichPart(env, part) {
  const budget = ENRICH_BUDGET[part] || 10;
  const slice = ENRICH_SLICES[part];
  if (!slice) return { attempted: 0, enriched: 0, note: `unknown part ${part}` };
  const enc = s => encodeURIComponent(s).replace(/%3A/g, ':');
  const sliceQ = slice.split('&').map(kv => { const i = kv.indexOf('='); return `${kv.slice(0, i)}=${enc(kv.slice(i + 1))}`; }).join('&');
  const cols = 'select=vin,vehicle_url,photo_url';
  const fresh = await supabaseSelect(env, `${cols}&is_active=eq.true&enriched_at=is.null&${sliceQ}&order=first_seen_at.desc.nullslast,id.desc&limit=${budget}`);
  let candidates = Array.isArray(fresh) ? fresh : [];
  if (candidates.length < budget) {
    const cutoff = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const stale = await supabaseSelect(env, `${cols}&is_active=eq.true&enriched_at=lt.${enc(cutoff)}&${sliceQ}&order=enriched_at.asc&limit=${budget - candidates.length}`);
    if (Array.isArray(stale)) candidates = candidates.concat(stale);
  }
  const rows = [];
  let attempted = 0;
  for (const cand of candidates) {
    if (!cand.vehicle_url) continue;
    attempted++;
    const html = await fetchVDP(cand.vehicle_url);
    if (!html) continue;
    const parsed = parseVDP(html, cand);
    if (!parsed) continue;
    rows.push({ vin: cand.vin, ...parsed, enriched_at: new Date().toISOString() });
  }
  if (rows.length) await supabaseUpsert(env, rows);
  return { attempted, enriched: rows.length };
}

async function deactivateStale(env) {
  // Anything active but not refreshed by an upsert in 13 hours is gone
  // (sold/removed) — but ONLY when a real refresh has actually landed
  // inside that window. Inventory no longer imports on a fixed schedule;
  // it refreshes when the browser collector runs, which may skip days.
  // Fail-safe gate: count vehicles refreshed within the window first.
  // If fewer than 400 are fresh, no full refresh has landed recently,
  // so patch NOTHING — otherwise a skipped day would deactivate the
  // entire site 13 hours later.
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = (env.SUPABASE_URL || '').trim();
  const cutoff = new Date(Date.now() - 13 * 3600 * 1000).toISOString();
  const countRes = await fetch(`${base}/rest/v1/vehicles?is_active=eq.true&updated_at=gte.${cutoff}`, {
    method: 'HEAD',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Prefer: 'count=exact'
    }
  });
  if (!countRes.ok) throw new Error(`Supabase freshness count failed ${countRes.status}`);
  const freshCount = parseInt((countRes.headers.get('content-range') || '').split('/')[1], 10) || 0;
  if (freshCount < 400) return 0;
  const patch = await fetch(`${base}/rest/v1/vehicles?is_active=eq.true&updated_at=lt.${cutoff}`, {
    method: 'PATCH',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify({ is_active: false })
  });
  if (!patch.ok) throw new Error(`Supabase deactivate failed ${patch.status}: ${await patch.text()}`);
  const rows = await patch.json();
  return rows.length;
}

async function runImport(env, subset, partName) {
  const all = [];
  const perSource = {};
  const errors = {};
  const sources = subset ? SOURCES.filter(s => subset.includes(`${s.site}/${s.condition}`)) : SOURCES;
  for (const source of sources) {
    const { vehicles, error } = await fetchSource(source);
    perSource[`${source.site}/${source.condition}`] = vehicles.length;
    if (error) errors[`${source.site}/${source.condition}`] = error;
    all.push(...vehicles);
  }
  const byVin = new Map();
  for (const v of all) byVin.set(v.vin, v);
  const vehicles = [...byVin.values()];
  if (!vehicles.length) {
    // Safety: a run that fetched nothing must NEVER deactivate the
    // existing inventory (that would blank the site on a blocked run).
    return { imported: 0, perSource, errors, note: 'no vehicles fetched' };
  }
  const unknownSellers = [...new Set(vehicles.filter(v => v.seller_id && !SELLER_STORES[v.seller_id]).map(v => v.seller_id))];
  for (const v of vehicles) delete v.seller_id;
  await supabaseUpsert(env, vehicles);
  // Enrichment rides along on part runs only (a full manual import is
  // already at the subrequest ceiling). Strictly best-effort: any
  // failure — including the enrichment columns not existing yet — is
  // reported in the result and never fails the import.
  let enrich = null;
  if (partName && ENRICH_SLICES[partName]) {
    try {
      enrich = await enrichPart(env, partName);
    } catch (e) {
      enrich = { error: String(e && e.message || e) };
    }
  }
  return { imported: vehicles.length, perSource, errors, unknownSellers, enrich };
}

// Free-plan Workers allow 50 subrequests per invocation, so the import
// runs in parts (one cron expression each) instead of one giant sweep.
const PARTS = {
  'shared-new': ['www.springdale-ford.com/new'],
  'shared-used': ['www.springdale-ford.com/used'],
  'cdjr': ['www.lewischryslerdodge.com/new'],
  'farmington': ['www.lewisfarmington.com/new']
};
const CRON_PARTS = {
  '15 */6 * * *': 'shared-new',
  '27 */6 * * *': 'shared-used',
  '39 */6 * * *': 'cdjr',
  '47 */6 * * *': 'farmington',
  '55 */6 * * *': 'deactivate'
};

function authorized(request, env) {
  return env.IMPORT_SECRET && request.headers.get('x-import-secret') === env.IMPORT_SECRET.trim();
}

/* ------------------------------------------------------------ trade inbox
   Server-rendered private page for Jeremy: every lead with its trade
   photos. See the /inbox route in the fetch handler for the linkage
   rules. Photos are served through short-lived signed URLs minted with
   the service role; nothing here is reachable without INBOX_KEY.
------------------------------------------------------------------------- */
function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const SHOT_LABELS = {
  'vin': 'VIN barcode', 'odometer': 'Odometer', 'front': 'Front',
  'front34-driver': 'Front 3/4 — driver side', 'driver-profile': 'Driver side profile',
  'rear34-driver': 'Rear 3/4 — driver side', 'rear': 'Rear', 'interior': 'Interior',
  'rear34-passenger': 'Rear 3/4 — passenger side', 'passenger-profile': 'Passenger side profile',
  'front34-passenger': 'Front 3/4 — passenger side', 'wheel': 'Front wheel and tire'
};
function shotLabel(fileName) {
  const base = fileName.replace(/\.(jpe?g|png)$/i, '');
  if (SHOT_LABELS[base]) return SHOT_LABELS[base];
  const dmg = base.match(/^damage-(\d+)$/);
  if (dmg) return `Damage close-up ${dmg[1]}`;
  return base;
}

async function sbFetch(env, path, opts = {}) {
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = (env.SUPABASE_URL || '').trim();
  const res = await fetch(`${base}${path}`, { ...opts, headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`Supabase ${path.split('?')[0]} failed ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/* ------------------------------------------------------ lead auto-text
   POST /lead-text: the site calls this right after a trade lead lands
   in Supabase. To keep the endpoint from being usable to text arbitrary
   numbers, it only sends when a lead with text_consent = true and a
   matching phone number was created in the last 10 minutes. The text
   itself goes out through Twilio (A2P campaign on the messaging
   service) from the dedicated business number — never Jeremy's cell.
   Secrets: TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN, plus
   TWILIO_MESSAGING_SERVICE_SID (preferred) or TWILIO_FROM_NUMBER. */
function normalizeUsPhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  return `+1${digits}`;
}

// Dealership holidays count as non-working days for the appraisal
// promise, same as Sundays: New Year's Day (Jan 1), Independence Day
// (Jul 4), Thanksgiving (4th Thursday of November), Christmas Day
// (Dec 25). Dates are America/Chicago calendar dates. Saturdays stay
// working days. Mirrors isCtHoliday() in site/src/main.js.
function isCtHoliday(year, month, day, weekday) {
  if (month === 1 && day === 1) return true;   // New Year's Day
  if (month === 7 && day === 4) return true;   // Independence Day
  if (month === 12 && day === 25) return true; // Christmas Day
  if (month === 11 && weekday === 'Thu' && day >= 22 && day <= 28) return true; // Thanksgiving
  return false;
}

// Mirrors timingPromise() in site/src/main.js — same America/Chicago
// rules (no appraisals Sundays, dealership holidays, or after 6 PM)
// and the same wording.
function tradeTimingPromise(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hour12: false,
    year: 'numeric', month: 'numeric', day: 'numeric'
  }).formatToParts(now);
  const get = t => parts.find(p => p.type === t).value;
  const weekday = get('weekday'); // Sun, Mon, ...
  const hour = Number(get('hour')) % 24;
  const year = Number(get('year')), month = Number(get('month')), day = Number(get('day'));
  const workingToday = weekday !== 'Sun' && !isCtHoliday(year, month, day, weekday);
  if (workingToday && hour < 18) return 'by the end of today';
  // Roll forward one Chicago calendar day at a time to the next
  // working day, keeping the established phrasing pattern.
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const FULL = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday' };
  const cursor = new Date(Date.UTC(year, month - 1, day));
  for (let i = 0; i < 10; i++) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const y = cursor.getUTCFullYear(), m = cursor.getUTCMonth() + 1, d = cursor.getUTCDate();
    const wd = WD[cursor.getUTCDay()];
    if (wd === 'Sun' || isCtHoliday(y, m, d, wd)) continue;
    if (i === 0 && wd !== 'Mon') return 'first thing tomorrow morning';
    return `first thing ${FULL[wd]} morning`;
  }
  return 'first thing tomorrow morning';
}

async function sendLeadTextAck(env, body) {
  const to = normalizeUsPhone(body && body.phone);
  if (!to) return { status: 400, payload: { error: 'phone could not be normalized to a US number' } };
  // Consent gate: a fresh, consenting lead with this number must exist.
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  let leads;
  try {
    leads = await sbFetch(env, `/rest/v1/leads?select=phone,created_at&text_consent=eq.true&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=50`);
  } catch (e) {
    return { status: 502, payload: { error: `consent check failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const match = (Array.isArray(leads) ? leads : []).some(l => normalizeUsPhone(l.phone) === to);
  if (!match) return { status: 403, payload: { error: 'no recent consenting lead' } };
  const sid = (env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (env.TWILIO_AUTH_TOKEN || '').trim();
  if (!sid || !token) return { status: 503, payload: { error: 'twilio not configured' } };
  const text = `Hey, this is Jeremy with NWA Car Guy — got your trade info, thank you. A real manager appraises every trade, so I'll text you an actual number we can write a check for ${tradeTimingPromise()}. If you need me before then, call or text me at 479-409-7545.`;
  const form = new URLSearchParams({ To: to, Body: text });
  const messagingServiceSid = (env.TWILIO_MESSAGING_SERVICE_SID || '').trim();
  if (messagingServiceSid) form.set('MessagingServiceSid', messagingServiceSid);
  else form.set('From', (env.TWILIO_FROM_NUMBER || '').trim() || '+14792654770');
  let res, data;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
    data = await res.json().catch(() => ({}));
  } catch (e) {
    return { status: 502, payload: { error: `Twilio request failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  if (!res.ok) {
    return { status: 502, payload: { error: String((data && data.message) || `Twilio error ${res.status}`).slice(0, 200) } };
  }
  return { status: 200, payload: { sent: true, sid: data.sid || null } };
}

/* -------------------------------------------------- owner lead alert
   POST /lead-alert: the site calls this right after a guided
   trade-photo submission completes (lead inserted + photos
   uploaded), and Jeremy gets a text on his own direct number —
   before this, a submitted trade sat in the Inbox until he happened
   to open it. This is Jeremy alerting himself, not a customer text,
   so there is no consent gate; the anti-abuse gate is the lead
   itself: the caller must name the id of a lead that (a) exists,
   (b) has source = 'trade-photos', and (c) was created in the last
   10 minutes. The text is built from that verified lead row, not
   from the request body. Scoped to the photo flow on purpose —
   other lead types already reach Jeremy other ways. */
const JEREMY_ALERT_TO = '+14794097545';

async function sendTwilioText(env, to, text) {
  const sid = (env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (env.TWILIO_AUTH_TOKEN || '').trim();
  if (!sid || !token) return { status: 503, payload: { error: 'twilio not configured' } };
  const form = new URLSearchParams({ To: to, Body: text });
  const messagingServiceSid = (env.TWILIO_MESSAGING_SERVICE_SID || '').trim();
  if (messagingServiceSid) form.set('MessagingServiceSid', messagingServiceSid);
  else form.set('From', (env.TWILIO_FROM_NUMBER || '').trim() || '+14792654770');
  let res, data;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });
    data = await res.json().catch(() => ({}));
  } catch (e) {
    return { status: 502, payload: { error: `Twilio request failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  if (!res.ok) {
    return { status: 502, payload: { error: String((data && data.message) || `Twilio error ${res.status}`).slice(0, 200) } };
  }
  return { status: 200, payload: { sent: true, sid: data.sid || null } };
}

async function sendLeadAlert(env, body) {
  const leadId = String((body && body.lead_id) || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(leadId)) {
    return { status: 400, payload: { error: 'lead_id (uuid) required' } };
  }
  let rows;
  try {
    rows = await sbFetch(env, `/rest/v1/leads?select=id,source,created_at,name,message&id=eq.${encodeURIComponent(leadId)}&limit=1`);
  } catch (e) {
    return { status: 502, payload: { error: `lead check failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const lead = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!lead || lead.source !== 'trade-photos') {
    return { status: 403, payload: { error: 'no matching trade-photo lead' } };
  }
  if (Date.now() - Date.parse(lead.created_at) > 10 * 60 * 1000) {
    return { status: 403, payload: { error: 'lead is not fresh' } };
  }
  const message = String(lead.message || '');
  const vehicleMatch = message.match(/^Trade photos for (.+?)\.\s+Submitted/);
  const vehicle = vehicleMatch ? vehicleMatch[1] : '';
  const photoCount = (message.match(/uploaded to trade-photos\//g) || []).length;
  const text = `New trade lead from the photo tool: ${lead.name || '(no name)'}${vehicle ? ` — ${vehicle}` : ''}. ${photoCount} photo${photoCount === 1 ? '' : 's'} in the Trade Inbox.`;
  const sent = await sendTwilioText(env, JEREMY_ALERT_TO, text);
  if (sent.status !== 200) return sent;
  return { status: 200, payload: { sent: true, sid: sent.payload.sid } };
}

/* -------------------------------------------------- card save alert
   POST /card-save: the digital business card (/card) calls this
   right after a visitor taps "Save my contact". Jeremy gets a text
   on his own direct number — a saved contact is the card's whole
   point, and before this it would have sat silently in site_events.
   Like /lead-alert there is no consent gate (the text goes to
   Jeremy himself); the anti-abuse gate is the event itself, checked
   with the service role:
   - the caller must name a session_id that has a real contact_save
     row in site_events created in the last 5 minutes (a bare POST
     with no matching event texts nothing);
   - one alert per session per day: a session whose earlier saves
     already produced an alert does not re-alert;
   - a burst guard: more than 3 saves from one session inside the
     fresh window reads as a double-tap/bot, not a person;
   - a flood cap: more than 10 card saves across all sessions in
     the last hour pauses alerting (events still land in analytics).
   Card opens and call/text taps never alert — saves only. */
async function sendCardSaveAlert(env, body) {
  const sessionId = String((body && body.session_id) || '');
  if (!sessionId || sessionId.length > 100) {
    return { status: 400, payload: { error: 'session_id required' } };
  }
  const now = Date.now();
  const since24 = new Date(now - 24 * 3600 * 1000).toISOString();
  const freshCutoff = now - 5 * 60 * 1000;
  const hourCutoff = now - 3600 * 1000;
  let rows;
  try {
    rows = await sbFetch(env, `/rest/v1/site_events?select=created_at,session_id&event_type=eq.contact_save&created_at=gte.${encodeURIComponent(since24)}&order=created_at.asc&limit=1000`);
  } catch (e) {
    return { status: 502, payload: { error: `event check failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const events = Array.isArray(rows) ? rows : [];
  const mine = events.filter(r => r.session_id === sessionId);
  const fresh = mine.filter(r => Date.parse(r.created_at) >= freshCutoff);
  if (!fresh.length) {
    return { status: 403, payload: { error: 'no matching contact save' } };
  }
  if (fresh.length > 3) {
    return { status: 200, payload: { alerted: false, reason: 'burst from one session' } };
  }
  if (mine.length > fresh.length) {
    return { status: 200, payload: { alerted: false, reason: 'already alerted for this session' } };
  }
  const lastHour = events.filter(r => Date.parse(r.created_at) >= hourCutoff).length;
  if (lastHour > 10) {
    return { status: 200, payload: { alerted: false, reason: 'alert cap reached' } };
  }
  const text = 'New card save: someone just saved your contact info from your digital business card (nwacarguy.com/card).';
  const sent = await sendTwilioText(env, JEREMY_ALERT_TO, text);
  if (sent.status !== 200) return sent;
  return { status: 200, payload: { alerted: true, sid: sent.payload.sid } };
}

/* --------------------------------------------- text-me-the-number
   POST /text-me-the-number: the "Want the out-the-door number in
   writing?" block on every vehicle page (static + SPA) posts here
   with { phone, stock_or_key, page }. The shopper asked for exactly
   one thing — a personal text from Jeremy with the out-the-door
   number — so this endpoint sends NO text to the customer. It
   records a lead (source 'text-the-number') and sends Jeremy ONE
   alert text naming the vehicle and the requester's number; he
   texts them himself. Gates, all checked BEFORE any Twilio call:
   - the phone must normalize to a US 10-digit number;
   - the named vehicle must exist and be active (looked up by stock
     number, or by VIN / VIN last-8 for stockless units);
   - rate limits read from the leads table (last 24h, this source):
     max 1 request per phone per vehicle per day, max 3 per phone
     per day, and a global burst cap of 20 per hour across all
     phones (past the cap, requests 429 and nothing is recorded). */
async function sendTextMeTheNumber(env, body) {
  const to = normalizeUsPhone(body && body.phone);
  if (!to) return { status: 400, payload: { error: 'a valid US mobile number is required' } };
  const key = String((body && body.stock_or_key) || '').trim();
  if (!/^[A-Za-z0-9-]{4,20}$/.test(key)) {
    return { status: 400, payload: { error: 'stock_or_key required' } };
  }
  const page = String((body && body.page) || '').slice(0, 200);
  let vrows;
  try {
    vrows = await sbFetch(env, `/rest/v1/vehicles?select=stock_number,vin,year,make,model,trim,price&is_active=eq.true&or=(stock_number.eq.${encodeURIComponent(key)},vin.like.*${encodeURIComponent(key)})&limit=10`);
  } catch (e) {
    return { status: 502, payload: { error: `vehicle check failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const vehicle = (Array.isArray(vrows) ? vrows : []).find(r =>
    r.stock_number === key || (r.vin && (r.vin === key || r.vin.endsWith(key))));
  if (!vehicle) return { status: 404, payload: { error: 'vehicle not found' } };
  const now = Date.now();
  const since24 = new Date(now - 24 * 3600 * 1000).toISOString();
  let leads;
  try {
    leads = await sbFetch(env, `/rest/v1/leads?select=phone,vehicle_vin,stock_number,created_at&source=eq.text-the-number&created_at=gte.${encodeURIComponent(since24)}&order=created_at.desc&limit=500`);
  } catch (e) {
    return { status: 502, payload: { error: `rate-limit check failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const recent = Array.isArray(leads) ? leads : [];
  const mine = recent.filter(l => normalizeUsPhone(l.phone) === to);
  if (mine.some(l => (vehicle.stock_number && l.stock_number === vehicle.stock_number) ||
                      (vehicle.vin && l.vehicle_vin === vehicle.vin))) {
    return { status: 429, payload: { error: 'already requested for this vehicle today' } };
  }
  if (mine.length >= 3) {
    return { status: 429, payload: { error: 'daily request limit reached for this number' } };
  }
  const lastHour = recent.filter(r => Date.parse(r.created_at) >= now - 3600 * 1000).length;
  if (lastHour >= 20) {
    return { status: 429, payload: { error: 'too many requests right now — try again shortly' } };
  }
  const label = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(' ');
  const message = `Out-the-door number requested from the vehicle page${page ? ` (${page})` : ''}. Jeremy texts this number himself — no automated text was sent to the customer.`;
  try {
    await sbFetch(env, '/rest/v1/leads', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        name: null, phone: to, email: null,
        vehicle_vin: vehicle.vin || null,
        stock_number: vehicle.stock_number || null,
        message, source: 'text-the-number', intent: 'buy',
        text_consent: true, status: 'new'
      })
    });
  } catch (e) {
    return { status: 502, payload: { error: `lead insert failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const pretty = to.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
  const text = `Text-me-the-number: ${label}${vehicle.stock_number ? ` (stock ${vehicle.stock_number})` : ''} — text the out-the-door number to ${pretty} yourself. They asked from the vehicle page; no automated text was sent.`;
  const sent = await sendTwilioText(env, JEREMY_ALERT_TO, text);
  if (sent.status !== 200) return sent;
  return { status: 200, payload: { ok: true } };
}

/* ------------------------------------------------- photo verification
   POST /verify-photo: the guided trade-photo flow on nwacarguy.com
   sends each captured photo here ({ shot, image: base64 JPEG }) after
   its client-side quality checks pass. A Workers AI vision model
   answers a strict YES/NO per shot: is this actually a photo of the
   thing the shot asks for, taken of the real vehicle? The quality
   gate alone (resolution / exposure / blur) happily accepted photos
   of a phone screen as a VIN, an odometer, a front and a side view;
   this endpoint is the gate that checks content. Needs the Workers
   AI binding (env.AI); without it the endpoint returns 503 and the
   site fails closed — the photo is not accepted. */
const VERIFY_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const VERIFY_MAX_BODY = 1572864; // ~1.5MB of JSON, base64 image included
const VERIFY_REASON_34 = "That doesn't look like a corner view of your vehicle yet — stand at the corner, at an angle, and fit the whole vehicle inside the outline.";
const VERIFY_REASON_SIDE = "That doesn't look like the side of your vehicle yet — stand square to the side and fit the whole side inside the outline.";
const VERIFY_SHOTS = {
  vin: {
    subject: 'a vehicle VIN sticker or windshield VIN plate showing a barcode and a 17-character VIN',
    reason: "That doesn't look like a VIN sticker yet — open the driver door and fill the frame with the barcode sticker on the door frame."
  },
  odometer: {
    subject: "a vehicle's instrument cluster or dashboard showing a mileage (odometer) reading",
    reason: "That doesn't look like the dash yet — start the vehicle and fill the frame with the instrument cluster so the mileage reading shows."
  },
  front: {
    subject: 'the front of a real vehicle, seen straight-on from the front',
    reason: "That doesn't look like the front of your vehicle yet — stand square in front of it and fit the whole front inside the outline."
  },
  rear: {
    subject: 'the rear of a real vehicle, seen straight-on from behind',
    reason: "That doesn't look like the back of your vehicle yet — stand square behind it and fit the whole rear inside the outline."
  },
  'driver-profile': { subject: 'the full driver side of a real vehicle, seen square from the side', reason: VERIFY_REASON_SIDE },
  'passenger-profile': { subject: 'the full passenger side of a real vehicle, seen square from the side', reason: VERIFY_REASON_SIDE },
  'front34-driver': { subject: 'a real vehicle seen from its front driver-side corner at a three-quarter angle', reason: VERIFY_REASON_34 },
  'rear34-driver': { subject: 'a real vehicle seen from its rear driver-side corner at a three-quarter angle', reason: VERIFY_REASON_34 },
  'front34-passenger': { subject: 'a real vehicle seen from its front passenger-side corner at a three-quarter angle', reason: VERIFY_REASON_34 },
  'rear34-passenger': { subject: 'a real vehicle seen from its rear passenger-side corner at a three-quarter angle', reason: VERIFY_REASON_34 },
  interior: {
    subject: 'the interior of a real vehicle — front seats and dashboard, seen through an open driver door',
    reason: "That doesn't look like the interior yet — open the driver door wide and photograph the front seats and dash."
  },
  'front-seats': {
    subject: 'the front seats of a real vehicle interior, photographed through the open driver door',
    reason: "That doesn't look like the front seats yet — stand at the open driver door and fit both front seats inside the frame."
  },
  'back-seat': {
    subject: 'the back seat of a real vehicle interior, photographed through the open left rear door',
    reason: "That doesn't look like the back seat yet — stand at the open left rear door and fit the whole back seat inside the frame."
  },
  wheel: {
    subject: 'a close-up of a real vehicle wheel and tire',
    reason: "That doesn't look like a wheel yet — get close to a front wheel so the tire and the wheel fill the frame."
  },
  damage: {
    subject: 'a close-up of damage on a real vehicle — a dent, scratch, crack, or curb rash on the body, wheel, or glass of an actual vehicle',
    reason: "That doesn't look like a close-up of your vehicle yet — get close to the damage so it fills the frame."
  }
};

function verifyPrompt(subject) {
  return `You are checking a photo submitted for a vehicle trade-in appraisal. Answer with exactly YES or NO and nothing else — no explanation, no extra words. Answer YES only if the photo clearly shows ${subject}, photographed directly from the real thing itself. If the photo shows a screen, a photo of a screen, a printed photo, a picture within a picture, or anything other than the real thing itself, answer NO. If the photo shows a different subject, or it is too unclear to be sure, answer NO.`;
}

async function verifyPhoto(env, body) {
  const spec = VERIFY_SHOTS[body && body.shot];
  if (!spec) return { status: 400, payload: { error: 'unknown shot' } };
  const b64 = typeof body.image === 'string'
    ? body.image.replace(/^data:[^,]*,/, '').replace(/\s/g, '')
    : '';
  if (!b64) return { status: 400, payload: { error: 'image (base64) required' } };
  if (!env.AI || typeof env.AI.run !== 'function') {
    return { status: 503, payload: { error: 'verify not configured' } };
  }
  let bytes;
  try {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return { status: 400, payload: { error: 'image is not valid base64' } };
  }
  let out;
  try {
    out = await env.AI.run(VERIFY_MODEL, {
      messages: [
        { role: 'system', content: 'You are a strict photo checker. You answer with exactly YES or NO and nothing else.' },
        { role: 'user', content: verifyPrompt(spec.subject) }
      ],
      image: [...bytes],
      max_tokens: 8
    });
  } catch (e) {
    return { status: 502, payload: { error: `verify failed: ${String(e && e.message || e).slice(0, 160)}` } };
  }
  const text = String((out && (out.response || out.text || out.result)) || (typeof out === 'string' ? out : '')).trim().toUpperCase();
  if (text.startsWith('YES')) return { status: 200, payload: { ok: true } };
  return { status: 200, payload: { ok: false, reason: spec.reason } };
}


/* ------------------------------------------------------ shared gallery queue
   Browser collectors do the dealer-page work, but this Worker owns the
   queue so simultaneous instances cannot start on the same vehicles.
   A claim is a conditional Postgres update: only rows whose lease is
   absent or expired can change owner. If two requests race, row locks
   and the rechecked condition leave each VIN with one worker. Leases
   last 30 minutes and workers heartbeat while processing; a crashed
   worker's unfinished VINs therefore return automatically. At most
   three distinct workers may hold live leases. */
const GALLERY_QUEUE_MAX_WORKERS = 3;
const GALLERY_QUEUE_CHUNK = 25;
const GALLERY_QUEUE_LEASE_MS = 30 * 60 * 1000;
const GALLERY_ATTEMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const GALLERY_BLOCKED_MARKERS = [
  'd845a129e6e99b98b46f206731eabcfbx', 'f45e0082a3a9fab741bc4de6ee065067',
  'logo-certified-autocheck', 'bc218c58c463c342aa3f20ab50d001b5',
  '1a091259aaeba76cf102a9df95d96e8e', '677c3ef6ace73f4b05673702723b8ed4',
  'e72a6b6f6111784d3dbcce1e47bb5ef1', 'e0aaa65314d69296bc4378bfe7dc0a6e',
  'eaf6be31f5220ffccf029b7ce44acaff', '950695eb8d8b69df0ca203888f45761c',
  'b24cfdf485ca1078e57aec993a70efdb',
  // Added 2026-12-10 (second sweep, visually verified): Lewis 80+
  // logo graphics and Lewis Guarantee banner/card graphics (.png).
  'a5cf0079608b49a3b642f0e755da6271', '6efd7ccedf9e44d2ba982cc4efd96494',
  'fcb0b09615054c96a54d147993a3e4b2', '2d59d3ab9cfc4d339e1a6fb01aafe301',
  '31005c19eca244d6aca64e45bf87df5e'
];
function galleryRealPhotos(row) {
  const raw = Array.isArray(row.photos) && row.photos.filter(Boolean).length
    ? row.photos.filter(Boolean) : (row.photo_url ? [row.photo_url] : []);
  return raw.filter(url => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || !/\.(jpg|jpeg|png|webp)(\?|$)/i.test(url)) return false;
    const u = url.toLowerCase();
    if (GALLERY_BLOCKED_MARKERS.some(m => u.includes(m))) return false;
    if (u.includes('/static/') || u.includes('guarantee') || u.includes('warranty')) return false;
    const file = u.split('?')[0].split('/').pop() || '';
    return !file.includes('logo') && !file.includes('button');
  });
}
function galleryWorkerId(body) {
  const id = String(body && body.worker_id || '');
  return /^[A-Za-z0-9._-]{1,80}$/.test(id) ? id : null;
}
function galleryVins(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(String)
    .filter(v => /^[A-Za-z0-9-]{1,32}$/.test(v)))].slice(0, 2000);
}
async function galleryPatch(env, params, patch) {
  const q = new URLSearchParams(params);
  return sbFetch(env, `/rest/v1/vehicles?${q}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify(patch)
  });
}
async function claimGalleryChunk(env, body) {
  const workerId = galleryWorkerId(body);
  if (!workerId) throw new Error('valid worker_id required');
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const chunkSize = Math.max(1, Math.min(GALLERY_QUEUE_CHUNK, Number(body.chunk_size) || GALLERY_QUEUE_CHUNK));
  const excluded = new Set(galleryVins(body.exclude_vins));
  const cols = 'vin,stock_number,store,vehicle_url,photo_url,photos,gallery_claimed_by,gallery_claim_expires_at,gallery_attempted_at';
  const rows = await sbFetch(env, `/rest/v1/vehicles?select=${cols}&is_active=eq.true&limit=2000`);
  const live = r => r.gallery_claimed_by && Date.parse(r.gallery_claim_expires_at || '') > now;
  const activeWorkers = [...new Set(rows.filter(live).map(r => r.gallery_claimed_by))];
  const thin = rows.filter(r => r.vin && r.vehicle_url && galleryRealPhotos(r).length <= 1 &&
    !(Date.parse(r.gallery_attempted_at || '') > now - GALLERY_ATTEMPT_COOLDOWN_MS));
  const candidates = thin.filter(r => !excluded.has(r.vin) && !live(r))
    .sort((a, b) => String(a.vin).localeCompare(String(b.vin)));
  const base = { thin_total: thin.length, claimable: candidates.length,
    active_workers: activeWorkers.length, max_workers: GALLERY_QUEUE_MAX_WORKERS };
  if (!activeWorkers.includes(workerId) && activeWorkers.length >= GALLERY_QUEUE_MAX_WORKERS) {
    return { ...base, vehicles: [], reason: 'workers_full' };
  }
  const byVin = new Map(candidates.map(r => [r.vin, r]));
  const claimed = [];
  for (let i = 0; i < candidates.length && claimed.length < chunkSize;) {
    const take = candidates.slice(i, i + (chunkSize - claimed.length));
    i += take.length;
    const won = await galleryPatch(env, {
      select: cols,
      vin: `in.(${take.map(r => r.vin).join(',')})`,
      or: `(gallery_claim_expires_at.is.null,gallery_claim_expires_at.lte.${nowIso})`
    }, { gallery_claimed_by: workerId,
         gallery_claim_expires_at: new Date(now + GALLERY_QUEUE_LEASE_MS).toISOString() });
    for (const row of Array.isArray(won) ? won : []) if (byVin.has(row.vin)) claimed.push(byVin.get(row.vin));
  }
  claimed.sort((a, b) => String(a.vin).localeCompare(String(b.vin)));
  return { ...base, reason: claimed.length ? 'claimed' : 'empty',
    lease_expires_at: new Date(now + GALLERY_QUEUE_LEASE_MS).toISOString(),
    vehicles: claimed.map(r => { const photos = galleryRealPhotos(r); return {
      vin: r.vin, stock_number: r.stock_number, store: r.store,
      vehicle_url: r.vehicle_url, photo_url: photos[0] || null, photos };
    }) };
}
async function completeGalleryChunk(env, body) {
  const workerId = galleryWorkerId(body);
  if (!workerId) throw new Error('valid worker_id required');
  const attempted = galleryVins(body.attempted_vins);
  const release = galleryVins(body.release_vins).filter(v => !attempted.includes(v));
  let attemptedCount = 0, releasedCount = 0;
  if (attempted.length) {
    const rows = await galleryPatch(env, { select: 'vin', gallery_claimed_by: `eq.${workerId}`,
      vin: `in.(${attempted.join(',')})` },
      { gallery_attempted_at: new Date().toISOString(), gallery_claimed_by: null, gallery_claim_expires_at: null });
    attemptedCount = Array.isArray(rows) ? rows.length : 0;
  }
  if (release.length) {
    const rows = await galleryPatch(env, { select: 'vin', gallery_claimed_by: `eq.${workerId}`,
      vin: `in.(${release.join(',')})` },
      { gallery_claimed_by: null, gallery_claim_expires_at: null });
    releasedCount = Array.isArray(rows) ? rows.length : 0;
  }
  return { attempted: attemptedCount, released: releasedCount };
}
async function heartbeatGalleryChunk(env, body) {
  const workerId = galleryWorkerId(body);
  if (!workerId) throw new Error('valid worker_id required');
  const vins = galleryVins(body.vins);
  if (!vins.length) return { extended: 0 };
  const expires = new Date(Date.now() + GALLERY_QUEUE_LEASE_MS).toISOString();
  const rows = await galleryPatch(env, { select: 'vin', gallery_claimed_by: `eq.${workerId}`,
    vin: `in.(${vins.join(',')})` }, { gallery_claim_expires_at: expires });
  return { extended: Array.isArray(rows) ? rows.length : 0, lease_expires_at: expires };
}

async function listBucketDir(env, prefix) {
  const rows = await sbFetch(env, '/storage/v1/object/list/trade-photos', { method: 'POST', body: JSON.stringify({ prefix, limit: 1000, sortBy: { column: 'name', order: 'asc' } }) });
  return Array.isArray(rows) ? rows : [];
}

const CT_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function relTime(iso) {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

async function renderInbox(env, keyParam) {
  const base = (env.SUPABASE_URL || '').trim();
  const leads = await sbFetch(env, '/rest/v1/leads?select=*&order=created_at.desc&limit=50');
  const root = await listBucketDir(env, '');
  const folders = root.filter(i => !i.metadata).map(i => i.name);
  const folderSet = new Set(folders);
  const folderFiles = new Map();
  async function filesOf(folder) {
    if (!folderFiles.has(folder)) {
      const items = await listBucketDir(env, folder);
      folderFiles.set(folder, items.filter(i => i.metadata).map(i => i.name));
    }
    return folderFiles.get(folder);
  }
  const claimed = new Set();
  const perLead = [];
  for (const lead of leads) {
    const photos = [];
    const seen = new Set();
    // Photos were downloaded & deleted from the Inbox: the paths in
    // the message no longer exist in the bucket, so resolving them
    // would mint signed URLs for missing objects (broken images).
    // The card renders the deleted state instead.
    if (/\[Photos deleted from the Inbox/.test(String(lead.message || ''))) { perLead.push(photos); continue; }
    const addPhoto = (p, label, flagged) => { if (!seen.has(p)) { seen.add(p); photos.push({ path: p, label, flagged }); claimed.add(p); } };
    for (const line of String(lead.message || '').split('\n')) {
      const m = line.match(/^(.+?):\s+uploaded to trade-photos\/(\S+?\.(?:jpe?g|png))(?:\s+—\s+FLAGGED\s*\(([^)]*)\))?/i);
      if (m) addPhoto(m[2], m[1].trim(), m[3] || null);
    }
    const candidates = [];
    if (folderSet.has(lead.id)) candidates.push(lead.id);
    const digits = (lead.phone || '').replace(/[^0-9]/g, '');
    const createdMs = Date.parse(lead.created_at);
    for (const f of folders) {
      const lm = f.match(/^(\d{13})-(\d+)$/);
      if (lm && digits && lm[2] === digits && Math.abs(Number(lm[1]) - createdMs) <= 15 * 60 * 1000) candidates.push(f);
    }
    for (const folder of candidates) {
      for (const fname of await filesOf(folder)) {
        if (/\.(jpe?g|png)$/i.test(fname)) addPhoto(`${folder}/${fname}`, shotLabel(fname), null);
      }
    }
    perLead.push(photos);
  }
  // Folders whose images no lead claimed (orphans / pre-lead uploads).
  // The scan is capped so a growing bucket can never blow the
  // subrequest budget; lead-linked photos above are never capped.
  const unmatched = [];
  let unmatchedNote = '';
  if (folders.length <= 40) {
    for (const f of folders) {
      const files = await filesOf(f);
      const imgs = files.filter(n => /\.(jpe?g|png)$/i.test(n)).map(n => `${f}/${n}`).filter(p => !claimed.has(p));
      if (imgs.length) unmatched.push({ folder: f, paths: imgs });
    }
  } else {
    unmatchedNote = 'Too many photo folders to scan for orphans — showing lead-linked photos only.';
  }
  const allPaths = [...claimed];
  for (const u of unmatched) allPaths.push(...u.paths);
  const signed = new Map();
  if (allPaths.length) {
    const rows = await sbFetch(env, '/storage/v1/object/sign/trade-photos', { method: 'POST', body: JSON.stringify({ expiresIn: 3600, paths: allPaths }) });
    for (const r of rows) if (r && r.signedURL) signed.set(r.path, `${base}/storage/v1${r.signedURL}`);
  }
  const thumb = (p, label, flagged) => {
    const u = signed.get(p);
    if (!u) return '';
    return `<a class="thumb" href="${escHtml(u)}" target="_blank" rel="noopener"><img loading="lazy" src="${escHtml(u)}" alt="${escHtml(label)}"><span class="tlabel">${escHtml(label)}</span>${flagged ? `<span class="tflag">Flagged: ${escHtml(flagged)}</span>` : ''}</a>`;
  };
  const SOURCE_LABELS = { 'trade-widget': 'Trade form', 'trade-photos': 'Photo flow' };
  const cards = leads.map((lead, i) => {
    const photos = perLead[i];
    const phoneDigits = (lead.phone || '').replace(/[^0-9]/g, '');
    const telHref = phoneDigits ? `tel:+1${phoneDigits}` : null;
    const smsHref = phoneDigits ? `sms:+1${phoneDigits}` : null;
    const photosDeleted = /\[Photos deleted from the Inbox/.test(String(lead.message || ''));
    const photoBlock = photosDeleted
      ? `<div class="nophotos">Photos downloaded &amp; deleted from storage — the note in the message above says when. The lead itself is the record now.</div>`
      : photos.length
      ? `<div class="photos"><div class="pcount">${photos.length} photo${photos.length === 1 ? '' : 's'} — tap to view full size</div><div class="grid">${photos.map(p => thumb(p.path, p.label, p.flagged)).join('')}</div><div class="pactions"><a class="cbtn" href="/inbox/photos.zip?key=${encodeURIComponent(keyParam)}&amp;lead=${encodeURIComponent(lead.id)}">Download all photos (.zip)</a><button class="cbtn danger" type="button" data-del-photos="${escHtml(lead.id)}">Delete photos</button></div></div>`
      : `<div class="nophotos">No photos yet</div>`;
    return `<section class="card">
      <div class="chead"><h2>${escHtml(lead.name || '(no name)')}</h2><span class="badge">${escHtml(SOURCE_LABELS[lead.source] || lead.source || 'lead')}</span></div>
      <div class="when">${escHtml(CT_FMT.format(new Date(lead.created_at)))} CT · ${escHtml(relTime(lead.created_at))} · status: ${escHtml(lead.status || 'new')}</div>
      <div class="contact">
        ${lead.phone ? `<a class="cbtn" href="${escHtml(telHref)}">Call ${escHtml(lead.phone)}</a><a class="cbtn" href="${escHtml(smsHref)}">Text</a>` : '<span class="dim">No phone</span>'}
        ${lead.email ? `<a class="cbtn" href="mailto:${escHtml(lead.email)}">${escHtml(lead.email)}</a>` : ''}
      </div>
      <div class="meta">
        ${lead.intent ? `<div><b>Intent:</b> ${escHtml(lead.intent)}</div>` : ''}
        <div><b>Texting:</b> ${lead.text_consent ? 'OK to text' : 'no text consent'}</div>
        ${lead.vehicle_vin ? `<div><b>VIN:</b> ${escHtml(lead.vehicle_vin)}</div>` : ''}
        ${lead.stock_number ? `<div><b>Stock #:</b> ${escHtml(lead.stock_number)}</div>` : ''}
      </div>
      ${lead.message ? `<div class="msg">${escHtml(lead.message)}</div>` : ''}
      ${photoBlock}
      <div class="pactions"><button class="cbtn danger" type="button" data-del-lead="${escHtml(lead.id)}">Delete lead</button></div>
    </section>`;
  }).join('');
  const unmatchedBlock = (unmatched.length || unmatchedNote) ? `<section class="card orphan"><h2>Photo folders not tied to a lead</h2>
    ${unmatchedNote ? `<div class="dim">${escHtml(unmatchedNote)}</div>` : ''}
    ${unmatched.map(u => `<div class="pcount">${escHtml(u.folder)} — ${u.paths.length} photo${u.paths.length === 1 ? '' : 's'}</div><div class="grid">${u.paths.map(p => thumb(p, shotLabel(p.split('/').pop()), null)).join('')}</div><div class="pactions"><button class="cbtn danger" type="button" data-del-folder="${escHtml(u.folder)}">Delete folder</button></div>`).join('')}
  </section>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Trade Inbox — NWA Car Guy</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, system-ui, sans-serif; background: #0d0f12; color: #f2f2f2; }
  header { padding: 16px; background: #14171c; border-bottom: 3px solid #f5a300; position: sticky; top: 0; }
  header h1 { margin: 0; font-size: 20px; }
  header .sub { color: #b9bec7; font-size: 13px; margin-top: 4px; }
  header a { color: #f5a300; }
  main { padding: 12px; max-width: 720px; margin: 0 auto; }
  .card { background: #171a20; border: 1px solid #2a2f38; border-radius: 12px; padding: 14px; margin-bottom: 14px; }
  .chead { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .chead h2 { margin: 0; font-size: 18px; }
  .badge { background: #f5a300; color: #141414; font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
  .when { color: #b9bec7; font-size: 12.5px; margin: 6px 0 10px; }
  .contact { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
  .cbtn { background: #232833; color: #fff; text-decoration: none; padding: 9px 12px; border-radius: 8px; font-size: 14px; border: 1px solid #39404d; }
  .meta { font-size: 14px; line-height: 1.5; margin-bottom: 10px; }
  .msg { white-space: pre-wrap; word-break: break-word; background: #101216; border: 1px solid #262b33; border-radius: 8px; padding: 10px; font-size: 13px; line-height: 1.5; color: #dfe3e8; margin-bottom: 10px; }
  .pcount { font-size: 13px; color: #b9bec7; margin: 8px 0; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .thumb { position: relative; display: block; border-radius: 8px; overflow: hidden; background: #000; text-decoration: none; }
  .thumb img { width: 100%; aspect-ratio: 4/3; object-fit: cover; display: block; }
  .tlabel { position: absolute; left: 0; right: 0; bottom: 0; font-size: 10.5px; color: #fff; background: rgba(0,0,0,.62); padding: 3px 5px; }
  .tflag { position: absolute; top: 0; left: 0; right: 0; font-size: 10.5px; font-weight: 700; color: #141414; background: #ffcf4d; padding: 3px 5px; }
  .nophotos { border: 1px dashed #39404d; border-radius: 8px; padding: 10px; text-align: center; color: #b9bec7; font-size: 13.5px; }
  .pactions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  button.cbtn { font: inherit; cursor: pointer; }
  .cbtn.danger { background: #2a1a1a; border-color: #7a2e2e; color: #ffb4b4; }
  .cbtn.danger:disabled { opacity: .55; cursor: default; }
  .dim { color: #b9bec7; font-size: 13px; }
  .orphan h2 { font-size: 16px; margin: 0 0 6px; }
  .empty { text-align: center; color: #b9bec7; padding: 40px 0; }
</style></head>
<body>
<header><h1>Trade Inbox</h1><div class="sub">${leads.length} lead${leads.length === 1 ? '' : 's'} · updated ${escHtml(CT_FMT.format(new Date()))} CT · <a href="/inbox?key=${encodeURIComponent(keyParam)}">Refresh</a></div></header>
<main>
${leads.length ? cards : '<div class="empty">No trade leads yet.</div>'}
${unmatchedBlock}
</main>
<script>
document.querySelectorAll('[data-del-photos]').forEach(function (btn) {
  btn.addEventListener('click', async function () {
    if (!confirm('Delete this lead\\'s photos from storage? The lead stays — only the photos go. This cannot be undone.')) return;
    btn.disabled = true;
    btn.textContent = 'Deleting...';
    try {
      var r = await fetch('/inbox/delete-photos?key=' + ${JSON.stringify(keyParam)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead: btn.getAttribute('data-del-photos') })
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      location.reload();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Delete photos';
      alert('Delete failed: ' + e.message);
    }
  });
});
document.querySelectorAll('[data-del-lead]').forEach(function (btn) {
  btn.addEventListener('click', async function () {
    if (!confirm('Delete this whole lead AND its photos? This cannot be undone.')) return;
    btn.disabled = true;
    btn.textContent = 'Deleting...';
    try {
      var r = await fetch('/inbox/delete-lead?key=' + ${JSON.stringify(keyParam)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead: btn.getAttribute('data-del-lead') })
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      location.reload();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Delete lead';
      alert('Delete failed: ' + e.message);
    }
  });
});
document.querySelectorAll('[data-del-folder]').forEach(function (btn) {
  btn.addEventListener('click', async function () {
    if (!confirm('Delete this whole photo folder? This cannot be undone.')) return;
    btn.disabled = true;
    btn.textContent = 'Deleting...';
    try {
      var r = await fetch('/inbox/delete-folder?key=' + ${JSON.stringify(keyParam)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: btn.getAttribute('data-del-folder') })
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      location.reload();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Delete folder';
      alert('Delete failed: ' + e.message);
    }
  });
});
</script>
</body></html>`;
}

/* ------------------------------------------- inbox photo download/delete
   Two per-lead actions on the Trade Inbox (routes below, gated by
   the same INBOX_KEY as /inbox):
   - GET  /inbox/photos.zip?key=..&lead=<id>  — one zip of that
     lead's stored photos, built here in the Worker (store-only zip,
     JPEGs are already compressed). Also notes the download on the
     lead's message, once.
   - POST /inbox/delete-photos?key=..  { lead: <id> } — removes that
     lead's photo objects from the bucket with the service role and
     notes the deletion on the lead's message. renderInbox keys off
     that note ("[Photos deleted from the Inbox") and shows a
     downloaded-&-deleted state instead of resolving photo paths
     that no longer exist. The lead record itself is never touched
     beyond the appended note. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildZip(entries) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = ((((now.getFullYear() - 1980) & 0x7F) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const crc = crc32(e.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034B50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(8, 0, true);      // method 0 = store
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, e.data.length, true);
    local.setUint32(22, e.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, e.data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014B50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, dosTime, true);
    cen.setUint16(14, dosDate, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, e.data.length, true);
    cen.setUint32(24, e.data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + e.data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054B50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  chunks.push(...central, new Uint8Array(end.buffer));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out;
}

// Same linkage rules as renderInbox (message paths, folder named the
// lead id, legacy epoch-phone folder), resolved for one lead.
async function resolveLeadPhotos(env, lead) {
  const photos = [];
  const seen = new Set();
  const addPhoto = (p, label) => { if (!seen.has(p)) { seen.add(p); photos.push({ path: p, label: label || shotLabel(p.split('/').pop()) }); } };
  for (const line of String(lead.message || '').split('\n')) {
    const m = line.match(/^(.+?):\s+uploaded to trade-photos\/(\S+?\.(?:jpe?g|png))/i);
    if (m) addPhoto(m[2], m[1].trim());
  }
  const root = await listBucketDir(env, '');
  const folders = root.filter(i => !i.metadata).map(i => i.name);
  const candidates = [];
  if (folders.includes(lead.id)) candidates.push(lead.id);
  const digits = (lead.phone || '').replace(/[^0-9]/g, '');
  const createdMs = Date.parse(lead.created_at);
  for (const f of folders) {
    const lm = f.match(/^(\d{13})-(\d+)$/);
    if (lm && digits && lm[2] === digits && Math.abs(Number(lm[1]) - createdMs) <= 15 * 60 * 1000) candidates.push(f);
  }
  for (const folder of candidates) {
    const items = await listBucketDir(env, folder);
    for (const i of items) {
      if (i.metadata && /\.(jpe?g|png)$/i.test(i.name)) addPhoto(`${folder}/${i.name}`, null);
    }
  }
  return photos;
}

async function fetchLeadById(env, leadId) {
  if (!leadId) return null;
  const rows = await sbFetch(env, `/rest/v1/leads?select=*&id=eq.${encodeURIComponent(leadId)}&limit=1`);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function appendLeadNote(env, lead, note) {
  const message = `${String(lead.message || '')}\n${note}`;
  await sbFetch(env, `/rest/v1/leads?id=eq.${encodeURIComponent(lead.id)}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ message })
  });
}

async function downloadLeadPhotos(env, leadId) {
  const lead = await fetchLeadById(env, leadId);
  if (!lead) return { status: 404, payload: { error: 'lead not found' } };
  const photos = await resolveLeadPhotos(env, lead);
  if (!photos.length) return { status: 404, payload: { error: 'no photos stored for this lead' } };
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = (env.SUPABASE_URL || '').trim();
  const entries = [];
  for (const p of photos) {
    const res = await fetch(`${base}/storage/v1/object/trade-photos/${p.path.split('/').map(encodeURIComponent).join('/')}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` }
    });
    if (!res.ok) continue;
    entries.push({ name: p.path.split('/').pop(), data: new Uint8Array(await res.arrayBuffer()) });
  }
  if (!entries.length) return { status: 502, payload: { error: 'photos could not be read from storage' } };
  if (!/\[Photos downloaded from the Inbox/.test(String(lead.message || ''))) {
    await appendLeadNote(env, lead, `[Photos downloaded from the Inbox — ${CT_FMT.format(new Date())} CT]`).catch(() => {});
  }
  const nameSlug = String(lead.name || 'trade').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'trade';
  return { status: 200, zip: buildZip(entries), filename: `trade-photos-${nameSlug}.zip`, count: entries.length };
}

async function deleteLeadPhotos(env, leadId) {
  const lead = await fetchLeadById(env, leadId);
  if (!lead) return { status: 404, payload: { error: 'lead not found' } };
  const photos = await resolveLeadPhotos(env, lead);
  if (photos.length) {
    await sbFetch(env, '/storage/v1/object/trade-photos', {
      method: 'DELETE',
      body: JSON.stringify({ prefixes: photos.map(p => p.path) })
    });
  }
  if (!/\[Photos deleted from the Inbox/.test(String(lead.message || ''))) {
    await appendLeadNote(env, lead, `[Photos deleted from the Inbox — ${CT_FMT.format(new Date())} CT]`);
  }
  return { status: 200, payload: { deleted: photos.length } };
}

// POST /inbox/delete-lead { lead } — Jeremy asked 2026-12-23 for a way
// to remove a whole entry from the Trade Inbox: deletes the lead's
// stored photos first (same resolution as delete-photos), then the
// lead row itself. Gone means gone — the page's button confirms first.
async function deleteLead(env, leadId) {
  const lead = await fetchLeadById(env, leadId);
  if (!lead) return { status: 404, payload: { error: 'lead not found' } };
  const photos = await resolveLeadPhotos(env, lead);
  if (photos.length) {
    await sbFetch(env, '/storage/v1/object/trade-photos', {
      method: 'DELETE',
      body: JSON.stringify({ prefixes: photos.map(p => p.path) })
    });
  }
  await sbFetch(env, `/rest/v1/leads?id=eq.${encodeURIComponent(lead.id)}`, {
    method: 'DELETE', headers: { Prefer: 'return=representation' }
  });
  return { status: 200, payload: { deleted: true, photos: photos.length } };
}

// POST /inbox/delete-folder { folder } — removes an orphan photo
// folder (one no lead claims) from the bucket. The folder must exist
// at the bucket root; anything with a path separator is refused.
async function deleteOrphanFolder(env, folder) {
  if (!folder || folder.includes('/') || folder.includes('..')) {
    return { status: 400, payload: { error: 'bad folder name' } };
  }
  const root = await listBucketDir(env, '');
  if (!root.some(i => !i.metadata && i.name === folder)) {
    return { status: 404, payload: { error: 'folder not found' } };
  }
  const items = await listBucketDir(env, folder);
  const paths = items.filter(i => i.metadata).map(i => `${folder}/${i.name}`);
  if (paths.length) {
    await sbFetch(env, '/storage/v1/object/trade-photos', {
      method: 'DELETE',
      body: JSON.stringify({ prefixes: paths })
    });
  }
  return { status: 200, payload: { deleted: paths.length } };
}

/* ------------------------------------------------------ site analytics
   Server-rendered private report for Jeremy: anonymous site_events
   from the last 30 days. Gated by the same INBOX_KEY as /inbox and
   read with the service role because anon can insert events but can
   never read them back. */
function isSiteEventsMissing(error) {
  const message = String(error && error.message || error || '');
  return /site_events/i.test(message)
    && /PGRST205|42P01|does not exist|Could not find the table|not found/i.test(message);
}

function renderAnalyticsMissing(keyParam) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Site Analytics — NWA Car Guy</title>
<style>
  body { margin: 0; font-family: -apple-system, system-ui, sans-serif; background: #0d0f12; color: #f2f2f2; }
  header { padding: 16px; background: #14171c; border-bottom: 3px solid #f5a300; }
  header h1 { margin: 0; font-size: 20px; }
  header a { color: #f5a300; }
  main { padding: 16px; max-width: 720px; margin: 0 auto; line-height: 1.55; }
  code { background: #171a20; border: 1px solid #2a2f38; border-radius: 6px; padding: 2px 6px; }
</style></head>
<body>
<header><h1>Site Analytics</h1></header>
<main>
<p>The tracking table has not been created yet.</p>
<p>Run <code>supabase/migrations/2026-12-12-site-events.sql</code> in the Supabase SQL editor. The site code is already deployed and fails soft until then, so vehicle views and call/text taps will start appearing here once the migration has run.</p>
<p><a href="/analytics?key=${encodeURIComponent(keyParam)}">Refresh</a></p>
</main>
</body></html>`;
}

async function renderAnalytics(env, keyParam) {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const rows = await sbFetch(env, `/rest/v1/site_events?select=created_at,event_type,stock_number,vin,vehicle_title,page&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=10000`);
  const events = Array.isArray(rows) ? rows : [];
  const totals = { vehicle_view: 0, call_click: 0, text_click: 0 };
  const byVehicle = new Map();
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
  const days = new Map();
  for (let i = 13; i >= 0; i--) {
    const key = dayFmt.format(new Date(Date.now() - i * 24 * 60 * 60 * 1000));
    days.set(key, { vehicle_view: 0, call_click: 0, text_click: 0 });
  }
  for (const event of events) {
    const type = event.event_type;
    if (!(type in totals)) continue;
    totals[type]++;
    const day = days.get(dayFmt.format(new Date(event.created_at)));
    if (day) day[type]++;
    const vehicleKey = event.stock_number || event.vin || event.vehicle_title;
    if (!vehicleKey) continue;
    if (!byVehicle.has(vehicleKey)) {
      byVehicle.set(vehicleKey, {
        stock_number: event.stock_number || '',
        vin: event.vin || '',
        vehicle_title: event.vehicle_title || '',
        vehicle_view: 0,
        call_click: 0,
        text_click: 0
      });
    }
    byVehicle.get(vehicleKey)[type]++;
  }
  const topVehicles = [...byVehicle.values()]
    .sort((a, b) => b.vehicle_view - a.vehicle_view
      || (b.call_click + b.text_click) - (a.call_click + a.text_click)
      || String(a.vehicle_title).localeCompare(String(b.vehicle_title)))
    .slice(0, 25);
  // Business card (/card): its events ride in the same table with
  // page = 'card'. call_click / text_click from the card also count
  // in the site-wide totals above (they are real call/text taps);
  // this section breaks the card's own numbers out. For card_link
  // rows the link label rides in vehicle_title.
  const card = { card_view: 0, contact_save: 0, call_click: 0, text_click: 0 };
  const cardLinks = new Map();
  for (const event of events) {
    if (event.page !== 'card') continue;
    if (event.event_type in card) card[event.event_type]++;
    if (event.event_type === 'card_link') {
      const label = event.vehicle_title || 'Other link';
      cardLinks.set(label, (cardLinks.get(label) || 0) + 1);
    }
  }
  const cardLinkRows = [...cardLinks.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label, n]) => `<li><b>${escHtml(label)}</b> — ${n} tap${n === 1 ? '' : 's'}</li>`).join('');
  const topRows = topVehicles.map(v => `<tr>
    <td><b>${escHtml(v.vehicle_title || 'Unknown vehicle')}</b><div class="dim">${escHtml([v.stock_number ? `Stock #${v.stock_number}` : '', v.vin || ''].filter(Boolean).join(' · '))}</div></td>
    <td>${v.vehicle_view}</td><td>${v.call_click}</td><td>${v.text_click}</td>
  </tr>`).join('');
  const dayRows = [...days.entries()].map(([day, counts]) => `<li><b>${escHtml(day)}</b> — ${counts.vehicle_view} vehicle views · ${counts.call_click} call clicks · ${counts.text_click} text clicks</li>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Site Analytics — NWA Car Guy</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, system-ui, sans-serif; background: #0d0f12; color: #f2f2f2; }
  header { padding: 16px; background: #14171c; border-bottom: 3px solid #f5a300; position: sticky; top: 0; }
  header h1 { margin: 0; font-size: 20px; }
  header .sub { color: #b9bec7; font-size: 13px; margin-top: 4px; }
  header a { color: #f5a300; }
  main { padding: 12px; max-width: 820px; margin: 0 auto; }
  .card { background: #171a20; border: 1px solid #2a2f38; border-radius: 12px; padding: 14px; margin-bottom: 14px; }
  .totals { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .total b { display: block; font-size: 28px; color: #f5a300; }
  .total span, .dim { color: #b9bec7; font-size: 12.5px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 8px 6px; border-bottom: 1px solid #2a2f38; text-align: left; vertical-align: top; }
  th { color: #b9bec7; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
  td:not(:first-child), th:not(:first-child) { text-align: right; width: 74px; }
  ul { line-height: 1.7; padding-left: 20px; }
  .empty { text-align: center; color: #b9bec7; padding: 28px 0; }
  @media (max-width: 560px) { .totals { grid-template-columns: 1fr; } }
</style></head>
<body>
<header><h1>Site Analytics</h1><div class="sub">Last 30 days · updated ${escHtml(CT_FMT.format(new Date()))} CT · <a href="/analytics?key=${encodeURIComponent(keyParam)}">Refresh</a></div></header>
<main>
  <section class="card totals">
    <div class="total"><b>${totals.vehicle_view}</b><span>Vehicle views</span></div>
    <div class="total"><b>${totals.call_click}</b><span>Call clicks</span></div>
    <div class="total"><b>${totals.text_click}</b><span>Text clicks</span></div>
  </section>
  <section class="card">
    <h2>Business card</h2>
    <ul>
      <li><b>${card.card_view}</b> card opens · <b>${card.contact_save}</b> contact saves</li>
      <li><b>${card.call_click}</b> call taps · <b>${card.text_click}</b> text taps from the card</li>
    </ul>
    ${cardLinkRows ? `<h3>Links taken from the card</h3><ul>${cardLinkRows}</ul>` : ''}
  </section>
  <section class="card">
    <h2>Top vehicles by views</h2>
    ${topVehicles.length ? `<table><thead><tr><th>Vehicle</th><th>Views</th><th>Calls</th><th>Texts</th></tr></thead><tbody>${topRows}</tbody></table>` : '<div class="empty">No vehicle activity recorded yet.</div>'}
  </section>
  <section class="card">
    <h2>Last 14 days</h2>
    <ul>${dayRows}</ul>
  </section>
</main>
</body></html>`;
}

/* ------------------------------------------------- site rebuild hook
   The SEO static vehicle pages are generated at Pages build time
   from Supabase, so they only refresh when the site rebuilds.
   PAGES_DEPLOY_HOOK_URL (a Worker secret — never in code or logs)
   triggers a fresh Pages build when POSTed. Callers: POST
   /rebuild-site (manual) and the scheduled check below. Strictly
   best-effort — every failure is logged and swallowed. */
async function triggerPagesRebuild(env) {
  const hook = (env.PAGES_DEPLOY_HOOK_URL || '').trim();
  if (!hook) return { configured: false };
  const res = await fetch(hook, { method: 'POST' });
  return { configured: true, status: res.status, ok: res.ok };
}

async function maybeRebuildSite(env) {
  try {
    if (!(env.PAGES_DEPLOY_HOOK_URL || '').trim()) {
      console.log('Rebuild check skipped: PAGES_DEPLOY_HOOK_URL not set');
      return;
    }
    const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const base = (env.SUPABASE_URL || '').trim();
    const cutoff = new Date(Date.now() - 13 * 3600 * 1000).toISOString();
    const countRes = await fetch(`${base}/rest/v1/vehicles?is_active=eq.true&updated_at=gte.${cutoff}`, {
      method: 'HEAD',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Prefer: 'count=exact'
      }
    });
    if (!countRes.ok) throw new Error(`Supabase rebuild count failed ${countRes.status}`);
    const freshCount = parseInt((countRes.headers.get('content-range') || '').split('/')[1], 10) || 0;
    if (freshCount <= 0) {
      console.log('Rebuild check: no vehicle updates in the last 13h — no rebuild');
      return;
    }
    const r = await triggerPagesRebuild(env);
    console.log(`Rebuild check: ${freshCount} vehicles updated in the last 13h — deploy hook POST returned ${r.status}`);
  } catch (e) {
    console.log('Rebuild check failed (swallowed):', String(e && e.message || e));
  }
}

/* ------------------------------------------ feed freshness monitor
   Added 2026-12-22 alongside the last_seen_at clock fix. The Dec 22
   scare — a "last seen" column frozen at insert dates — proved the
   dangerous failure mode is a feed that stops silently. This check
   watches the signal the pipeline actually maintains, updated_at:
   on the 6-hourly quarter-past tick it counts active vehicles whose
   updated_at is within the last 24h. A full collector push rewrites
   ~98% of actives, so if fewer than 25% are fresh, no substantial
   push has landed in 24h and Jeremy gets ONE text (via the existing
   Twilio path, same number as the lead alerts). Anti-spam state is
   a site_events row (event_type 'feed_stale_alert', page 'worker')
   written when an alert sends; a new alert fires only when the
   latest such row is itself older than 24h. Recovery is silent —
   the condition simply stops matching. Strictly best-effort: every
   failure is logged and swallowed, never blocking the import. */
const FEED_FRESH_WINDOW_MS = 24 * 3600 * 1000;
const FEED_FRESH_MIN_RATIO = 0.25;
const FEED_ALERT_EVENT = 'feed_stale_alert';
const FEED_ALERT_TEXT = 'Inventory feed check: no full inventory update has landed in the last 24 hours. The site may be running on old inventory.';

async function sbHeadCount(env, query) {
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = (env.SUPABASE_URL || '').trim();
  const res = await fetch(`${base}/rest/v1/vehicles?${query}`, {
    method: 'HEAD',
    headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: 'count=exact' }
  });
  if (!res.ok) throw new Error(`Supabase count failed ${res.status}`);
  return parseInt((res.headers.get('content-range') || '').split('/')[1], 10) || 0;
}

async function checkFeedFreshness(env, now = new Date()) {
  try {
    const total = await sbHeadCount(env, 'is_active=eq.true');
    if (!total) {
      console.log('Feed freshness: no active vehicles — nothing to judge, skipping');
      return { total: 0, fresh: 0, stale: false, alerted: false };
    }
    const cutoff = new Date(now.getTime() - FEED_FRESH_WINDOW_MS).toISOString();
    const fresh = await sbHeadCount(env, `is_active=eq.true&updated_at=gte.${encodeURIComponent(cutoff)}`);
    const stale = fresh / total < FEED_FRESH_MIN_RATIO;
    if (!stale) {
      console.log(`Feed freshness: ${fresh}/${total} active vehicles updated in the last 24h — healthy`);
      return { total, fresh, stale: false, alerted: false };
    }
    console.log(`Feed freshness: only ${fresh}/${total} active vehicles updated in the last 24h — stale`);
    let lastAlertAt = null;
    try {
      const rows = await sbFetch(env, `/rest/v1/site_events?select=created_at&event_type=eq.${FEED_ALERT_EVENT}&order=created_at.desc&limit=1`);
      if (Array.isArray(rows) && rows.length) lastAlertAt = rows[0].created_at;
    } catch (e) {
      console.log('Feed freshness: alert-state read failed, treating as never alerted:', String(e && e.message || e));
    }
    if (lastAlertAt && now.getTime() - Date.parse(lastAlertAt) < FEED_FRESH_WINDOW_MS) {
      console.log(`Feed freshness: already alerted at ${lastAlertAt} — holding (one alert per 24h)`);
      return { total, fresh, stale: true, alerted: false };
    }
    const sent = await sendTwilioText(env, JEREMY_ALERT_TO, FEED_ALERT_TEXT);
    if (sent.status !== 200) {
      console.log('Feed freshness: alert text failed:', JSON.stringify(sent.payload));
      return { total, fresh, stale: true, alerted: false };
    }
    try {
      await sbFetch(env, '/rest/v1/site_events', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ event_type: FEED_ALERT_EVENT, page: 'worker' })
      });
    } catch (e) {
      console.log('Feed freshness: alert sent but state row failed:', String(e && e.message || e));
    }
    console.log('Feed freshness: stale-feed alert texted to Jeremy');
    return { total, fresh, stale: true, alerted: true };
  } catch (e) {
    console.log('Feed freshness check failed (swallowed):', String(e && e.message || e));
    return { total: 0, fresh: 0, stale: false, alerted: false, error: String(e && e.message || e) };
  }
}

/* ------------------------------------------ seen-clock backfill
   One-time repair (2026-12-22) for the frozen June columns: sets
   last_seen_at = last_scanned_at = the row's existing updated_at
   wherever they disagree, so historical reads tell the truth.
   PostgREST cannot compare two columns in a filter or copy one
   column into another, so this pages the table with the service
   role, finds mismatches in code, and PATCHes row by row. Bounded
   per call to stay inside the subrequest budget; POST
   /backfill-seen (IMPORT_SECRET-gated) is called repeatedly until
   it reports remaining: 0. Idempotent — once the clock fix above
   is live, new pushes keep the columns equal and this finds ~0. */
async function backfillSeenClock(env, maxPatches = 35) {
  const pageSize = 200;
  let scanned = 0, patched = 0, mismatched = 0;
  for (let offset = 0; ; offset += pageSize) {
    const rows = await sbFetch(env, `/rest/v1/vehicles?select=vin,updated_at,last_seen_at,last_scanned_at&order=vin.asc&limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(rows) || !rows.length) break;
    scanned += rows.length;
    for (const row of rows) {
      if (row.last_seen_at === row.updated_at && row.last_scanned_at === row.updated_at) continue;
      mismatched++;
      if (patched >= maxPatches) continue;
      const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
      const base = (env.SUPABASE_URL || '').trim();
      const res = await fetch(`${base}/rest/v1/vehicles?vin=eq.${encodeURIComponent(row.vin)}`, {
        method: 'PATCH',
        headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ last_seen_at: row.updated_at, last_scanned_at: row.updated_at })
      });
      if (!res.ok) throw new Error(`backfill PATCH ${row.vin} failed ${res.status}: ${(await res.text()).slice(0, 160)}`);
      patched++;
    }
    if (rows.length < pageSize) break;
    if (patched >= maxPatches) break;
  }
  return { scanned, mismatched, patched, remaining: mismatched - patched };
}

// Named export for the test suites (the Worker runtime only uses the
// default export below).
export { tradeTimingPromise };

export default {
  async scheduled(event, env, ctx) {
    const part = CRON_PARTS[event.cron];
    if (part === 'deactivate') {
      ctx.waitUntil(deactivateStale(env).then(n => console.log('Deactivated stale', n)));
    } else if (part) {
      ctx.waitUntil(runImport(env, PARTS[part], part).then(r => console.log('Import complete', part, JSON.stringify(r))));
    }
    // SEO freshness: on the shared-new part's tick, if inventory data
    // moved recently, queue a Pages rebuild so the static vehicle
    // pages follow. Runs alongside the import part, never instead of
    // it, and swallows its own errors.
    if (event.cron === '15 */6 * * *') {
      ctx.waitUntil(maybeRebuildSite(env));
      // Feed freshness: same tick, alongside the rebuild check —
      // texts Jeremy (at most once per 24h) if no substantial
      // inventory push has landed in the last 24 hours.
      ctx.waitUntil(checkFeedFreshness(env));
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ok');
    // Trade Inbox (built 2026-12-09): Jeremy's private view of trade
    // leads + their photos. Gated by the INBOX_KEY secret (query param
    // ?key=). Server-rendered with the service role because leads are
    // insert-only for anon and the trade-photos bucket is private —
    // the service key never leaves this Worker. Photo linkage, in
    // order: (1) bucket paths embedded in the lead's message by the
    // photo flow ("Label: uploaded to trade-photos/<folder>/<shot>.jpg
    // — FLAGGED (codes)"), (2) a bucket folder named exactly the
    // lead's id (the photo flow now names its folder with a
    // client-generated lead id), (3) the legacy folder shape
    // "<epochMs>-<phoneDigits>" matched on phone digits + timestamp.
    if (request.method === 'GET' && url.pathname === '/inbox') {
      const inboxHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };
      if (!env.INBOX_KEY || url.searchParams.get('key') !== env.INBOX_KEY.trim()) {
        return new Response('<!doctype html><meta name="robots" content="noindex"><title>Trade Inbox</title><p style="font-family:system-ui;padding:24px">This page needs its private link. If you are Jeremy, open the bookmarked Trade Inbox link (it carries the key).</p>', { status: 401, headers: inboxHeaders });
      }
      try {
        const html = await renderInbox(env, url.searchParams.get('key'));
        return new Response(html, { headers: inboxHeaders });
      } catch (e) {
        return new Response(`<!doctype html><meta name="robots" content="noindex"><title>Trade Inbox</title><p style="font-family:system-ui;padding:24px">Inbox hit a snag: ${escHtml(String(e && e.message || e))}</p>`, { status: 500, headers: inboxHeaders });
      }
    }
    // Site Analytics: Jeremy's private view of anonymous vehicle
    // views and call/text taps. Same INBOX_KEY gate as /inbox. Until
    // the site_events migration is run, the page explains that step
    // instead of failing.
    if (request.method === 'GET' && url.pathname === '/analytics') {
      const analyticsHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };
      if (!env.INBOX_KEY || url.searchParams.get('key') !== env.INBOX_KEY.trim()) {
        return new Response('<!doctype html><meta name="robots" content="noindex"><title>Site Analytics</title><p style="font-family:system-ui;padding:24px">This page needs its private link. If you are Jeremy, open the bookmarked analytics link (it carries the key).</p>', { status: 401, headers: analyticsHeaders });
      }
      try {
        const html = await renderAnalytics(env, url.searchParams.get('key'));
        return new Response(html, { headers: analyticsHeaders });
      } catch (e) {
        if (isSiteEventsMissing(e)) {
          return new Response(renderAnalyticsMissing(url.searchParams.get('key')), { headers: analyticsHeaders });
        }
        return new Response(`<!doctype html><meta name="robots" content="noindex"><title>Site Analytics</title><p style="font-family:system-ui;padding:24px">Analytics hit a snag: ${escHtml(String(e && e.message || e))}</p>`, { status: 500, headers: analyticsHeaders });
      }
    }
    if (request.method === 'GET' && url.pathname === '/debug-srp') {
      if (!authorized(request, env)) return new Response('unauthorized', { status: 401 });
      const target = url.searchParams.get('u') || 'https://www.springdale-ford.com/new-inventory/index.htm?start=0';
      if (url.searchParams.get('mode') === 'ld') {
        const r2 = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' } });
        const h2 = await r2.text();
        const blocks = [...h2.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map(x => x[1]);
        const coll = blocks.find(b => b.includes('CollectionPage')) || '';
        if (url.searchParams.get('diag') === '1') return Response.json({ blocks: blocks.length, lens: blocks.map(b => b.length), hasCP: blocks.map(b => b.includes('CollectionPage')), h2len: h2.length });
        if (url.searchParams.get('diag') === 'parse') { const cards = parseCards(h2, { site: 'www.springdale-ford.com', condition: 'new', feed: 'shared' }); return Response.json({ parsed: cards.vehicles.length, total: cards.total, sample: cards.vehicles[0] || null }); }
        return new Response(coll, { headers: { 'Content-Type': 'text/plain' } });
      }
      const res = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' } });
      const html = await res.text();
      const hrefs = [...html.matchAll(/href="([^"]+)"/gi)].map(x => x[1]).filter(h => /inventory|vehicle|\.htm/i.test(h)).slice(0, 40);
      const vins = [...new Set([...html.matchAll(/\b[A-HJ-NPR-Z0-9]{17}\b/g)].map(x => x[0]))];
      const firstVinAt = vins.length ? html.indexOf(vins[0]) : -1;
      const aroundVin = firstVinAt >= 0 ? html.slice(Math.max(0, firstVinAt - 1600), firstVinAt + 500) : null;
      const cardHrefs = [...new Set([...html.matchAll(/href="([^"]+)"/gi)].map(x => x[1]).filter(h => /\/(new|used)\/[A-Za-z]/.test(h)))].slice(0, 15);
      const picAt = html.indexOf('pictures.dealer.com');
      return Response.json({ status: res.status, length: html.length, vinCount: vins.length, vinSample: vins.slice(0, 3), cardHrefs, aroundPic: picAt >= 0 ? html.slice(Math.max(0, picAt - 700), picAt + 300) : null, aroundVin });
    }
    if (request.method === 'POST' && url.pathname === '/import') {
      if (!authorized(request, env)) return new Response('unauthorized', { status: 401 });
      try {
        const part = url.searchParams.get('part');
        if (part === 'deactivate') {
          const n = await deactivateStale(env);
          return Response.json({ deactivated: n });
        }
        const result = await runImport(env, part ? PARTS[part] : undefined, part || null);
        return Response.json(result);
      } catch (e) {
        return Response.json({ error: String(e && e.message || e) }, { status: 500 });
      }
    }
    if (request.method === 'POST' && url.pathname === '/enrich') {
      if (!authorized(request, env)) return new Response('unauthorized', { status: 401 });
      const part = url.searchParams.get('part');
      if (!part || !ENRICH_SLICES[part]) {
        return Response.json({ error: `part required, one of: ${Object.keys(ENRICH_SLICES).join(', ')}` }, { status: 400 });
      }
      try {
        return Response.json({ part, ...(await enrichPart(env, part)) });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e) }, { status: 500 });
      }
    }
    if (url.pathname.startsWith('/gallery/')) {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'x-import-secret, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Max-Age': '86400' } });
      if (request.method !== 'POST') return new Response('not found', { status: 404, headers: cors });
      try {
        if (!authorized(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const body = await request.json().catch(() => ({}));
        if (url.pathname === '/gallery/claim') return Response.json(await claimGalleryChunk(env, body), { headers: cors });
        if (url.pathname === '/gallery/complete') return Response.json(await completeGalleryChunk(env, body), { headers: cors });
        if (url.pathname === '/gallery/heartbeat') return Response.json(await heartbeatGalleryChunk(env, body), { headers: cors });
        return new Response('not found', { status: 404, headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 300) }, { status: 500, headers: cors });
      }
    }
    // /push is called cross-origin from a dealer-site page in a real
    // browser (the Akamai workaround: inventory is collected through
    // the browser and pushed here), so it needs CORS. The
    // x-import-secret check below remains the actual gate — CORS only
    // lets the browser make the call, it does not authorize anything.
    if (request.method === 'OPTIONS' && url.pathname === '/push') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'x-import-secret, content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/push') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'x-import-secret, content-type' };
      try {
        if (!authorized(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const vehicles = await request.json();
        if (!Array.isArray(vehicles) || !vehicles.length) {
          return Response.json({ error: 'expected a non-empty JSON array' }, { status: 400, headers: cors });
        }
        const result = await supabaseUpsert(env, vehicles.map(v => ({ is_active: true, ...v, store: v.store || storeFor(v) })));
        return Response.json(result, { headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /rebuild-site fires the Pages deploy hook so the SEO static
    // vehicle pages regenerate from current Supabase data. Gated by
    // the same IMPORT_SECRET check as /push, with the same CORS
    // shape. Until the PAGES_DEPLOY_HOOK_URL secret exists it answers
    // 503 — configured-ness is the whole point of the endpoint.
    if (request.method === 'OPTIONS' && url.pathname === '/rebuild-site') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'x-import-secret, content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/rebuild-site') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'x-import-secret, content-type' };
      try {
        if (!authorized(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        if (!(env.PAGES_DEPLOY_HOOK_URL || '').trim()) {
          return Response.json({ error: 'deploy hook not configured' }, { status: 503, headers: cors });
        }
        const r = await triggerPagesRebuild(env);
        return Response.json({ triggered: r.ok, pages_status: r.status }, { status: r.ok ? 200 : (r.status || 502), headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /backfill-seen: one-time repair of the frozen last_seen_at /
    // last_scanned_at columns (see backfillSeenClock). IMPORT_SECRET-
    // gated like /push; call repeatedly until remaining is 0.
    if (request.method === 'POST' && url.pathname === '/backfill-seen') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'x-import-secret, content-type' };
      try {
        if (!authorized(request, env)) return Response.json({ error: 'unauthorized' }, { status: 401, headers: cors });
        const result = await backfillSeenClock(env);
        return Response.json(result, { headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /lead-text is called cross-origin from nwacarguy.com right after a
    // trade lead is stored, so it needs CORS like /push. There is no
    // shared-secret header here — the gate is the consent check inside
    // sendLeadTextAck (a fresh text_consent lead with a matching phone
    // number must exist in Supabase), which keeps the endpoint from
    // being usable to text arbitrary numbers.
    if (request.method === 'OPTIONS' && url.pathname === '/lead-text') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/lead-text') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await sendLeadTextAck(env, body);
        return Response.json(payload, { status, headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /verify-photo is called cross-origin from nwacarguy.com by the
    // guided trade-photo flow, so it needs CORS like /lead-text. There
    // is no shared secret — the request carries only a photo the
    // customer just took in the page and a shot key, and the answer is
    // a yes/no. The body cap keeps it from becoming a free image pipe.
    if (request.method === 'OPTIONS' && url.pathname === '/verify-photo') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/verify-photo') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };
      try {
        const raw = await request.text();
        if (raw.length > VERIFY_MAX_BODY) {
          return Response.json({ error: 'photo too large' }, { status: 413, headers: cors });
        }
        let body;
        try { body = JSON.parse(raw); } catch {
          return Response.json({ error: 'expected a JSON body' }, { status: 400, headers: cors });
        }
        const { status, payload } = await verifyPhoto(env, body);
        return Response.json(payload, { status, headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /lead-alert is called cross-origin from nwacarguy.com right
    // after a guided trade-photo submission, so it needs CORS like
    // /lead-text. There is no shared secret and no consent gate (the
    // text goes to Jeremy himself) — the gate is inside
    // sendLeadAlert: the named lead must be a fresh trade-photos
    // lead in Supabase, and the text is built from that row.
    if (request.method === 'OPTIONS' && url.pathname === '/lead-alert') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/lead-alert') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await sendLeadAlert(env, body);
        return Response.json(payload, { status, headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /card-save is called cross-origin from nwacarguy.com/card right
    // after a visitor saves Jeremy's contact, so it needs CORS like
    // /lead-alert. There is no shared secret and no consent gate (the
    // text goes to Jeremy himself) — the gate is inside
    // sendCardSaveAlert: a fresh contact_save event for the named
    // session must exist in site_events, with per-session and hourly
    // caps on top.
    if (request.method === 'OPTIONS' && url.pathname === '/card-save') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/card-save') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await sendCardSaveAlert(env, body);
        return Response.json(payload, { status, headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // /text-me-the-number is called cross-origin from the vehicle
    // pages (static + SPA) when a shopper asks for the out-the-door
    // number in writing. CORS like /lead-alert. There is no shared
    // secret; the gates are inside sendTextMeTheNumber (valid US
    // phone, vehicle exists and is active, per-phone/per-vehicle
    // daily caps plus an hourly burst cap) and every gate failure
    // answers 4xx without touching Twilio. The customer is never
    // texted by the Worker — Jeremy texts them personally.
    if (request.method === 'OPTIONS' && url.pathname === '/text-me-the-number') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }
    if (request.method === 'POST' && url.pathname === '/text-me-the-number') {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type' };
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await sendTextMeTheNumber(env, body);
        return Response.json(payload, { status, headers: cors });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500, headers: cors });
      }
    }
    // Inbox photo actions: same INBOX_KEY gate as /inbox (key in the
    // query string, exactly like the bookmarked Inbox link). The zip
    // is a GET so it can be a plain link on the Inbox page; the
    // delete is a POST from the page's confirm-guarded button.
    if (request.method === 'GET' && url.pathname === '/inbox/photos.zip') {
      if (!env.INBOX_KEY || url.searchParams.get('key') !== env.INBOX_KEY.trim()) {
        return new Response('unauthorized', { status: 401 });
      }
      try {
        const r = await downloadLeadPhotos(env, url.searchParams.get('lead') || '');
        if (!r.zip) return Response.json(r.payload, { status: r.status });
        return new Response(r.zip, {
          headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${r.filename}"`,
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow'
          }
        });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500 });
      }
    }
    if (request.method === 'POST' && url.pathname === '/inbox/delete-photos') {
      if (!env.INBOX_KEY || url.searchParams.get('key') !== env.INBOX_KEY.trim()) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await deleteLeadPhotos(env, String(body.lead || ''));
        return Response.json(payload, { status });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500 });
      }
    }
    if (request.method === 'POST' && url.pathname === '/inbox/delete-lead') {
      if (!env.INBOX_KEY || url.searchParams.get('key') !== env.INBOX_KEY.trim()) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await deleteLead(env, String(body.lead || ''));
        return Response.json(payload, { status });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500 });
      }
    }
    if (request.method === 'POST' && url.pathname === '/inbox/delete-folder') {
      if (!env.INBOX_KEY || url.searchParams.get('key') !== env.INBOX_KEY.trim()) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      try {
        const body = await request.json().catch(() => ({}));
        const { status, payload } = await deleteOrphanFolder(env, String(body.folder || ''));
        return Response.json(payload, { status });
      } catch (e) {
        return Response.json({ error: String(e && e.message || e).slice(0, 200) }, { status: 500 });
      }
    }
    return new Response('not found', { status: 404 });
  }
};
