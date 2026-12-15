/* ------------------------------------------------------------------
   Static vehicle pages + sitemap generator (SEO Option 1, built
   2026-12-13 — see ~/workspace/nwacarguy-website/seo-scope-2026-12-08.md).

   Runs at the END of `npm run build` (after `vite build`). For every
   active vehicle in Supabase it writes one plain-HTML page at

     dist/<bucket>/<key>/index.html

   where <bucket> is ford / cdjr / used (the site's bucketOf() split)
   and <key> is the stock number — or, when a unit has no stock
   number, the LAST 8 characters of its VIN (at Lewis the stock
   number is always the VIN's last 8; the full VIN is never used as
   a key). A unit with neither gets no page. The page carries the
   vehicle's photos, specs, price and
   Jeremy's call/text CTAs as static HTML + JSON-LD, so Google can
   index each vehicle at a real address — the SPA's #/vehicle/<key>
   routes are invisible to search engines.

   It also writes dist/sitemap.xml (homepage, /trade, /privacy,
   /terms, the blog index + posts under /blog/, and every generated
   vehicle URL). Blog pages are static files in public/blog/ — when
   a post is added or removed, update BLOG_PATHS below to match.

   FAIL SOFT BY DESIGN: if the Supabase fetch fails or returns no
   vehicles, it logs loudly, writes NO vehicle pages, still writes
   the fallback sitemap (the four static URLs), and exits 0 — a data
   hiccup must never break a site deploy.

   The helpers below (esc, money, decodeEntities, effPrice,
   priceLabel, vehicleKey, guarantee, bucketOf, specRows, similar
   scoring) MIRROR src/main.js — keep them in sync when the app's
   versions change. usablePhotos is imported from the app's own
   src/photo-blocklist.js so the blocked-graphics list can never
   drift.
   ------------------------------------------------------------------ */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { usablePhotos } from '../src/photo-blocklist.js';

const SITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(SITE_ROOT, 'dist');
const ORIGIN = 'https://nwacarguy.com';
const PHONE = '479-409-7545';
const PHONE_DIGITS = '4794097545';
const BEACON_TOKEN = 'b06a139a90974ce2b433fe19fbd961f8';

