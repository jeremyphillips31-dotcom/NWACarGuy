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
  { site: 'www.lewisfarmington.com', condition: 'new', feed: 'farmington' },
  { site: 'www.lewisfarmington.com', condition: 'used', feed: 'farmington' }
];

const CDJR_MAKES = ['chrysler', 'dodge', 'jeep', 'ram'];

const STORES = {
  springdale: 'Springdale Ford',
  farmington: 'Lewis Automotive Farmington',
  fayettevilleFord: 'Lewis Ford Fayetteville',
  fayettevilleCdjr: 'Lewis Chrysler Dodge Jeep Ram'
};

function storeFor(vehicle, feed) {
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

function parseCards(html, source) {
  // Primary strategy: Dealer.com cards carry the VDP link; split on it.
  const linkRe = /href="(\/(?:new|used)\/[^"]+?\.htm)"/gi;
  const marks = [];
  let m;
  while ((m = linkRe.exec(html)) !== null) marks.push({ url: m[1], at: m.index });
  const vehicles = [];
  const seen = new Set();
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].at;
    const end = i + 1 < marks.length ? marks[i + 1].at : html.length;
    const chunk = html.slice(Math.max(0, start - 4000), end);
    const t = text(chunk);
    const vinMatch = t.match(VIN_RE) || chunk.match(VIN_RE);
    if (!vinMatch) continue;
    const vin = vinMatch[0];
    if (seen.has(vin)) continue;
    seen.add(vin);

    const titleMatch = t.match(/\b(20\d{2}|19\d{2})\s+([A-Za-z]+(?:\s[A-Za-z]+)?)\s+([A-Za-z0-9][^•|]{0,60})/);
    const stockMatch = t.match(/Stock\s*#?:?\s*([A-Z0-9]{5,})/i);
    const milesMatch = t.match(/([\d,]+)\s*miles/i);
    // Prices: prefer a figure labelled Price; otherwise the last $ figure in the chunk.
    const priceMatches = [...t.matchAll(/\$([\d,]+)/g)].map(x => Number(x[1].replace(/,/g, ''))).filter(n => n > 1000);
    const imgMatch = chunk.match(/src="(https:\/\/pictures\.dealer\.com\/[^"]+)"/i)
      || chunk.match(/data-src="(https:\/\/pictures\.dealer\.com\/[^"]+)"/i);

    let year = null, make = null, model = null, trim = null;
    if (titleMatch) {
      year = Number(titleMatch[1]);
      make = titleMatch[2].trim();
      const rest = (titleMatch[3] || '').trim();
      const parts = rest.split(/\s+/);
      model = parts.shift() || null;
      trim = parts.join(' ') || null;
    }

    vehicles.push({
      vin,
      stock_number: stockMatch ? stockMatch[1] : null,
      condition: source.condition,
      // Live `source` column convention is 'new'/'used' (same as condition),
      // NOT a store name — the store goes in the `store` column below.
      source: source.condition,
      year, make, model, trim,
      title: [year, make, model, trim].filter(Boolean).join(' ') || null,
      price: priceMatches.length ? priceMatches[priceMatches.length - 1] : null,
      mileage: source.condition === 'used' && milesMatch ? Number(milesMatch[1].replace(/,/g, '')) : (source.condition === 'new' ? 0 : null),
      // Full-size lead photo: strip the `thumb_` prefix Dealer.com puts on
      // thumbnails so the site hotlinks the full-resolution image.
      photo_url: imgMatch ? imgMatch[1].replace(/thumb_/g, '') : null,
      vehicle_url: `https://${source.site}${marks[i].url}`,
      is_active: true
    });
  }
  for (const v of vehicles) v.store = storeFor(v, source.feed);
  return vehicles;
}

async function fetchSource(source) {
  const all = [];
  for (let page = 0; page < MAX_PAGES_PER_SOURCE; page++) {
    const url = `https://${source.site}/${source.condition}-inventory/index.htm?start=${page * PAGE_SIZE}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' }
    });
    if (!res.ok) throw new Error(`Fetch failed ${res.status} for ${url}`);
    const html = await res.text();
    const cards = parseCards(html, source);
    if (!cards.length) break;
    all.push(...cards);
    if (cards.length < PAGE_SIZE) break;
  }
  return all;
}

async function supabaseUpsert(env, vehicles) {
  const url = `${env.SUPABASE_URL}/rest/v1/vehicles?on_conflict=vin`;
  for (let i = 0; i < vehicles.length; i += 100) {
    const batch = vehicles.slice(i, i + 100).map(v => ({ ...v, updated_at: new Date().toISOString() }));
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates'
      },
      body: JSON.stringify(batch)
    });
    if (!res.ok) throw new Error(`Supabase upsert failed ${res.status}: ${await res.text()}`);
  }
}

async function deactivateStale(env, seenVins) {
  // Anything still active but not seen in this run is gone (sold/removed).
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/vehicles?select=vin&is_active=eq.true&limit=5000`, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` }
  });
  if (!res.ok) throw new Error(`Supabase read failed ${res.status}`);
  const rows = await res.json();
  const stale = rows.map(r => r.vin).filter(vin => !seenVins.has(vin));
  for (let i = 0; i < stale.length; i += 100) {
    const batch = stale.slice(i, i + 100);
    const patch = await fetch(`${env.SUPABASE_URL}/rest/v1/vehicles?vin=in.(${batch.join(',')})`, {
      method: 'PATCH',
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ is_active: false })
    });
    if (!patch.ok) throw new Error(`Supabase deactivate failed ${patch.status}`);
  }
  return stale.length;
}

async function runImport(env) {
  const all = [];
  const perSource = {};
  for (const source of SOURCES) {
    const vehicles = await fetchSource(source);
    perSource[`${source.site}/${source.condition}`] = vehicles.length;
    all.push(...vehicles);
  }
  const byVin = new Map();
  for (const v of all) byVin.set(v.vin, v);
  const vehicles = [...byVin.values()];
  await supabaseUpsert(env, vehicles);
  const deactivated = await deactivateStale(env, new Set(vehicles.map(v => v.vin)));
  return { imported: vehicles.length, deactivated, perSource };
}

function authorized(request, env) {
  return env.IMPORT_SECRET && request.headers.get('x-import-secret') === env.IMPORT_SECRET;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runImport(env).then(r => console.log('Import complete', JSON.stringify(r))));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ok');
    if (request.method === 'POST' && url.pathname === '/import') {
      if (!authorized(request, env)) return new Response('unauthorized', { status: 401 });
      const result = await runImport(env);
      return Response.json(result);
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
