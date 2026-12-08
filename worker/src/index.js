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
// the /push fallback path store clean names and sane prices.
function cleanVehicle(v) {
  const out = { ...v };
  for (const f of ['make', 'model', 'trim', 'title']) {
    if (typeof out[f] === 'string') out[f] = decodeEntities(out[f]);
  }
  out.price = sanePrice(out.price, (out.condition || '').toLowerCase());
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

async function supabaseUpsert(env, vehicles) {
  const url = `${(env.SUPABASE_URL || '').trim()}/rest/v1/vehicles?on_conflict=vin`;
  for (let i = 0; i < vehicles.length; i += 100) {
    const batch = vehicles.slice(i, i + 100).map(v => ({ ...cleanVehicle(v), updated_at: new Date().toISOString() }));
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
}

async function deactivateStale(env) {
  // Anything active but not refreshed by an upsert in 13 hours is gone
  // (sold/removed). Imports run every 6 hours, so a live vehicle is
  // never more than ~6h stale; 13h gives a full missed cycle of slack.
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const base = (env.SUPABASE_URL || '').trim();
  const cutoff = new Date(Date.now() - 13 * 3600 * 1000).toISOString();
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

async function runImport(env, subset) {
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
  return { imported: vehicles.length, perSource, errors, unknownSellers };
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

export default {
  async scheduled(event, env, ctx) {
    const part = CRON_PARTS[event.cron];
    if (part === 'deactivate') {
      ctx.waitUntil(deactivateStale(env).then(n => console.log('Deactivated stale', n)));
    } else if (part) {
      ctx.waitUntil(runImport(env, PARTS[part]).then(r => console.log('Import complete', part, JSON.stringify(r))));
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ok');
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
        const result = await runImport(env, part ? PARTS[part] : undefined);
        return Response.json(result);
      } catch (e) {
        return Response.json({ error: String(e && e.message || e) }, { status: 500 });
      }
    }
    if (request.method === 'POST' && url.pathname === '/push') {
      if (!authorized(request, env)) return new Response('unauthorized', { status: 401 });
      const vehicles = await request.json();
      if (!Array.isArray(vehicles) || !vehicles.length) return new Response('expected a non-empty JSON array', { status: 400 });
      await supabaseUpsert(env, vehicles.map(v => ({ is_active: true, ...v, store: v.store || storeFor(v) })));
      return Response.json({ pushed: vehicles.length });
    }
    return new Response('not found', { status: 404 });
  }
};