/* ------------------------------------------------------------ env */
async function loadEnv() {
  const env = { ...process.env };
  if (!env.VITE_SUPABASE_URL || !env.VITE_SUPABASE_ANON_KEY) {
    try {
      const text = await fs.readFile(path.join(SITE_ROOT, '.env.local'), 'utf8');
      for (const line of text.split('\n')) {
        const m = line.match(/^([^=#]+)=(.*)$/);
        if (m && !env[m[1].trim()]) env[m[1].trim()] = m[2].trim();
      }
    } catch { /* no .env.local — rely on process.env alone */ }
  }
  return env;
}

/* ------------------------------------------- mirrored app helpers */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function money(value) {
  if (!value || Number(value) <= 0) return 'Call for price';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
}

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

function effPrice(v) {
  const p = Number(v.price || 0);
  if (!(p > 0)) return null;
  const cond = (v.condition || '').toLowerCase();
  if (cond === 'new' && p < 5000) return null;
  if (cond === 'used' && p < 500) return null;
  return p;
}

function priceLabel(v) {
  const p = effPrice(v);
  return p == null ? 'Call or text for price' : money(p);
}

/* Static-page key (Jeremy, 2026-12-13): the stock number when the
   unit has one; otherwise the last 8 characters of the VIN — at
   Lewis the stock number IS the VIN's last 8, so the two forms
   address the same unit. Never the full VIN. Neither → no page. */
function vehicleKey(v) {
  if (v.stock_number) return v.stock_number;
  if (v.vin) return String(v.vin).slice(-8);
  return null;
}

/* The key the live SPA resolves (its findVehicle matches the full
   stock number or the FULL VIN) — used only for the "open in the
   full inventory" link, so that link lands for no-stock units too. */
function appKey(v) {
  return v.stock_number || v.vin || null;
}

function milesFmt(value) {
  if (!value && value !== 0) return '';
  return `${Number(value).toLocaleString()} miles`;
}

function guarantee(vehicle) {
  if ((vehicle.condition || '').toLowerCase() === 'new') return 'Includes the Lewis 10-year/120,000-mile powertrain warranty.';
  const mi = Number(vehicle.mileage || 0);
  if (!mi) return 'Ask me which Lewis Guarantee coverage applies.';
  if (mi <= 50000) return 'Lewis Guarantee: 5-year/60,000-mile warranty.';
  if (mi <= 100000) return 'Lewis Guarantee: 3-year/36,000-mile warranty.';
  if (mi <= 150000) return 'Lewis Guarantee: 6-month/6,000-mile warranty.';
  return 'Ask me about available coverage options.';
}

const TRUCK_MODELS = ['f-150', 'f-250', 'f-350', 'f-450', 'super duty', 'ranger', 'maverick', 'silverado', 'sierra', 'colorado', 'canyon', 'tacoma', 'tundra', 'frontier', 'titan', 'gladiator', 'ram 1500', 'ram 2500', 'ram 3500', 'ridgeline'];
const SUV_MODELS = ['bronco', 'explorer', 'expedition', 'escape', 'edge', 'ecosport', 'mach-e', 'wrangler', 'grand cherokee', 'cherokee', 'compass', 'renegade', 'wagoneer', 'durango', 'equinox', 'traverse', 'tahoe', 'suburban', 'trailblazer', 'blazer', 'acadia', 'terrain', 'yukon', 'envision', 'encore', 'enclave', 'aviator', 'nautilus', 'corsair', 'navigator', 'xt4', 'xt5', 'xt6', 'escalade', 'pilot', 'passport', 'cr-v', 'hr-v', 'rav4', 'highlander', '4runner', 'sequoia', 'pathfinder', 'armada', 'rogue', 'murano', 'kicks', 'santa fe', 'tucson', 'palisade', 'kona', 'sorento', 'telluride', 'sportage', 'seltos', 'outback', 'forester', 'ascent', 'crosstrek', 'atlas', 'tiguan', 'taos', 'cx-5', 'cx-50', 'cx-90'];

function bodyStyle(vehicle) {
  const hay = `${(vehicle.model || '').toLowerCase()} ${(vehicle.title || '').toLowerCase()}`;
  if (TRUCK_MODELS.some(m => hay.includes(m))) return 'truck';
  if (SUV_MODELS.some(m => hay.includes(m))) return 'suv';
  if (vehicle.model) return 'car';
  return null;
}

function derivedBodyLabel(v) {
  const b = bodyStyle(v);
  return b === 'truck' ? 'Truck' : b === 'suv' ? 'SUV' : b === 'car' ? 'Car' : null;
}

const BUCKETS = [
  { id: 'newford', label: 'New Ford' },
  { id: 'newcdjr', label: 'New Chrysler Dodge Jeep Ram' },
  { id: 'used', label: 'Used vehicles' }
];
const CDJR_MAKES = ['chrysler', 'dodge', 'jeep', 'ram'];

function bucketOf(v) {
  const cond = (v.condition || '').toLowerCase();
  if (cond === 'used') return 'used';
  if (cond === 'new') {
    const make = (v.make || '').trim().toLowerCase();
    if (make === 'ford') return 'newford';
    if (CDJR_MAKES.includes(make)) return 'newcdjr';
    return 'newcdjr';
  }
  return 'used';
}

function bucketLabel(id) {
  return (BUCKETS.find(b => b.id === id) || BUCKETS[0]).label;
}

/* URL prefix per bucket — Jeremy's design (2026-12-13): the static
   address names the bucket, e.g. /ford/<key>/, /cdjr/<key>/,
   /used/<key>/. */
const BUCKET_PREFIX = { newford: 'ford', newcdjr: 'cdjr', used: 'used' };

function staticPath(v) {
  const key = vehicleKey(v);
  if (!key) return null;
  return `/${BUCKET_PREFIX[bucketOf(v)]}/${encodeURIComponent(key)}/`;
}

function specRows(v) {
  const rows = [];
  const push = (label, val) => {
    if (val != null && String(val).trim() !== '') rows.push([label, decodeEntities(String(val).trim())]);
  };
  push('Exterior color', v.exterior_color);
  push('Interior color', v.interior_color);
  push('Engine', v.engine);
  push('Transmission', v.transmission);
  push('Drivetrain', v.drivetrain);
  push('Body style', v.body_style || derivedBodyLabel(v));
  if (v.mpg_city || v.mpg_hwy) {
    const bits = [];
    if (v.mpg_city) bits.push(`${v.mpg_city} city`);
    if (v.mpg_hwy) bits.push(`${v.mpg_hwy} highway`);
    rows.push(['Fuel economy', `${bits.join(' / ')} MPG`]);
  }
  return rows;
}

function featureList(v) {
  return Array.isArray(v.features) ? v.features.filter(x => typeof x === 'string') : [];
}

function similarVehicles(v, all) {
  const bucket = bucketOf(v);
  const score = x => ((x.make || '').toLowerCase() === (v.make || '').toLowerCase() ? 1 : 0)
    + ((x.model || '').toLowerCase() === (v.model || '').toLowerCase() ? 2 : 0);
  return all
    .filter(x => x !== v && bucketOf(x) === bucket && vehicleKey(x))
    .sort((a, b) => score(b) - score(a) || Number(b.price || 0) - Number(a.price || 0))
    .slice(0, 4);
}

function vehicleTitle(v) {
  return decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}`.trim());
}

function photoFallbackHTML(extraClass) {
  return `<span class="photo-fallback ${extraClass}"><img class="photo-fallback-logo" src="/logo.svg" alt="NWA Car Guy logo" /><span>Photos coming — call / text Jeremy • ${PHONE}</span></span>`;
}

/* ------------------------------------------------------------- data */
const SELECT_COLS = [
  'vin', 'stock_number', 'condition', 'year', 'make', 'model', 'trim',
  'price', 'mileage', 'exterior_color', 'interior_color', 'drivetrain',
  'transmission', 'engine', 'body_style', 'mpg_city', 'mpg_hwy',
  'features', 'photo_url', 'photos', 'store', 'updated_at'
].join(',');

async function fetchVehicles(supabaseUrl, anonKey) {
  const all = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const url = `${supabaseUrl}/rest/v1/vehicles?select=${SELECT_COLS}&is_active=eq.true&order=price.asc&limit=${pageSize}&offset=${offset}`;
    const res = await fetch(url, { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } });
    if (!res.ok) throw new Error(`Supabase vehicles fetch failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('Supabase vehicles fetch returned a non-array payload');
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

/* --------------------------------------------------------- rendering */
const SELLER_JSONLD = {
  '@type': 'Person',
  '@id': 'https://nwacarguy.com/#jeremy',
  name: 'Jeremy Phillips',
  jobTitle: 'Sales Consultant',
  worksFor: {
    '@type': 'AutoDealer',
    name: 'Springdale Ford',
    address: {
      '@type': 'PostalAddress',
      streetAddress: '2259 N Thompson St',
      addressLocality: 'Springdale',
      addressRegion: 'AR'
    }
  },
  telephone: '+1-479-409-7545',
  url: 'https://nwacarguy.com/'
};

function headerHTML() {
  return `
  <header class="site-header">
    <a class="logo-link" href="/" aria-label="NWA Car Guy — home"><img src="/logo.svg" alt="NWA Car Guy logo" /></a>
    <div class="header-actions">
      <nav class="header-nav">
        <a href="/#/inventory">Inventory</a>
        <a href="/#/reviews">Reviews</a>
        <a href="/blog/">Blog</a>
        <a href="/trade">What's my trade worth?</a>
        <a href="sms:${PHONE_DIGITS}">Text Jeremy</a>
      </nav>
      <a class="call-btn" href="tel:${PHONE_DIGITS}">${PHONE}</a>
    </div>
  </header>`;
}

function footerHTML() {
  return `
  <footer class="site-footer">
    <div class="big">One guy. Every truck. No runaround.</div>
    <div>Jeremy Phillips &bull; Springdale, Arkansas &bull; Call / Text ${PHONE}</div>
    <div class="legal"><a href="/blog/">Blog</a> &middot; <a href="https://nwacarguy.com/privacy">Privacy Policy</a> &middot; <a href="https://nwacarguy.com/terms">Terms &amp; Conditions</a></div>
    <p class="fine">Pricing, availability, equipment, and mileage should be verified before purchase. Inventory is shared across Lewis Automotive Group stores. This site is operated by Jeremy Phillips as an inventory and lead tool.</p>
  </footer>`;
}

/* Inline analytics, mirroring public/trade.html: anonymous session
   id in sessionStorage, fire-and-forget POST to site_events. This
   vehicle's fields are baked in; the page value is its static path.
   Fires one vehicle_view on load (the SPA does the same when its
   detail page renders) plus call_click / text_click for tel:/sms:
   taps. Best-effort only — every failure is swallowed. */
function trackingScript(v, pagePath, supabaseUrl, anonKey) {
  const payload = JSON.stringify({
    stock: v.stock_number || null,
    vin: v.vin || null,
    title: vehicleTitle(v),
    page: pagePath
  });
  return `<script>
  (function () {
    var SUPABASE_URL = ${JSON.stringify(supabaseUrl)};
    var SUPABASE_ANON_KEY = ${JSON.stringify(anonKey)};
    var VEHICLE = ${payload};
    function analyticsSessionId() {
      try {
        var sid = sessionStorage.getItem('nwa-sid');
        if (!sid) {
          sid = (window.crypto && crypto.randomUUID)
            ? crypto.randomUUID()
            : Date.now() + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
          sessionStorage.setItem('nwa-sid', sid);
        }
        return sid;
      } catch (e) { return null; }
    }
    function trackEvent(eventType) {
      try {
        fetch(SUPABASE_URL + '/rest/v1/site_events', {
          method: 'POST',
          headers: {
            'apikey': SUPABASE_ANON_KEY,
            'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
            'Content-Type': 'application/json',
            'Prefer': 'return=minimal'
          },
          body: JSON.stringify({
            event_type: eventType,
            stock_number: VEHICLE.stock,
            vin: VEHICLE.vin,
            vehicle_title: VEHICLE.title,
            page: VEHICLE.page,
            referrer: document.referrer || null,
            session_id: analyticsSessionId()
          }),
          keepalive: true
        }).catch(function () {});
      } catch (e) { /* Tracking is best-effort only. */ }
    }
    trackEvent('vehicle_view');
    document.addEventListener('click', function (event) {
      try {
        var target = event.target;
        var anchor = target && target.closest
          ? target.closest('a[href^="tel:"], a[href^="sms:"]')
          : null;
        if (!anchor) return;
        var href = anchor.getAttribute('href') || '';
        trackEvent(href.indexOf('tel:') === 0 ? 'call_click' : 'text_click');
      } catch (e) { /* A tracking failure must never interfere with the tap itself. */ }
    });
  })();
  </script>`;
}

function renderVehiclePage(v, all, cssHref, supabaseUrl, anonKey) {
  const key = vehicleKey(v);
  const title = vehicleTitle(v);
  const pagePath = staticPath(v);
  const canonical = `${ORIGIN}${pagePath}`;
  const price = effPrice(v);
  const photos = usablePhotos(v);
  const bucket = bucketOf(v);
  const rows = specRows(v);
  const feats = featureList(v);
  const similar = similarVehicles(v, all);
  const metaBits = [
    (v.condition || '').toUpperCase(),
    v.mileage ? milesFmt(v.mileage) : '',
    v.stock_number ? `Stock #${v.stock_number}` : '',
    v.store || ''
  ].filter(Boolean).join(' &bull; ');
  const smsBody = encodeURIComponent(`Hi Jeremy, can you send me details on the ${title}${v.stock_number ? `, stock ${v.stock_number}` : ''}?`);
  const pageTitle = `${title} for sale in Northwest Arkansas — ${priceLabel(v)} | NWA Car Guy`;
  const descBits = [
    `${title} for sale${v.store ? ` at ${decodeEntities(v.store)}` : ''}`,
    price != null ? money(price) : 'call or text for price',
    v.mileage ? milesFmt(v.mileage) : '',
    v.stock_number ? `stock #${v.stock_number}` : ''
  ].filter(Boolean).join(' — ');
  const description = `${descBits}. Call or text Jeremy at ${PHONE} — NWA Car Guy, straight answers in writing.`;

  const offer = {
    '@type': 'Offer',
    url: canonical,
    availability: 'https://schema.org/InStock',
    itemCondition: (v.condition || '').toLowerCase() === 'new' ? 'https://schema.org/NewCondition' : 'https://schema.org/UsedCondition',
    seller: SELLER_JSONLD
  };
  if (price != null) {
    offer.price = price;
    offer.priceCurrency = 'USD';
  }
  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'Vehicle',
    name: title,
    url: canonical,
    description,
    ...(v.make ? { brand: { '@type': 'Brand', name: decodeEntities(v.make) } } : {}),
    ...(v.model ? { model: decodeEntities(v.model) } : {}),
    ...(v.year ? { vehicleModelDate: String(v.year) } : {}),
    ...(v.vin ? { vehicleIdentificationNumber: v.vin } : {}),
    ...(v.mileage != null && v.mileage !== '' ? { mileageFromOdometer: { '@type': 'QuantitativeValue', value: Number(v.mileage), unitCode: 'SMI' } } : {}),
    ...(v.exterior_color ? { color: decodeEntities(v.exterior_color) } : {}),
    ...(v.interior_color ? { vehicleInteriorColor: decodeEntities(v.interior_color) } : {}),
    ...(v.transmission ? { vehicleTransmission: decodeEntities(v.transmission) } : {}),
    ...(v.drivetrain ? { driveWheelConfiguration: decodeEntities(v.drivetrain) } : {}),
    ...(photos.length ? { image: photos } : {}),
    offers: offer
  };

  const gallery = photos.length
    ? `<img class="gallery-main" src="${esc(photos[0])}" alt="${esc(title)}" />
        ${photos.length > 1 ? `<div class="thumbs-static">${photos.slice(1).map(u => `<img src="${esc(u)}" alt="${esc(title)}" loading="lazy" />`).join('')}</div>` : ''}`
    : photoFallbackHTML('gallery-fallback');

  const similarCards = similar.map(s => {
    const sTitle = vehicleTitle(s);
    const sPhotos = usablePhotos(s);
    const sMeta = [
      (s.condition || '').toUpperCase(),
      s.mileage ? milesFmt(s.mileage) : '',
      s.stock_number ? `Stock #${s.stock_number}` : '',
      s.store || ''
    ].filter(Boolean).join(' &bull; ');
    const sHref = staticPath(s);
    return `
    <article class="card">
      <a class="card-photo" href="${sHref}">${sPhotos.length ? `<img src="${esc(sPhotos[0])}" alt="${esc(sTitle)}" loading="lazy" />` : photoFallbackHTML('card-fallback')}</a>
      <div class="body">
        <h3><a class="card-title" href="${sHref}">${esc(sTitle)}</a></h3>
        <div class="meta">${sMeta}</div>
        <div class="price">${priceLabel(s)}</div>
        <p class="guarantee">${guarantee(s)}</p>
        <a class="details-link" href="${sHref}">See photos &amp; details</a>
      </div>
    </article>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${esc(pageTitle)}</title>
    <meta name="description" content="${esc(description)}" />
    <link rel="canonical" href="${canonical}" />
    <meta property="og:title" content="${esc(pageTitle)}" />
    <meta property="og:description" content="${esc(description)}" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${canonical}" />
    ${photos.length ? `<meta property="og:image" content="${esc(photos[0])}" />` : ''}
    <script type="application/ld+json">
${JSON.stringify(jsonld, null, 2)}
    </script>
    <link rel="icon" type="image/svg+xml" href="/logo.svg" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Barlow:ital,wght@0,600;0,700;0,800;1,800&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="${cssHref}" />
    <style>
      .thumbs-static { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
      .thumbs-static img { width: 120px; height: 86px; object-fit: cover; border-radius: 9px; display: block; background: var(--bg-soft); }
      .static-note { margin-top: 18px; font-size: 14.5px; color: var(--muted); }
      .static-note a { color: var(--gold); font-weight: 700; }
    </style>
  </head>
  <body>
  ${headerHTML()}
  <div class="veh-wrap">
    <a class="back-link" href="/#/inventory?bucket=${bucket}">&larr; Back to ${esc(bucketLabel(bucket))}</a>
    <section class="vehicle-page">
      <div class="gallery">
        ${gallery}
      </div>
      <div class="vehicle-info">
        <h1>${esc(title)}</h1>
        <div class="meta">${metaBits}</div>
        <div class="price big">${priceLabel(v)}</div>
        <p class="guarantee">${guarantee(v)}</p>
        <div class="detail-ctas">
          <a class="btn-amber" href="sms:${PHONE_DIGITS}?body=${smsBody}">Text Jeremy about this vehicle</a>
          <a class="btn-dark" href="tel:${PHONE_DIGITS}">Call ${PHONE}</a>
        </div>
        ${rows.length ? `<div class="spec-grid">${rows.map(([label, val]) => `<div class="spec"><b>${esc(label)}</b><span>${esc(val)}</span></div>`).join('')}</div>` : ''}
        <p class="static-note">Shopping on the live site? <a href="/#/vehicle/${encodeURIComponent(appKey(v) || key)}">Open this vehicle in the full NWA Car Guy inventory</a> — or <a href="/#/inventory">browse everything on the ground</a>.</p>
      </div>
    </section>
    ${feats.length ? `
    <section class="features-block">
      <h2>Features &amp; equipment</h2>
      <ul class="features-list">
        ${feats.map(ft => `<li>${esc(decodeEntities(ft))}</li>`).join('')}
      </ul>
    </section>` : ''}
    ${similar.length ? `
    <h2 class="section">Similar vehicles</h2>
    <section class="grid">${similarCards}</section>` : ''}
  </div>
  ${footerHTML()}
  ${trackingScript(v, pagePath, supabaseUrl, anonKey)}
  <script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "${BEACON_TOKEN}"}'></script>
  </body>
</html>
`;
}

/* ------------------------------------------------------------ sitemap */
/* Blog URLs (static files in public/blog/, added 2026-12-15). Always
   in the sitemap — including the fallback one — because the files
   ship with every build regardless of the vehicle fetch. */
const BLOG_PATHS = [
  '/blog/',
  '/blog/negative-equity/',
  '/blog/interest-rate-markup/',
  '/blog/84-month-loan/',
  '/blog/payment-quote/',
  '/blog/qa/',
  '/blog/qa/what-will-my-payment-be/',
  '/blog/qa/do-dealers-mark-up-interest-rates/',
  '/blog/qa/real-trade-in-value/',
  '/blog/qa/upside-down-car-loan-options/',
  '/blog/qa/is-an-84-month-loan-a-good-idea/'
];

function sitemapXML(vehicleEntries) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '  <url>',
    `    <loc>${ORIGIN}/</loc>`,
    '    <changefreq>daily</changefreq>',
    '    <priority>1.0</priority>',
    '  </url>'
  ];
  for (const p of ['/trade', '/privacy', '/terms']) {
    lines.push('  <url>', `    <loc>${ORIGIN}${p}</loc>`, '  </url>');
  }
  for (const p of BLOG_PATHS) {
    lines.push('  <url>', `    <loc>${ORIGIN}${p}</loc>`, '  </url>');
  }
  for (const { loc, lastmod } of vehicleEntries) {
    lines.push('  <url>', `    <loc>${loc}</loc>`);
    if (lastmod) lines.push(`    <lastmod>${lastmod}</lastmod>`);
    lines.push('  </url>');
  }
  lines.push('</urlset>', '');
  return lines.join('\n');
}

/* ---------------------------------------------------------------- main */
async function main() {
  const env = await loadEnv();
  const supabaseUrl = (env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = env.VITE_SUPABASE_ANON_KEY || '';

  let vehicles = null;
  if (!supabaseUrl || !anonKey) {
    console.error('[gen-vehicle-pages] ERROR: VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY not set — writing fallback sitemap only.');
  } else {
    try {
      vehicles = await fetchVehicles(supabaseUrl, anonKey);
      if (!vehicles.length) {
        console.error('[gen-vehicle-pages] ERROR: Supabase returned ZERO active vehicles — treating as a data hiccup, writing fallback sitemap only.');
        vehicles = null;
      }
    } catch (e) {
      console.error(`[gen-vehicle-pages] ERROR: vehicle fetch failed (${e && e.message || e}) — writing fallback sitemap only.`);
      vehicles = null;
    }
  }

  if (!vehicles) {
    await fs.writeFile(path.join(DIST, 'sitemap.xml'), sitemapXML([]));
    console.error('[gen-vehicle-pages] Fallback sitemap written (homepage + trade/privacy/terms + blog). NO vehicle pages generated.');
    return;
  }

  // Find the built stylesheet so static pages share the site's design.
  let cssHref = null;
  try {
    const assets = await fs.readdir(path.join(DIST, 'assets'));
    const css = assets.filter(f => f.endsWith('.css')).sort()[0];
    if (css) cssHref = `/assets/${css}`;
  } catch { /* fall through */ }
  if (!cssHref) {
    console.error('[gen-vehicle-pages] ERROR: no built CSS found in dist/assets — writing fallback sitemap only.');
    await fs.writeFile(path.join(DIST, 'sitemap.xml'), sitemapXML([]));
    return;
  }

  // Fresh output dirs (deploys build from scratch anyway; this keeps
  // local rebuilds honest — a sold vehicle's page disappears).
  for (const prefix of Object.values(BUCKET_PREFIX)) {
    await fs.rm(path.join(DIST, prefix), { recursive: true, force: true });
  }

  const seenKeys = new Set();
  const entries = [];
  let written = 0;
  let collisions = 0;
  let keyMismatches = 0;
  let vinKeyed = 0;
  for (const v of vehicles) {
    // Data check (reported, never blocking): Jeremy's rule is that a
    // stock number always equals its VIN's last 8. Count violations;
    // the stock number still wins as the key either way.
    if (v.stock_number && v.vin && String(v.stock_number) !== String(v.vin).slice(-8)) keyMismatches++;
    if (!v.stock_number && v.vin) vinKeyed++;
    const key = vehicleKey(v);
    if (!key) continue;
    const pagePath = staticPath(v);
    if (seenKeys.has(pagePath)) { collisions++; continue; }
    seenKeys.add(pagePath);
    const dir = path.join(DIST, pagePath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), renderVehiclePage(v, vehicles, cssHref, supabaseUrl, anonKey));
    written++;
    const lastmod = v.updated_at && /^\d{4}-\d{2}-\d{2}/.test(v.updated_at) ? v.updated_at.slice(0, 10) : null;
    entries.push({ loc: `${ORIGIN}${pagePath}`, lastmod });
  }
  if (collisions) console.error(`[gen-vehicle-pages] WARNING: ${collisions} duplicate vehicle keys skipped (first one wins, same as the app).`);
  if (keyMismatches) console.error(`[gen-vehicle-pages] NOTE: ${keyMismatches} vehicles have a stock_number that does NOT equal the VIN's last 8 (stock number used as the key).`);
  console.log(`[gen-vehicle-pages] Key check: ${vinKeyed} vehicles keyed by VIN last-8 (no stock number); ${keyMismatches} stock/VIN-last-8 mismatches.`);

  await fs.writeFile(path.join(DIST, 'sitemap.xml'), sitemapXML(entries));
  console.log(`[gen-vehicle-pages] Wrote ${written} vehicle pages and a sitemap with ${entries.length + 4 + BLOG_PATHS.length} URLs.`);
}

main().catch(e => {
  // Last-resort fail-soft: even an unexpected generator bug must not
  // fail the deploy. (The sitemap may be stale for one build; the
  // site itself still ships.)
  console.error(`[gen-vehicle-pages] ERROR: unexpected failure (${e && e.stack || e}) — deploy continues without regenerated pages.`);
  process.exit(0);
});
