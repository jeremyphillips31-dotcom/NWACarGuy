import { createClient } from '@supabase/supabase-js';
import './styles.css';
import reviewsData from './reviews.json';
import { usablePhotos } from './photo-blocklist.js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseAnonKey);

const app = document.querySelector('#app');
const PHONE = '479-409-7545';
const PHONE_DIGITS = '4794097545';
const smsHref = `sms:${PHONE_DIGITS}`;
const telHref = `tel:${PHONE_DIGITS}`;

/* --------------------------------------------------- site analytics
   Anonymous usage counts only: vehicle detail views and call/text
   taps. The browser-session id is random, lives only in
   sessionStorage, and is never tied to a name or contact detail.
   Every insert is fire-and-forget and fails soft — including before
   the site_events migration has been run — so tracking can never
   block a page render or delay a tel:/sms: tap. */
let lastVehicleViewKey = null;

function analyticsSessionId() {
  try {
    let sid = sessionStorage.getItem('nwa-sid');
    if (!sid) {
      sid = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem('nwa-sid', sid);
    }
    return sid;
  } catch {
    return null;
  }
}

function trackEvent(eventType, vehicle = {}) {
  try {
    const vehicleTitle = vehicle.vehicle_title
      || (vehicle.year || vehicle.make || vehicle.model || vehicle.trim
        ? decodeEntities(`${vehicle.year || ''} ${vehicle.make || ''} ${vehicle.model || ''} ${vehicle.trim || ''}`.trim())
        : null);
    const payload = {
      event_type: eventType,
      stock_number: vehicle.stock_number || null,
      vin: vehicle.vin || null,
      vehicle_title: vehicleTitle || null,
      page: location.hash || '#/',
      referrer: document.referrer || null,
      session_id: analyticsSessionId()
    };
    Promise.resolve(supabase.from('site_events').insert(payload)).catch(() => {});
  } catch {
    // Tracking is best-effort only.
  }
}

document.addEventListener('click', event => {
  try {
    const target = event.target;
    const anchor = target && target.closest
      ? target.closest('a[href^="tel:"], a[href^="sms:"]')
      : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    const holder = anchor.closest('[data-stock], [data-vin], [data-title]');
    trackEvent(href.startsWith('tel:') ? 'call_click' : 'text_click', {
      stock_number: holder && holder.dataset ? holder.dataset.stock || null : null,
      vin: holder && holder.dataset ? holder.dataset.vin || null : null,
      vehicle_title: holder && holder.dataset ? holder.dataset.title || null : null
    });
  } catch {
    // A tracking failure must never interfere with the tap itself.
  }
});

// HERO PHOTO — placeholder. Jeremy will supply a real photo of himself;
// swap this one URL when it arrives.
const HERO_PHOTO = 'https://pictures.dealer.com/s/springdalefordfd/1506/9ff5307603e93fb3023048f1f7039d39x.jpg';

const STORES = [
  'Springdale Ford',
  'Lewis Ford Fayetteville',
  'Lewis Chrysler Dodge Jeep Ram',
  'Lewis Automotive Farmington'
];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function money(value) {
  if (!value || Number(value) <= 0) return 'Call for price';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
}

// The dealer feed stores some names with raw HTML entities in them
// (e.g. trim "Lariat&reg;"). Decode before rendering so cards show
// "Lariat®" instead of the literal entity text.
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

// Dealer.com's feed emits a residue "price" for units the dealer has not
// priced ("Please Call" in their system): just the dealer add-on lines
// (packages + Service & Handling fee) with no vehicle price in it —
// $379/$1,000/$1,500 on new units, $129/$250 on used. Never display a
// plainly wrong number; treat those as price-missing. effPrice is the
// single source of truth for that call — display, price filters and
// price sorts all use it, so a price-missing vehicle never sorts or
// filters as if it cost $379.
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

// The on-site detail page for a vehicle, keyed by stock number (VIN when
// a unit has no stock number).
function vehicleKey(v) {
  return v.stock_number || v.vin || null;
}
function vehicleHref(v) {
  const key = vehicleKey(v);
  return key ? `#/vehicle/${encodeURIComponent(key)}` : null;
}

// Gallery for the detail page: the vehicle's stored photos with
// every blocklisted graphic removed (see photo-blocklist.js — a
// stored "Trade Value" button or Lewis Guarantee promo must never
// render as a vehicle photo). An empty result is honest: callers
// render the "photos coming" fallback panel, never a graphic and
// never the generic placeholder.
function vehiclePhotos(v) {
  return usablePhotos(v);
}

// The no-photo fallback panel: the tailgate logo + the honest line.
// Used by the card and the detail gallery whenever vehiclePhotos()
// comes back empty.
function photoFallbackHTML(extraClass) {
  return `<span class="photo-fallback ${extraClass}"><img class="photo-fallback-logo" src="/logo.svg" alt="NWA Car Guy logo" /><span>Photos coming — call / text Jeremy • ${PHONE}</span></span>`;
}

function milesFmt(value) {
  if (!value && value !== 0) return '';
  return `${Number(value).toLocaleString()} miles`;
}

/* ------------------------------------------------------------ body style */
// The live vehicles table has no body_style column, so derive a coarse
// body style from the model name. Returns 'truck' | 'suv' | 'car' | null.
const TRUCK_MODELS = ['f-150', 'f-250', 'f-350', 'f-450', 'super duty', 'ranger', 'maverick', 'silverado', 'sierra', 'colorado', 'canyon', 'tacoma', 'tundra', 'frontier', 'titan', 'gladiator', 'ram 1500', 'ram 2500', 'ram 3500', 'ridgeline'];
const SUV_MODELS = ['bronco', 'explorer', 'expedition', 'escape', 'edge', 'ecosport', 'mach-e', 'wrangler', 'grand cherokee', 'cherokee', 'compass', 'renegade', 'wagoneer', 'durango', 'equinox', 'traverse', 'tahoe', 'suburban', 'trailblazer', 'blazer', 'acadia', 'terrain', 'yukon', 'envision', 'encore', 'enclave', 'aviator', 'nautilus', 'corsair', 'navigator', 'xt4', 'xt5', 'xt6', 'escalade', 'pilot', 'passport', 'cr-v', 'hr-v', 'rav4', 'highlander', '4runner', 'sequoia', 'pathfinder', 'armada', 'rogue', 'murano', 'kicks', 'santa fe', 'tucson', 'palisade', 'kona', 'sorento', 'telluride', 'sportage', 'seltos', 'outback', 'forester', 'ascent', 'crosstrek', 'atlas', 'tiguan', 'taos', 'cx-5', 'cx-50', 'cx-90'];

function bodyStyle(vehicle) {
  const hay = `${(vehicle.model || '').toLowerCase()} ${(vehicle.title || '').toLowerCase()}`;
  if (TRUCK_MODELS.some(m => hay.includes(m))) return 'truck';
  if (SUV_MODELS.some(m => hay.includes(m))) return 'suv';
  if (vehicle.model) return 'car';
  return null;
}

function isSuperDuty(vehicle) {
  const hay = `${(vehicle.title || '').toLowerCase()} ${(vehicle.model || '').toLowerCase()}`;
  return hay.includes('super duty') || /f-250|f-350|f-450/.test(hay);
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

/* ---------------------------------------------------------------- header */
function headerHTML() {
  return `
  <header class="site-header">
    <a class="logo-link" href="#/" aria-label="NWA Car Guy — home"><img src="/logo.svg" alt="NWA Car Guy logo" /></a>
    <div class="header-actions">
      <nav class="header-nav">
        <a href="#/inventory">Inventory</a>
        <a href="#/reviews">Reviews</a>
        <a href="/blog/">Blog</a>
        <a href="#/trade">What's my trade worth?</a>
        <a href="${smsHref}">Text Jeremy</a>
      </nav>
      <a class="call-btn" href="${telHref}">${PHONE}</a>
    </div>
  </header>`;
}

function footerHTML() {
  return `
  <footer class="site-footer">
    <div class="big">One guy. Every truck. No runaround.</div>
    <div>Jeremy Phillips &bull; Springdale, Arkansas &bull; Call / Text ${PHONE}</div>
    <div class="social"><a href="https://facebook.com/jeremy.phillips.750" target="_blank" rel="noopener">Facebook &mdash; Jeremy Phillips</a> &middot; <a href="https://www.facebook.com/TheNWACarGuy" target="_blank" rel="noopener">Facebook &mdash; NWA Car Guy</a> &middot; <a href="https://www.instagram.com/nwacarguy/" target="_blank" rel="noopener">Instagram &mdash; @nwacarguy</a> &middot; <a href="https://www.youtube.com/@NwaCarGuy" target="_blank" rel="noopener">YouTube &mdash; NwaCarGuy</a></div>
    <div class="legal"><a href="/blog/">Blog</a> &middot; <a href="https://nwacarguy.com/privacy">Privacy Policy</a> &middot; <a href="https://nwacarguy.com/terms">Terms &amp; Conditions</a></div>
    <p class="fine">Pricing, availability, equipment, and mileage should be verified before purchase. Inventory is shared across Lewis Automotive Group stores. This site is operated by Jeremy Phillips as an inventory and lead tool.</p>
  </footer>`;
}

/* --------------------------------------------------------------- reviews */
// Google reviews of Springdale Ford that mention Jeremy by name, pulled
// verbatim into src/reviews.json. They are reviews of the dealership that
// name Jeremy — never presented as reviews of this website.
const FEATURED_REVIEWERS = ['Megan Lauer', 'Edgar Cabrera', 'Dave Grover', 'Lee Taylor'];

function starsHTML(n) {
  return `<span class="stars" role="img" aria-label="${n} out of 5 stars"><span class="stars-full">${'★'.repeat(n)}</span><span class="stars-empty">${'☆'.repeat(5 - n)}</span></span>`;
}

function reviewCardHTML(r) {
  return `
    <article class="review-card">
      <div class="review-top">${starsHTML(r.stars)}<span class="review-date">${esc(r.date)}</span></div>
      <p class="review-text">${esc(r.text)}</p>
      <div class="review-name">${esc(r.name)}</div>
      <div class="review-source">Google review of Springdale Ford</div>
    </article>`;
}

function featuredReviews() {
  return FEATURED_REVIEWERS
    .map(name => reviewsData.reviews.find(r => r.name === name))
    .filter(Boolean);
}

function renderReviews() {
  const fiveStar = reviewsData.reviews.filter(r => r.stars === 5).length;
  app.innerHTML = `
  ${headerHTML()}
  <section class="page-head">
    <h1>What customers say about Jeremy</h1>
    <p>Every review below is a Google review of <strong>Springdale Ford</strong> that mentions Jeremy by name — shown word for word, exactly as it appears on Google. Springdale Ford is rated ${reviewsData.googleRating} stars across ${reviewsData.googleReviewCount.toLocaleString()} Google reviews, and ${reviewsData.jeremyReviewCount} of them name Jeremy. ${fiveStar} of those ${reviewsData.jeremyReviewCount} are five stars.</p>
  </section>
  <section class="reviews-list">
    ${reviewsData.reviews.map(reviewCardHTML).join('')}
  </section>
  <p class="reviews-note">Reviews collected from Google on December 7, 2026. They are reviews of Springdale Ford, the dealership where Jeremy works — not reviews of this website.</p>
  ${footerHTML()}`;
}

/* ------------------------------------------------------------------ home */
/* Inventory is organized into three buckets everywhere on the site:
   New Ford / New Chrysler Dodge Jeep Ram / Used vehicles. The homepage
   shows one featured row of 4 per bucket; the full grid lives on
   #/inventory behind the same bucket split. */
const BUCKETS = [
  { id: 'newford', label: 'New Ford', short: 'new Ford', seeAll: 'See all new Ford' },
  { id: 'newcdjr', label: 'New Chrysler Dodge Jeep Ram', short: 'new Chrysler Dodge Jeep Ram', seeAll: 'See all new Chrysler Dodge Jeep Ram' },
  { id: 'used', label: 'Used vehicles', short: 'used', seeAll: 'See all used vehicles' }
];
const CDJR_MAKES = ['chrysler', 'dodge', 'jeep', 'ram'];

function bucketOf(v) {
  const cond = (v.condition || '').toLowerCase();
  if (cond === 'used') return 'used';
  if (cond === 'new') {
    const make = (v.make || '').trim().toLowerCase();
    if (make === 'ford') return 'newford';
    if (CDJR_MAKES.includes(make)) return 'newcdjr';
    // Any other new make comes off the CDJR stores' lots in practice;
    // bucket it there so no live vehicle is ever invisible.
    return 'newcdjr';
  }
  return 'used';
}

function bucketLabel(id) {
  return (BUCKETS.find(b => b.id === id) || BUCKETS[0]).label;
}

function bucketShort(id) {
  return (BUCKETS.find(b => b.id === id) || BUCKETS[0]).short;
}

function defaultFilters() {
  return {
    q: '', make: 'all', model: 'all',
    minPrice: '', maxPrice: '', minYear: '', maxYear: '',
    store: 'all', superDuty: false, sort: 'price-asc',
    // Layer B facets — powered by the importer's VDP enrichment. A facet
    // only matches vehicles that actually carry the underlying data.
    bodyFacet: '', fuel: '', drivetrain: '',
    thirdRow: false, heated: false, leather: false, sunroof: false
  };
}

const inv = {
  vehicles: [],
  bucketList: [],
  filtered: [],
  loaded: false,
  loading: null,
  bucket: 'newford',
  chip: 'all',
  filters: defaultFilters()
};

function onVehiclesLoaded() {
  const n = inv.vehicles.length;
  const hc = document.querySelector('#hero-count');
  if (hc) hc.textContent = `${n} vehicles`;
  const bb = document.querySelector('#browse-btn');
  if (bb) bb.textContent = `Browse the ${n}`;
  if (document.querySelector('[data-featured]')) renderFeaturedRows();
  updateBucketCounts();
  if (document.querySelector('#inv-grid')) {
    populateFilterOptions();
    syncFilterUI();
    applyFilters();
  }
  if (document.querySelector('#veh-page')) paintVehiclePage();
}

function loadVehicles() {
  if (inv.loading) return inv.loading;
  inv.loading = (async () => {
    const pageSize = 1000;
    let from = 0;
    const all = [];
    for (;;) {
      const { data, error } = await supabase
        .from('vehicles')
        .select('*')
        .eq('is_active', true)
        .order('price', { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) throw error;
      all.push(...(data || []));
      if (!data || data.length < pageSize) break;
      from += pageSize;
    }
    inv.vehicles = all;
    inv.loaded = true;
    onVehiclesLoaded();
  })();
  return inv.loading;
}

/* ------------------------------------------------------------ card markup */
function cardNoun(v) {
  if (bodyStyle(v) === 'truck') return 'truck';
  const model = (v.model || '').toLowerCase();
  if (model.includes('bronco')) return 'Bronco';
  if ((v.make || '').toLowerCase() === 'jeep') return 'Jeep';
  return 'vehicle';
}

function vehicleCardHTML(v) {
  const title = decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}`.trim());
  const metaBits = [
    (v.condition || '').toUpperCase(),
    v.mileage ? milesFmt(v.mileage) : '',
    v.stock_number ? `Stock #${v.stock_number}` : '',
    v.store || ''
  ].filter(Boolean).join(' &bull; ');
  const smsBody = encodeURIComponent(`Hi Jeremy, can you send me details on the ${title}${v.stock_number ? `, stock ${v.stock_number}` : ''}?`);
  const href = vehicleHref(v);
  const cardPhotos = vehiclePhotos(v);
  const photoBlock = cardPhotos.length
    ? `<img src="${esc(cardPhotos[0])}" alt="${esc(title)}" loading="lazy" />`
    : photoFallbackHTML('card-fallback');
  return `
    <article class="card">
      ${href ? `<a class="card-photo" href="${href}">${photoBlock}</a>` : photoBlock}
      <div class="body">
        <h3>${href ? `<a class="card-title" href="${href}">${esc(title)}</a>` : esc(title)}</h3>
        <div class="meta">${metaBits}</div>
        <div class="price">${priceLabel(v)}</div>
        <p class="guarantee">${guarantee(v)}</p>
        <a class="text-btn" href="${smsHref}?body=${smsBody}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Text Jeremy about this ${cardNoun(v)}</a>
        ${href ? `<a class="details-link" href="${href}">See photos &amp; details</a>` : ''}
      </div>
    </article>`;
}

/* ------------------------------------------------------- featured picking */
// Take the first n vehicles from a sorted pool, allowing at most `cap`
// cards per model name so a row is not four of the same truck. A second
// pass fills any leftover slots (ignoring the cap) so a row is never
// short when the pool itself has enough vehicles.
function pickCapped(sorted, n, cap) {
  const out = [];
  const counts = {};
  for (const v of sorted) {
    const m = (v.model || '').trim();
    if ((counts[m] || 0) >= cap) continue;
    counts[m] = (counts[m] || 0) + 1;
    out.push(v);
    if (out.length === n) return out;
  }
  for (const v of sorted) {
    if (out.length >= n) break;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function featuredPicks(bucketId) {
  const pool = inv.vehicles.filter(v => bucketOf(v) === bucketId);
  let sorted;
  if (bucketId === 'used') {
    sorted = pool
      .filter(v => { const p = Number(v.price || 0); return p >= 8000 && p <= 40000; })
      .sort((a, b) => (a.mileage == null ? Infinity : Number(a.mileage)) - (b.mileage == null ? Infinity : Number(b.mileage)));
  } else {
    sorted = [...pool].sort((a, b) => Number(b.price || 0) - Number(a.price || 0));
  }
  return pickCapped(sorted, 4, 2);
}

function renderFeaturedRows() {
  document.querySelectorAll('[data-featured]').forEach(el => {
    const picks = featuredPicks(el.dataset.featured);
    el.innerHTML = picks.map(vehicleCardHTML).join('')
      || '<p class="empty">Nothing in this group right now — text me what you are after and I will hunt it down.</p>';
  });
}

/* ------------------------------------------------------------ filter logic
   Layer A (feed data): text, make/model, price range, year range, store,
   Super Duty, sort. Layer B (enrichment data): body style, engine/fuel,
   drivetrain, and feature facets — these only match vehicles whose
   detail page has been pulled, so turning one on honestly narrows the
   results to enriched vehicles until the whole fleet is enriched. */
function normBodyStyle(v) {
  const raw = (v.body_style || '').trim().toLowerCase();
  if (!raw) return null;
  if (/pickup|truck|cab/.test(raw)) return 'Truck';
  if (/sport utility|\bsuv\b/.test(raw)) return 'SUV';
  if (/sedan/.test(raw)) return 'Sedan';
  if (/coupe/.test(raw)) return 'Coupe';
  if (/minivan|\bvan\b/.test(raw)) return 'Van';
  if (/hatchback/.test(raw)) return 'Hatchback';
  if (/convertible/.test(raw)) return 'Convertible';
  if (/wagon/.test(raw)) return 'Wagon';
  return v.body_style.trim();
}

// Fuel type derived from the enriched engine text. Diesel brand names
// count even when the word "diesel" never appears ("6.7L Power Stroke").
function fuelType(v) {
  const e = (v.engine || '').toLowerCase();
  if (!e) return null;
  if (/diesel|power\s*stroke|cummins|duramax|ecodiesel/.test(e)) return 'Diesel';
  if (/\belectric\b|dual[- ]motor|single[- ]motor|\bbev\b/.test(e)) return 'Electric';
  if (/hybrid|powerboost/.test(e)) return 'Hybrid';
  return 'Gas';
}

function normDrivetrain(v) {
  const d = (v.drivetrain || '').toLowerCase();
  if (!d) return null;
  if (/4wd|4x4|four[- ]wheel/.test(d)) return '4WD';
  if (/awd|all[- ]wheel/.test(d)) return 'AWD';
  if (/fwd|front[- ]wheel/.test(d)) return 'FWD';
  if (/rwd|rear[- ]wheel/.test(d)) return 'RWD';
  return null;
}

function featureList(v) {
  return Array.isArray(v.features) ? v.features.filter(x => typeof x === 'string') : [];
}
function hasThirdRow(v) { return featureList(v).some(f => /third[\s-]?row|3rd[\s-]?row/i.test(f)); }
function hasHeatedSeats(v) { return featureList(v).some(f => /heated/i.test(f) && /seat/i.test(f)); }
function hasLeather(v) { return featureList(v).some(f => /leather(?!ette)/i.test(f)); }
function hasSunroof(v) { return featureList(v).some(f => /sunroof|moonroof|vista roof|panoramic[^.]{0,20}roof/i.test(f)); }

function sortVehicles(list) {
  const s = inv.filters.sort;
  const byKey = (get, dir) => (a, b) => {
    const x = get(a);
    const y = get(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1; // missing values always sort last
    if (y == null) return -1;
    return dir * (x - y);
  };
  const arr = [...list];
  switch (s) {
    case 'price-desc': return arr.sort(byKey(effPrice, -1));
    case 'miles-asc': return arr.sort(byKey(v => (v.mileage == null ? null : Number(v.mileage)), 1));
    case 'year-desc': return arr.sort(byKey(v => (v.year == null ? null : Number(v.year)), -1));
    default: return arr.sort(byKey(effPrice, 1)); // price-asc: today's order
  }
}

// The quick chips are shortcuts into the same filter state: Trucks/SUVs
// set the (enriched) body-style facet, Under $30K sets the max price,
// Super Duty sets its flag.
function applyChip(chip) {
  inv.chip = chip;
  const f = inv.filters;
  f.bodyFacet = ''; f.maxPrice = ''; f.superDuty = false;
  if (chip === 'truck') f.bodyFacet = 'Truck';
  if (chip === 'suv') f.bodyFacet = 'SUV';
  if (chip === 'under30') f.maxPrice = '30000';
  if (chip === 'superduty') f.superDuty = true;
  syncFilterUI();
  applyFilters();
}

function applyFilters() {
  const f = inv.filters;
  const query = f.q.trim().toLowerCase();
  inv.bucketList = inv.vehicles.filter(v => bucketOf(v) === inv.bucket);
  const poolA = inv.bucketList.filter(v => {
    const text = decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''} ${v.stock_number || ''} ${v.exterior_color || ''}`).toLowerCase();
    const p = effPrice(v);
    const priceOk = (!f.minPrice || (p != null && p >= Number(f.minPrice)))
      && (!f.maxPrice || (p != null && p <= Number(f.maxPrice)));
    const makeOk = f.make === 'all' || (v.make || '') === f.make;
    const modelOk = f.model === 'all' || (v.model || '') === f.model;
    const yearOk = (!f.minYear || (v.year != null && Number(v.year) >= Number(f.minYear)))
      && (!f.maxYear || (v.year != null && Number(v.year) <= Number(f.maxYear)));
    const storeOk = f.store === 'all' || (v.store || '') === f.store;
    const sdOk = !f.superDuty || isSuperDuty(v);
    return (!query || text.includes(query)) && priceOk && makeOk && modelOk && yearOk && storeOk && sdOk;
  });
  inv.filtered = sortVehicles(poolA.filter(v => {
    if (f.bodyFacet && normBodyStyle(v) !== f.bodyFacet) return false;
    if (f.fuel && fuelType(v) !== f.fuel) return false;
    if (f.drivetrain && normDrivetrain(v) !== f.drivetrain) return false;
    if (f.thirdRow && !hasThirdRow(v)) return false;
    if (f.heated && !hasHeatedSeats(v)) return false;
    if (f.leather && !hasLeather(v)) return false;
    if (f.sunroof && !hasSunroof(v)) return false;
    return true;
  }));
  renderInventory();
}

/* ------------------------------------------- filter control population */
function countBy(list, fn) {
  const m = new Map();
  for (const v of list) {
    const k = fn(v);
    if (k == null || k === '') continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

// Fill a select with counted options; returns the effective value (the
// current selection when it still exists in the data, else the "all"
// sentinel) so filter state can never point at an option that vanished.
function fillCountedSelect(sel, allValue, allLabel, entries, current) {
  if (!sel) return current;
  sel.innerHTML = `<option value="${esc(allValue)}">${esc(allLabel)}</option>`
    + entries.map(([val, n]) => `<option value="${esc(val)}">${esc(val)} (${n})</option>`).join('');
  const ok = [...sel.options].some(o => o.value === current);
  sel.value = ok ? current : allValue;
  return sel.value;
}

function fillYearSelect(sel, years, current) {
  if (!sel) return current;
  sel.innerHTML = '<option value="">Any year</option>'
    + years.map(y => `<option value="${y}">${y}</option>`).join('');
  const ok = [...sel.options].some(o => o.value === String(current));
  sel.value = ok ? String(current) : '';
  return sel.value;
}

function populateFilterOptions() {
  const f = inv.filters;
  inv.bucketList = inv.vehicles.filter(v => bucketOf(v) === inv.bucket);
  const list = inv.bucketList;
  const makes = [...countBy(list, v => (v.make || '').trim()).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  f.make = fillCountedSelect(document.querySelector('#f-make'), 'all', 'All makes', makes, f.make);
  populateModelOptions();
  const years = [...new Set(list.map(v => v.year).filter(y => y != null))].sort((a, b) => b - a);
  f.minYear = fillYearSelect(document.querySelector('#f-minyear'), years, f.minYear);
  f.maxYear = fillYearSelect(document.querySelector('#f-maxyear'), years, f.maxYear);
  // Layer B option lists and counts come from the same live bucket data.
  const bodies = [...countBy(list, normBodyStyle).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  f.bodyFacet = fillCountedSelect(document.querySelector('#f-bodyfacet'), '', 'Any body style', bodies, f.bodyFacet);
  const fuels = [...countBy(list, fuelType).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  f.fuel = fillCountedSelect(document.querySelector('#f-fuel'), '', 'Any engine / fuel', fuels, f.fuel);
  const drives = [...countBy(list, normDrivetrain).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  f.drivetrain = fillCountedSelect(document.querySelector('#f-drivetrain'), '', 'Any drivetrain', drives, f.drivetrain);
  const setCount = (id, n) => { const el = document.querySelector(id); if (el) el.textContent = n ? `(${n})` : ''; };
  setCount('#cnt-thirdrow', list.filter(hasThirdRow).length);
  setCount('#cnt-heated', list.filter(hasHeatedSeats).length);
  setCount('#cnt-leather', list.filter(hasLeather).length);
  setCount('#cnt-sunroof', list.filter(hasSunroof).length);
}

function populateModelOptions() {
  const f = inv.filters;
  const pool = f.make === 'all' ? inv.bucketList : inv.bucketList.filter(v => (v.make || '') === f.make);
  const models = [...countBy(pool, v => (v.model || '').trim()).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  f.model = fillCountedSelect(document.querySelector('#f-model'), 'all', 'All models', models, f.model);
}

// Push filter state into every control (after chip clicks, bucket
// switches, clear-all, and data loads).
function syncFilterUI() {
  const f = inv.filters;
  const set = (sel, val) => { const el = document.querySelector(sel); if (el) el.value = val; };
  set('#q', f.q);
  set('#f-make', f.make);
  set('#f-model', f.model);
  set('#f-minyear', f.minYear);
  set('#f-maxyear', f.maxYear);
  set('#f-store', f.store);
  set('#f-minprice', f.minPrice);
  set('#f-maxprice', f.maxPrice);
  set('#f-sort', f.sort);
  set('#f-bodyfacet', f.bodyFacet);
  set('#f-fuel', f.fuel);
  set('#f-drivetrain', f.drivetrain);
  const setChk = (sel, on) => { const el = document.querySelector(sel); if (el) el.checked = !!on; };
  setChk('#f-thirdrow', f.thirdRow);
  setChk('#f-heated', f.heated);
  setChk('#f-leather', f.leather);
  setChk('#f-sunroof', f.sunroof);
  document.querySelectorAll('.chip[data-chip]').forEach(c => c.classList.toggle('active', c.dataset.chip === inv.chip));
  const toggle = document.querySelector('#more-toggle');
  if (toggle) {
    const layerBActive = !!(f.bodyFacet || f.fuel || f.drivetrain || f.thirdRow || f.heated || f.leather || f.sunroof);
    toggle.classList.toggle('active', layerBActive);
    if (layerBActive) {
      const panel = document.querySelector('#more-panel');
      if (panel) panel.hidden = false;
    }
  }
}

function clearAllFilters() {
  inv.chip = 'all';
  // Mutate, never replace: the inventory page's control handlers hold a
  // reference to this object, so swapping it would silently disconnect
  // every control after the first clear-all.
  Object.assign(inv.filters, defaultFilters());
  populateFilterOptions();
  syncFilterUI();
  applyFilters();
}

function renderInventory() {
  const grid = document.querySelector('#inv-grid');
  const count = document.querySelector('.count-line');
  if (!grid) return;
  if (count) {
    count.textContent = inv.loaded
      ? (inv.filtered.length !== inv.bucketList.length
          ? `${inv.filtered.length} of ${inv.bucketList.length} ${bucketShort(inv.bucket)} vehicles match`
          : `${inv.bucketList.length} ${bucketShort(inv.bucket)} vehicles`)
      : 'Loading inventory...';
  }
  grid.innerHTML = inv.filtered.map(vehicleCardHTML).join('')
    || '<p class="empty">No vehicles match those filters. Try clearing the search, or text me what you are after and I will hunt it down.</p>';
}

function updateBucketCounts() {
  document.querySelectorAll('[data-bucket-count]').forEach(el => {
    const n = inv.vehicles.filter(v => bucketOf(v) === el.dataset.bucketCount).length;
    el.textContent = `${n} vehicles`;
  });
}

function markChipsCustom() {
  document.querySelectorAll('.chip[data-chip]').forEach(c => c.classList.remove('active'));
}

/* -------------------------------------------------------------------- home */
function renderHome() {
  app.innerHTML = `
  ${headerHTML()}
  <section class="hero">
    <img class="me" src="${HERO_PHOTO}" alt="Ford F-150 Platinum at Springdale Ford" />
    <div>
      <h1>I'm Jeremy. I sell Fords in Springdale — and I've got <b id="hero-count">hundreds of vehicles</b> behind me.</h1>
      <p>I'm a salesperson at Springdale Ford — and I can shop the inventory of every Lewis Automotive store for you, all on one site, with my number on every vehicle. No call center, no lead form that vanishes into a system. You get me.</p>
      <div class="cta-row">
        <a class="text" href="${smsHref}">Text me: ${PHONE}</a>
        <a class="browse" href="#/inventory" id="browse-btn">Browse inventory</a>
      </div>
      <div class="sig">Jeremy Phillips &bull; Springdale Ford &bull; Northwest Arkansas</div>
    </div>
  </section>

  <div class="search-zone">
    <div class="search-box">
      <input id="q-home" type="text" placeholder="What are you looking for? &quot;F-150&quot;, &quot;Bronco&quot;, stock #..." />
      <button id="q-home-btn" type="button">Search</button>
    </div>
  </div>

  <div class="strip">
    <div class="benefit"><b>Straight answers, in writing</b><span>The price on the site is the price — and the numbers go in writing before you ever come in. If a vehicle isn't right for you, I'll tell you that too.</span></div>
    <div class="benefit"><b>Free powertrain warranty</b><span>Eligible new vehicles include a 10-year / 120,000-mile powertrain warranty at no charge. Used coverage runs by age and mileage — I'll show you exactly what's included on yours, in writing.</span></div>
  </div>

  ${BUCKETS.map(b => `
  <section class="featured-row">
    <div class="row-head">
      <h2>${b.label}</h2>
      <a class="see-all" href="#/inventory?bucket=${b.id}">${b.seeAll} &rarr;</a>
    </div>
    <div class="grid" data-featured="${b.id}"><p class="empty">Loading inventory...</p></div>
  </section>`).join('')}

  <div class="trade-cta">
    <div class="band">
      <div>
        <h2>What's my trade worth?</h2>
        <p>No computer-generated range. A real manager appraises every trade, and I'll text you an actual number we can write a check for. I'll buy yours even if you don't buy mine.</p>
      </div>
      <a class="btn-amber" href="#/trade">Get my trade value</a>
    </div>
  </div>

  <section class="reviews-home">
    <h2>${reviewsData.jeremyReviewCount} customers name Jeremy in their Google review</h2>
    <p class="lede">Springdale Ford is rated ${reviewsData.googleRating} stars across ${reviewsData.googleReviewCount.toLocaleString()} Google reviews. These are the ones that mention me by name — word for word, straight from Google.</p>
    <div class="reviews-grid">
      ${featuredReviews().map(reviewCardHTML).join('')}
    </div>
    <a class="btn-dark reviews-all" href="#/reviews">Read all ${reviewsData.jeremyReviewCount} reviews</a>
  </section>

  ${footerHTML()}`;

  const qInput = document.querySelector('#q-home');
  const goSearch = () => {
    const val = qInput.value.trim();
    location.hash = '#/inventory' + (val ? `?q=${encodeURIComponent(val)}` : '');
  };
  document.querySelector('#q-home-btn').addEventListener('click', goSearch);
  qInput.addEventListener('keydown', e => { if (e.key === 'Enter') goSearch(); });

  loadVehicles()
    .then(() => { if (inv.loaded) onVehiclesLoaded(); })
    .catch(err => {
      document.querySelectorAll('[data-featured]').forEach(el => {
        el.innerHTML = `<p class="empty">Inventory is unavailable right now (${esc(err.message)}). Call or text me at ${PHONE} and I will look it up for you.</p>`;
      });
    });
}

/* ---------------------------------------------------------- inventory page */
function renderInventoryPage(params) {
  const bucketParam = params.get('bucket');
  inv.bucket = BUCKETS.some(b => b.id === bucketParam) ? bucketParam : 'newford';
  inv.chip = 'all';
  inv.filters = defaultFilters();
  inv.filters.q = params.get('q') || '';

  const storeOptions = STORES.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  app.innerHTML = `
  ${headerHTML()}
  <section class="inv-head">
    <h1>All inventory</h1>
    <p>Every vehicle on the ground across Lewis Automotive Group — pick a group, then search and filter inside it.</p>
  </section>

  <div class="bucket-switch" role="group" aria-label="Inventory groups">
    ${BUCKETS.map(b => `
      <button class="bucket-btn${inv.bucket === b.id ? ' active' : ''}" data-bucket="${b.id}" type="button">${b.label}<span class="bucket-count" data-bucket-count="${b.id}">${inv.loaded ? `${inv.vehicles.filter(v => bucketOf(v) === b.id).length} vehicles` : 'Loading...'}</span></button>`).join('')}
  </div>

  <div class="search-zone">
    <div class="search-box">
      <input id="q" type="text" placeholder="What are you looking for? &quot;F-150&quot;, &quot;Bronco&quot;, &quot;Platinum&quot;, stock #..." value="${esc(inv.filters.q)}" />
      <button id="q-btn" type="button">Search</button>
    </div>
    <div class="chips" role="group" aria-label="Quick filters">
      <button class="chip active" data-chip="all" type="button">All</button>
      <button class="chip" data-chip="truck" type="button">Trucks</button>
      <button class="chip" data-chip="suv" type="button">SUVs</button>
      <button class="chip" data-chip="under30" type="button">Under $30K</button>
      <button class="chip" data-chip="superduty" type="button">Super Duty</button>
    </div>
    <div class="more-filters inv-filters">
      <select id="f-make" aria-label="Make"><option value="all">All makes</option></select>
      <select id="f-model" aria-label="Model"><option value="all">All models</option></select>
      <select id="f-minyear" aria-label="Minimum year"><option value="">Any year</option></select>
      <select id="f-maxyear" aria-label="Maximum year"><option value="">Any year</option></select>
    </div>
    <div class="more-filters inv-filters">
      <select id="f-store" aria-label="Store">
        <option value="all">All stores</option>
        ${storeOptions}
      </select>
      <input id="f-minprice" type="number" inputmode="numeric" placeholder="Min price" aria-label="Minimum price" />
      <input id="f-maxprice" type="number" inputmode="numeric" placeholder="Max price" aria-label="Maximum price" />
      <select id="f-sort" aria-label="Sort by">
        <option value="price-asc">Price: low to high</option>
        <option value="price-desc">Price: high to low</option>
        <option value="miles-asc">Mileage: low to high</option>
        <option value="year-desc">Year: newest first</option>
      </select>
    </div>
    <div class="filters-actions">
      <button class="chip" id="more-toggle" type="button" aria-expanded="false">More filters — body, engine, drivetrain, features</button>
      <button class="link-btn" id="clear-filters" type="button">Clear all filters</button>
    </div>
    <div id="more-panel" hidden>
      <div class="more-filters inv-filters">
        <select id="f-bodyfacet" aria-label="Body style"><option value="">Any body style</option></select>
        <select id="f-fuel" aria-label="Engine and fuel type"><option value="">Any engine / fuel</option></select>
        <select id="f-drivetrain" aria-label="Drivetrain"><option value="">Any drivetrain</option></select>
      </div>
      <div class="facet-checks">
        <label><input type="checkbox" id="f-thirdrow" /> Third-row seating <span class="facet-count" id="cnt-thirdrow"></span></label>
        <label><input type="checkbox" id="f-heated" /> Heated seats <span class="facet-count" id="cnt-heated"></span></label>
        <label><input type="checkbox" id="f-leather" /> Leather <span class="facet-count" id="cnt-leather"></span></label>
        <label><input type="checkbox" id="f-sunroof" /> Sunroof / moonroof <span class="facet-count" id="cnt-sunroof"></span></label>
      </div>
      <p class="facet-note">These filters use the extra detail pulled from each vehicle's own listing page — gallery, specs and equipment. A vehicle whose details haven't been pulled yet won't show while one of these is on; the count above always tells the truth either way.</p>
    </div>
  </div>

  <div class="count-line">Loading inventory...</div>
  <section class="grid" id="inv-grid"></section>
  ${footerHTML()}`;

  document.querySelectorAll('.bucket-btn').forEach(btn => btn.addEventListener('click', () => {
    inv.bucket = btn.dataset.bucket;
    document.querySelectorAll('.bucket-btn').forEach(b => b.classList.toggle('active', b.dataset.bucket === inv.bucket));
    populateFilterOptions();
    syncFilterUI();
    applyFilters();
  }));

  const q = document.querySelector('#q');
  q.addEventListener('input', e => { inv.filters.q = e.target.value; applyFilters(); });
  document.querySelector('#q-btn').addEventListener('click', () => {
    inv.filters.q = q.value;
    applyFilters();
    document.querySelector('#inv-grid').scrollIntoView({ behavior: 'smooth' });
  });
  document.querySelectorAll('.chip[data-chip]').forEach(c => c.addEventListener('click', () => applyChip(c.dataset.chip)));

  const f = inv.filters;
  const on = (sel, ev, fn) => { const el = document.querySelector(sel); if (el) el.addEventListener(ev, fn); };
  on('#f-make', 'change', e => { f.make = e.target.value; populateModelOptions(); syncFilterUI(); applyFilters(); });
  on('#f-model', 'change', e => { f.model = e.target.value; applyFilters(); });
  on('#f-minyear', 'change', e => { f.minYear = e.target.value; applyFilters(); });
  on('#f-maxyear', 'change', e => { f.maxYear = e.target.value; applyFilters(); });
  on('#f-store', 'change', e => { f.store = e.target.value; applyFilters(); });
  on('#f-minprice', 'input', e => { f.minPrice = e.target.value; applyFilters(); });
  on('#f-maxprice', 'input', e => { f.maxPrice = e.target.value; inv.chip = 'custom'; markChipsCustom(); applyFilters(); });
  on('#f-sort', 'change', e => { f.sort = e.target.value; applyFilters(); });
  on('#f-bodyfacet', 'change', e => { f.bodyFacet = e.target.value; inv.chip = 'custom'; markChipsCustom(); syncFilterUI(); applyFilters(); });
  on('#f-fuel', 'change', e => { f.fuel = e.target.value; syncFilterUI(); applyFilters(); });
  on('#f-drivetrain', 'change', e => { f.drivetrain = e.target.value; syncFilterUI(); applyFilters(); });
  on('#f-thirdrow', 'change', e => { f.thirdRow = e.target.checked; syncFilterUI(); applyFilters(); });
  on('#f-heated', 'change', e => { f.heated = e.target.checked; syncFilterUI(); applyFilters(); });
  on('#f-leather', 'change', e => { f.leather = e.target.checked; syncFilterUI(); applyFilters(); });
  on('#f-sunroof', 'change', e => { f.sunroof = e.target.checked; syncFilterUI(); applyFilters(); });
  on('#clear-filters', 'click', () => clearAllFilters());
  on('#more-toggle', 'click', () => {
    const panel = document.querySelector('#more-panel');
    const btn = document.querySelector('#more-toggle');
    if (!panel || !btn) return;
    panel.hidden = !panel.hidden;
    btn.setAttribute('aria-expanded', String(!panel.hidden));
  });

  if (inv.loaded) {
    populateFilterOptions();
    syncFilterUI();
    applyFilters();
  }
  loadVehicles()
    .then(() => { if (inv.loaded) onVehiclesLoaded(); })
    .catch(err => {
      const count = document.querySelector('.count-line');
      if (count) count.textContent = `Inventory is unavailable right now (${esc(err.message)}). Call or text me at ${PHONE} and I will look it up for you.`;
    });
}

/* --------------------------------------------------------- vehicle page */
let vehKey = null;

function derivedBodyLabel(v) {
  const b = bodyStyle(v);
  return b === 'truck' ? 'Truck' : b === 'suv' ? 'SUV' : b === 'car' ? 'Car' : null;
}

// Spec grid rows — only fields that actually have a value. Enriched
// fields (colors, engine, ...) render when the importer has pulled the
// vehicle's detail page; body style falls back to the derived label.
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

function similarVehicles(v) {
  const bucket = bucketOf(v);
  const score = x => ((x.make || '').toLowerCase() === (v.make || '').toLowerCase() ? 1 : 0)
    + ((x.model || '').toLowerCase() === (v.model || '').toLowerCase() ? 2 : 0);
  return inv.vehicles
    .filter(x => x !== v && bucketOf(x) === bucket)
    .sort((a, b) => score(b) - score(a) || Number(b.price || 0) - Number(a.price || 0))
    .slice(0, 4);
}

function findVehicle(key) {
  const k = (key || '').trim().toLowerCase();
  if (!k) return null;
  return inv.vehicles.find(x => (x.stock_number || '').toLowerCase() === k)
    || inv.vehicles.find(x => (x.vin || '').toLowerCase() === k)
    || null;
}

function renderVehiclePage(key) {
  vehKey = key;
  app.innerHTML = `
  ${headerHTML()}
  <div id="veh-page"><p class="veh-loading">Loading this vehicle...</p></div>
  ${footerHTML()}`;
  loadVehicles()
    .then(() => { if (inv.loaded) paintVehiclePage(); })
    .catch(err => {
      const el = document.querySelector('#veh-page');
      if (el) el.innerHTML = `<p class="veh-loading">This vehicle could not be loaded right now (${esc(err.message)}). Call or text me at ${PHONE} and I will pull it up for you.</p>`;
    });
  if (inv.loaded) paintVehiclePage();
}

function paintVehiclePage() {
  const wrap = document.querySelector('#veh-page');
  if (!wrap || vehKey == null) return;
  const v = findVehicle(vehKey);
  if (!v) {
    wrap.innerHTML = `
    <div class="veh-wrap">
      <a class="back-link" href="#/inventory">&larr; Back to inventory</a>
      <h1>That one is not on the site right now</h1>
      <p class="veh-sub">It may have sold, or the link is off. Everything currently on the ground is in the inventory — or text me the stock number and I will check it directly.</p>
      <div class="detail-ctas">
        <a class="btn-amber" href="${smsHref}">Text Jeremy</a>
        <a class="btn-dark" href="#/inventory">Browse inventory</a>
      </div>
    </div>`;
    return;
  }
  const title = decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}`.trim());
  const viewKey = `${v.stock_number || ''}|${v.vin || ''}`;
  if (lastVehicleViewKey !== viewKey) {
    lastVehicleViewKey = viewKey;
    trackEvent('vehicle_view', v);
  }
  const photos = vehiclePhotos(v);
  const metaBits = [
    (v.condition || '').toUpperCase(),
    v.mileage ? milesFmt(v.mileage) : '',
    v.stock_number ? `Stock #${v.stock_number}` : '',
    v.store || ''
  ].filter(Boolean).join(' &bull; ');
  const smsBody = encodeURIComponent(`Hi Jeremy, can you send me details on the ${title}${v.stock_number ? `, stock ${v.stock_number}` : ''}?`);
  const rows = specRows(v);
  const feats = featureList(v);
  const similar = similarVehicles(v);
  const bucket = bucketOf(v);
  wrap.innerHTML = `
  <div class="veh-wrap">
    <a class="back-link" href="#/inventory?bucket=${bucket}">&larr; Back to ${esc(bucketLabel(bucket))}</a>
    <section class="vehicle-page">
      <div class="gallery">
        ${photos.length ? `<img class="gallery-main" id="veh-main" src="${esc(photos[0])}" alt="${esc(title)}" />
        ${photos.length > 1 ? `<div class="thumbs">${photos.map((u, i) => `<button class="thumb${i === 0 ? ' active' : ''}" type="button" data-src="${esc(u)}" aria-label="Photo ${i + 1}"><img src="${esc(u)}" alt="" loading="lazy" /></button>`).join('')}</div>` : ''}` : photoFallbackHTML('gallery-fallback')}
      </div>
      <div class="vehicle-info">
        <h1>${esc(title)}</h1>
        <div class="meta">${metaBits}</div>
        <div class="price big">${priceLabel(v)}</div>
        <p class="guarantee">${guarantee(v)}</p>
        <div class="detail-ctas">
          <a class="btn-amber" href="${smsHref}?body=${smsBody}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Text Jeremy about this vehicle</a>
          <a class="btn-dark" href="${telHref}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Call ${PHONE}</a>
        </div>
        ${rows.length ? `<div class="spec-grid">${rows.map(([label, val]) => `<div class="spec"><b>${esc(label)}</b><span>${esc(val)}</span></div>`).join('')}</div>` : ''}
      </div>
    </section>
    ${feats.length ? `
    <section class="features-block">
      <h2>Features &amp; equipment</h2>
      <ul class="features-list${feats.length > 24 ? ' collapsed' : ''}">
        ${feats.map((ft, i) => `<li${i >= 24 ? ' class="extra"' : ''}>${esc(decodeEntities(ft))}</li>`).join('')}
      </ul>
      ${feats.length > 24 ? '<button class="link-btn" id="feat-toggle" type="button">Show all features</button>' : ''}
    </section>` : ''}
    ${similar.length ? `
    <h2 class="section">Similar vehicles</h2>
    <section class="grid">${similar.map(vehicleCardHTML).join('')}</section>` : ''}
  </div>`;

  const main = document.querySelector('#veh-main');
  document.querySelectorAll('.thumb').forEach(btn => btn.addEventListener('click', () => {
    if (main) main.src = btn.dataset.src;
    document.querySelectorAll('.thumb').forEach(b => b.classList.toggle('active', b === btn));
  }));
  const featToggle = document.querySelector('#feat-toggle');
  if (featToggle) featToggle.addEventListener('click', () => {
    const list = document.querySelector('.features-list');
    if (!list) return;
    const open = list.classList.toggle('collapsed') === false;
    featToggle.textContent = open ? 'Show fewer features' : 'Show all features';
  });
}

/* ----------------------------------------------------------------- trade */
// Timing promise, from the copy pack: a real manager appraises every
// trade — no appraisals on Sundays or after 6 PM (America/Chicago).
function timingPromise(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hour12: false
  }).formatToParts(now);
  const weekday = parts.find(p => p.type === 'weekday').value; // Sun, Mon, ...
  const hour = Number(parts.find(p => p.type === 'hour').value) % 24;
  if (weekday === 'Sun') return 'first thing Monday morning';
  if (hour >= 18) {
    // After 6 PM. Saturday evening rolls to Monday — the desk is closed Sunday.
    return weekday === 'Sat' ? 'first thing Monday morning' : 'first thing tomorrow morning';
  }
  return 'by the end of today';
}

// Fire-and-forget: ask the Worker to send the instant acknowledgment
// text for a lead that was just stored. The Worker re-checks consent
// against the leads table before sending, and any failure here is
// silent — it must never block or change the success UI.
const LEAD_TEXT_URL = 'https://nwa-inventory-importer.jeremyphillips31.workers.dev/lead-text';
function notifyLeadText(payload) {
  try {
    fetch(LEAD_TEXT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {});
  } catch { /* fire-and-forget */ }
}

function renderTrade() {
  const promise = timingPromise();
  app.innerHTML = `
  ${headerHTML()}
  <section class="page-head">
    <h1>What's my trade worth?</h1>
    <p>No computer-generated range. A real manager appraises every trade, and I'll text you an actual number we can write a check for.</p>
    <p>I'll buy yours even if you don't buy mine.</p>
    <div class="timing-callout">Send this now and I'll text you a starting number <strong>${promise}</strong>. A real manager appraises every trade — no appraisals on Sundays or after 6 PM. Want the firm number, the one we can write a check for? Add the guided photos after you send this, or bring it by — a number based on a guess is the kind that changes at the store.</div>
  </section>
  <form id="trade-form" class="trade-form">
    <label class="field"><span>Year</span><input name="year" inputmode="numeric" placeholder="2019" required /></label>
    <label class="field"><span>Make</span><input name="make" placeholder="Ford" required /></label>
    <label class="field"><span>Model</span><input name="model" placeholder="F-150" required /></label>
    <label class="field"><span>Mileage</span><input name="mileage" inputmode="numeric" placeholder="85,000" required /></label>
    <label class="field"><span>Condition</span>
      <select name="condition" required>
        <option value="">Pick one</option>
        <option>Excellent</option>
        <option>Good</option>
        <option>Fair</option>
      </select>
    </label>
    <label class="field"><span>Any accidents?</span>
      <select name="accidents" required>
        <option value="">Pick one</option>
        <option>No</option>
        <option>Yes</option>
      </select>
    </label>
    <label class="field"><span>Your name</span><input name="name" placeholder="Your name" required /></label>
    <label class="field"><span>Your phone number</span><input name="phone" type="tel" placeholder="479-555-0123" required /></label>
    <label class="field full"><span>Your email (optional — for the written confirmation)</span><input name="email" type="email" placeholder="you@example.com" /></label>
    <label class="field full"><span>Buying a replacement from me, or just selling yours?</span>
      <select name="intent" required>
        <option value="">Pick one</option>
        <option>Trading toward another truck</option>
        <option>Just selling mine</option>
      </select>
    </label>
    <label class="consent full"><input type="checkbox" name="text_consent" required /> Text me about my trade.</label>
    <p class="legal-links full"><a href="https://nwacarguy.com/privacy">Privacy Policy</a> &middot; <a href="https://nwacarguy.com/terms">Terms &amp; Conditions</a></p>
    <div class="form-actions">
      <button class="btn-amber" type="submit">Get my trade value</button>
      <a class="btn-ghost" href="#/trade/photos">Add photos of my trade</a>
    </div>
    <div class="qr-handoff full">
      <img src="/qr-trade.png" alt="QR code — scan to open this trade form on your phone" width="120" height="120" />
      <p><strong>On a computer?</strong> Scan this with your phone to take the trade photos — the camera's on your phone, and good photos get you a firmer number, faster.</p>
    </div>
    <p class="form-msg" id="trade-msg" role="status"></p>
  </form>
  <div class="trade-success" id="trade-success" hidden>
    <div class="success-badge" aria-hidden="true">&#10003;</div>
    <h2>Got it — thank you.</h2>
    <p>Your trade info is in, and I just texted you a confirmation. A real manager appraises every trade, so I'll text you a starting number <strong>${promise}</strong>.</p>
    <p>Straight talk: a number off a form alone is a starting number — it can move when I actually see the vehicle. The guided photos take about four minutes and get you the firm number, the one we can write a check for, faster.</p>
    <div class="form-actions">
      <a class="btn-amber" href="#/trade/photos">Now add photos — a firmer number, faster</a>
      <a class="btn-ghost" href="${smsHref}">Text Jeremy</a>
    </div>
  </div>
  ${footerHTML()}`;
  document.querySelector('#trade-form').addEventListener('submit', submitTrade);
}

async function submitTrade(event) {
  event.preventDefault();
  const form = event.target;
  const msg = document.querySelector('#trade-msg');
  const button = form.querySelector('button[type="submit"]');
  const fd = new FormData(form);
  const year = (fd.get('year') || '').toString().trim();
  const make = (fd.get('make') || '').toString().trim();
  const model = (fd.get('model') || '').toString().trim();
  const mileageRaw = (fd.get('mileage') || '').toString().replace(/[^0-9]/g, '');
  const mileageFmt = mileageRaw ? Number(mileageRaw).toLocaleString() : '';
  const name = (fd.get('name') || '').toString().trim();
  const phoneVal = (fd.get('phone') || '').toString().trim();
  const intent = (fd.get('intent') || '').toString();
  const promise = timingPromise();
  const summary = `Trade-in: ${year} ${make} ${model}${mileageFmt ? `, ${mileageFmt} miles` : ''}, condition ${fd.get('condition')}, accidents: ${fd.get('accidents')}. Intent: ${intent}. Number promised: ${promise}.`;
  button.disabled = true;
  msg.textContent = 'Sending...';
  const { error } = await supabase.from('leads').insert({
    name,
    phone: phoneVal,
    email: (fd.get('email') || '').toString().trim() || null,
    vehicle_vin: null,
    stock_number: null,
    message: summary,
    source: 'trade-widget',
    intent,
    text_consent: fd.get('text_consent') === 'on',
    status: 'new'
  });
  button.disabled = false;
  if (error) {
    msg.textContent = `Something went wrong sending that. Call or text me at ${PHONE} and I will take it from there.`;
    return;
  }
  if (fd.get('text_consent') === 'on' && phoneVal) {
    notifyLeadText({ name, phone: phoneVal, vehicle: `${year} ${make} ${model}`.trim(), source: 'trade-widget' });
  }
  writeTradeContext({
    name, phone: phoneVal, intent,
    vehicle: `${year} ${make} ${model}`.trim(),
    mileage: mileageFmt
  });
  form.reset();
  form.hidden = true;
  msg.textContent = '';
  const success = document.querySelector('#trade-success');
  if (success) {
    success.hidden = false;
    success.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

/* ------------------------------------------------------------ photo flow */
// Guided trade-in photo capture, modeled on the PAVE/Driveway flow:
// texted link -> full-screen mobile web flow -> LIVE camera with the
// shot outline overlaid on the view -> quality gate (resolution /
// exposure / blur) -> AI content check on the Worker (is this really
// the VIN sticker / the odometer / the front of the vehicle?) ->
// review -> submit. There is no file upload anywhere in this flow,
// deliberately: an upload lets a customer send any picture they
// already have, and the quality gate alone cannot tell a photo of
// the vehicle from a photo of a screen.
const SHOTS = [
  { key: 'vin', label: 'VIN barcode', required: true, outline: 'vin', instruction: "Open the driver door and photograph the VIN barcode sticker on the door frame, inside the frame lines." },
  { key: 'odometer', label: 'Odometer', required: true, outline: 'dash', instruction: 'Start the vehicle and photograph the dash so the mileage reading is clear.' },
  { key: 'front', label: 'Front', required: true, outline: 'front', instruction: 'Stand in front of the vehicle and fit the whole front inside the outline.' },
  { key: 'front34-driver', label: 'Front 3/4 — driver side', required: true, outline: 'three-quarter', instruction: 'Stand at the front driver-side corner, at an angle, and fit the whole vehicle inside the outline.' },
  { key: 'driver-profile', label: 'Driver side profile', required: true, outline: 'side', instruction: 'Stand square to the driver side and fit the whole side inside the outline.' },
  { key: 'rear34-driver', label: 'Rear 3/4 — driver side', required: true, outline: 'three-quarter', instruction: 'Stand at the rear driver-side corner, at an angle, and fit the whole vehicle inside the outline.' },
  { key: 'rear', label: 'Rear', required: true, outline: 'rear', instruction: 'Stand behind the vehicle and fit the whole rear inside the outline.' },
  { key: 'interior', label: 'Interior', required: true, outline: 'interior', instruction: 'Open the driver door wide and photograph the front seats and dash.' },
  { key: 'rear34-passenger', label: 'Rear 3/4 — passenger side', required: false, outline: 'three-quarter', instruction: 'Stand at the rear passenger-side corner, at an angle, and fit the whole vehicle inside the outline.' },
  { key: 'passenger-profile', label: 'Passenger side profile', required: false, outline: 'side', instruction: 'Stand square to the passenger side and fit the whole side inside the outline.' },
  { key: 'front34-passenger', label: 'Front 3/4 — passenger side', required: false, outline: 'three-quarter', instruction: 'Stand at the front passenger-side corner, at an angle, and fit the whole vehicle inside the outline.' },
  { key: 'wheel', label: 'Front wheel and tire', required: false, outline: 'wheel', instruction: 'Get close to a front wheel so the tire tread and the wheel fill the frame.' }
];
const TOTAL_SHOTS = SHOTS.length;

function outlineSVG(type) {
  const S = 'stroke="#ffffff" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0.92"';
  const F = 'stroke="#f5a300" stroke-width="2.5" fill="none" opacity="0.9"';
  const frame = `<rect x="14" y="14" width="412" height="212" rx="10" ${F} stroke-dasharray="10 8"/>`;
  const wheels = `<circle cx="112" cy="168" r="21" ${S}/><circle cx="328" cy="168" r="21" ${S}/>`;
  const sideBody = `<path d="M28 158 L40 116 Q46 100 74 94 L128 88 Q158 52 214 50 Q272 52 306 86 L376 92 Q406 96 412 116 L416 158" ${S}/><path d="M150 88 Q172 58 212 56 L212 88 Z" ${S}/><path d="M224 56 Q262 58 292 86 L224 88 Z" ${S}/>`;
  switch (type) {
    case 'front':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Front of vehicle outline">${frame}<path d="M96 196 L104 108 Q106 84 132 78 L308 78 Q334 84 336 108 L344 196" ${S}/><path d="M140 78 L156 118 L284 118 L300 78" ${S}/><rect x="176" y="140" width="88" height="26" rx="4" ${S}/><circle cx="126" cy="140" r="11" ${S}/><circle cx="314" cy="140" r="11" ${S}/><path d="M96 196 L344 196" ${S}/></svg>`;
    case 'rear':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Rear of vehicle outline">${frame}<path d="M96 196 L104 108 Q106 84 132 78 L308 78 Q334 84 336 108 L344 196" ${S}/><path d="M140 78 L152 112 L288 112 L300 78" ${S}/><rect x="118" y="128" width="34" height="14" rx="4" ${S}/><rect x="288" y="128" width="34" height="14" rx="4" ${S}/><rect x="188" y="146" width="64" height="22" rx="4" ${S}/><path d="M96 196 L344 196" ${S}/></svg>`;
    case 'side':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Side profile outline">${frame}${sideBody}${wheels}<path d="M28 158 L416 158" ${S}/></svg>`;
    case 'three-quarter':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Three-quarter view outline">${frame}<path d="M52 162 L66 118 L120 100 L300 92 L368 108 L392 128 L390 162" ${S}/><path d="M120 100 L168 66 L286 64 L300 92" ${S}/><circle cx="118" cy="164" r="20" ${S}/><circle cx="330" cy="164" r="20" ${S}/><path d="M52 162 L390 162" ${S}/><path d="M368 108 L366 162" ${S}/></svg>`;
    case 'interior':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Interior outline">${frame}<rect x="86" y="86" width="86" height="88" rx="14" ${S}/><rect x="96" y="52" width="66" height="36" rx="10" ${S}/><rect x="268" y="86" width="86" height="88" rx="14" ${S}/><rect x="278" y="52" width="66" height="36" rx="10" ${S}/><circle cx="220" cy="120" r="26" ${S}/></svg>`;
    case 'dash':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Dashboard and odometer outline">${frame}<rect x="70" y="60" width="300" height="120" rx="14" ${S}/><circle cx="150" cy="120" r="36" ${S}/><circle cx="292" cy="120" r="36" ${S}/><rect x="196" y="102" width="48" height="20" rx="4" ${F}/></svg>`;
    case 'vin':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="VIN barcode frame">${frame}<rect x="96" y="66" width="248" height="108" rx="8" ${S}/><path d="M124 88 v64 M140 88 v64 M152 88 v64 M172 88 v64 M184 88 v64 M204 88 v64 M216 88 v64 M240 88 v64 M252 88 v64 M276 88 v64 M292 88 v64 M316 88 v64" ${S}/></svg>`;
    case 'wheel':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Wheel close-up outline">${frame}<circle cx="220" cy="120" r="82" ${S}/><circle cx="220" cy="120" r="34" ${S}/><path d="M220 38 v164 M138 120 h164 M162 62 l116 116 M278 62 L162 178" ${S}/></svg>`;
    case 'damage':
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Damage close-up frame">${frame}<rect x="120" y="56" width="200" height="128" rx="10" ${S} stroke-dasharray="8 7"/><path d="M220 84 l10 22 22 2 -16 16 5 24 -21 -12 -21 12 5 -24 -16 -16 22 -2 Z" ${F}/></svg>`;
    default:
      return `<svg viewBox="0 0 440 240" role="img" aria-label="Vehicle outline">${frame}${sideBody}${wheels}</svg>`;
  }
}

// The shot outline stretched to fill the live camera stage exactly
// (the SVGs are drawn on a 440x240 canvas; preserveAspectRatio="none"
// lets the stage shape them), so the dashed frame the customer lines
// the vehicle up with is the frame the captured photo is cropped to.
function overlaySVG(type) {
  return outlineSVG(type).replace('<svg ', '<svg preserveAspectRatio="none" ');
}

let photoState = null;

const TRADE_CONTEXT_KEY = 'nwa-trade-context';

const TRADE_CONTEXT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function readTradeContext() {
  try {
    const raw = sessionStorage.getItem(TRADE_CONTEXT_KEY) || localStorage.getItem(TRADE_CONTEXT_KEY);
    if (!raw) return null;
    const ctx = JSON.parse(raw);
    // A saved trade is only carried forward for a week. After that the
    // visitor is most likely starting a different trade, and greeting
    // them with last month's vehicle is worse than asking once. A
    // context with no savedAt predates the timestamp and is expired too.
    if (!ctx || !ctx.savedAt || Date.now() - ctx.savedAt > TRADE_CONTEXT_MAX_AGE_MS) {
      clearTradeContext();
      return null;
    }
    return ctx;
  } catch { return null; }
}

// Written by the trade form AND by the photo flow's prep screen, to
// BOTH storages: sessionStorage covers the same-tab handoff, and
// localStorage means the customer enters their info exactly once —
// not again in a new tab, not again on a return visit to finish the
// photos, not a third time anywhere.
function writeTradeContext(ctx) {
  const raw = JSON.stringify({ ...ctx, savedAt: Date.now() });
  try { sessionStorage.setItem(TRADE_CONTEXT_KEY, raw); } catch { /* private mode */ }
  try { localStorage.setItem(TRADE_CONTEXT_KEY, raw); } catch { /* private mode */ }
}

function clearTradeContext() {
  try { sessionStorage.removeItem(TRADE_CONTEXT_KEY); } catch { /* private mode */ }
  try { localStorage.removeItem(TRADE_CONTEXT_KEY); } catch { /* private mode */ }
}

function freshPhotoState() {
  const ctx = readTradeContext();
  return {
    screen: 'prep', // prep | capture | damage | review | done
    idx: 0,
    pending: null, // { analysis, verdict } for the current shot
    results: {}, // shotKey -> { status, blob, thumbUrl, issues, width, height, attempts }
    damage: [], // array of result objects
    damagePending: null,
    hasContext: !!ctx,
    contact: ctx ? { name: ctx.name || '', phone: ctx.phone || '', vehicle: ctx.vehicle || '', mileage: ctx.mileage || '', intent: ctx.intent || '' }
                  : { name: '', phone: '', vehicle: '', mileage: '', intent: '' },
    consent: !!ctx,
    submitResult: null
  };
}

function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = reject;
    img.src = url;
  });
}

// Client-side quality gate: resolution, exposure, blur (Laplacian variance).
async function analyzePhoto(blob) {
  const { img, url } = await loadImageFromBlob(blob);
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  const aw = 480;
  const ah = Math.max(1, Math.round(aw * H / W));
  const c = document.createElement('canvas');
  c.width = aw; c.height = ah;
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.drawImage(img, 0, 0, aw, ah);
  const data = cx.getImageData(0, 0, aw, ah).data;
  const gray = new Float32Array(aw * ah);
  let sum = 0;
  let clipped = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    gray[p] = lum;
    sum += lum;
    if (lum >= 254 || lum <= 2) clipped++;
  }
  const mean = sum / (aw * ah);
  const clippedFrac = clipped / (aw * ah);
  // Laplacian variance over the interior (skip 2px border).
  let lsum = 0;
  let lcount = 0;
  const lap = new Float32Array(aw * ah);
  for (let y = 2; y < ah - 2; y++) {
    for (let x = 2; x < aw - 2; x++) {
      const p = y * aw + x;
      const v = 4 * gray[p] - gray[p - 1] - gray[p + 1] - gray[p - aw] - gray[p + aw];
      lap[p] = v;
      lsum += v;
      lcount++;
    }
  }
  const lmean = lsum / lcount;
  let lvar = 0;
  for (let y = 2; y < ah - 2; y++) {
    for (let x = 2; x < aw - 2; x++) {
      const d = lap[y * aw + x] - lmean;
      lvar += d * d;
    }
  }
  lvar /= lcount;

  const issues = [];
  if (Math.max(W, H) < 640) issues.push({ code: 'low-resolution', text: 'That photo came through at low resolution. Move a little closer and retake it.' });
  if (mean < 35) issues.push({ code: 'too-dark', text: 'That photo is too dark to appraise. Move the vehicle into better light and retake it.' });
  else if (mean > 228 || clippedFrac > 0.4) issues.push({ code: 'washed-out', text: 'That photo is washed out. Shade the vehicle, turn off the flash, and retake it.' });
  if (lvar < 30) issues.push({ code: 'blurry', text: 'That photo looks blurry. Hold the phone steady, give the camera a second to focus, and retake it.' });

  // Compressed copy for upload: max dimension 1600, JPEG 0.82.
  const scale = Math.min(1, 1600 / Math.max(W, H));
  const bw = Math.round(W * scale);
  const bh = Math.round(H * scale);
  const bc = document.createElement('canvas');
  bc.width = bw; bc.height = bh;
  bc.getContext('2d').drawImage(img, 0, 0, bw, bh);
  const outBlob = await new Promise(res => bc.toBlob(res, 'image/jpeg', 0.82));
  URL.revokeObjectURL(url);
  return { issues, blob: outBlob, width: W, height: H, thumbUrl: URL.createObjectURL(outBlob) };
}

/* ------------------------------------------------------- live camera
   Photos in this flow are taken with the phone's camera INSIDE this
   page. There is no file picker anywhere in the flow, on purpose: an
   upload lets a customer send any picture they already have, and the
   quality gate alone cannot tell the difference (a photo of a screen
   passes resolution/exposure/blur with ease). The stream is held in
   module state and every track is stopped the moment the live stage
   leaves the screen — see renderPhotoApp and route(). */
let camStream = null;
let camStarting = null;
let camError = false;

function stopCamera() {
  if (camStream) {
    camStream.getTracks().forEach(t => t.stop());
    camStream = null;
  }
  camStarting = null;
}

async function ensureCamera(video) {
  if (camStream && camStream.active) {
    video.srcObject = camStream;
    await video.play().catch(() => {});
    return true;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
  if (!camStarting) {
    camStarting = navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then(stream => { camStream = stream; camStarting = null; return stream; })
      .catch(err => { camStarting = null; throw err; });
  }
  const stream = await camStarting;
  if (!video.isConnected) return false;
  video.srcObject = stream;
  await video.play().catch(() => {});
  return true;
}

// Called after a live capture stage renders. On failure it sets
// camError and re-renders, which swaps the stage for the camera
// message + retry button (and does not call back in here).
function initCamera(video) {
  if (!video || camError) return;
  ensureCamera(video).then(ok => {
    if (!ok && video.isConnected && !camError) { camError = true; renderPhotoApp(); }
  }).catch(() => {
    if (video.isConnected && !camError) { camError = true; renderPhotoApp(); }
  });
}

// Capture exactly what the customer saw inside the stage: the stage
// is 4:3 and the video fills it with object-fit: cover, so crop the
// video frame the same way cover does and draw only that region.
function captureFrameBlob(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return Promise.resolve(null);
  const target = 4 / 3;
  let sw, sh, sx, sy;
  if (vw / vh > target) {
    sh = vh; sw = Math.round(vh * target); sx = Math.round((vw - sw) / 2); sy = 0;
  } else {
    sw = vw; sh = Math.round(vw / target); sx = 0; sy = Math.round((vh - sh) / 2);
  }
  const c = document.createElement('canvas');
  c.width = sw; c.height = sh;
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
  return new Promise(res => c.toBlob(res, 'image/jpeg', 0.92));
}

/* ------------------------------------------------- content checking
   The quality gate proves a photo is sharp and lit; it says nothing
   about what the photo IS. So every captured frame also goes to the
   Worker's /verify-photo endpoint, where a vision model answers a
   strict yes/no: is this actually the VIN sticker / the odometer /
   the front of the vehicle? The photo is accepted ONLY on a yes.
   Any failure — wrong content, endpoint down, network error — fails
   closed with a retake. After 2 failed attempts on the same shot the
   customer can send the photo anyway; it lands in the lead flagged. */
const VERIFY_URL = 'https://nwa-inventory-importer.jeremyphillips31.workers.dev/verify-photo';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

async function verifyShotContent(shotKey, blob) {
  const image = await blobToBase64(blob);
  const res = await fetch(VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shot: shotKey, image })
  });
  if (!res.ok) throw new Error(`verify ${res.status}`);
  return res.json();
}

// Runs a captured frame through the quality gate, then (only if the
// quality gate passes) the content check. Returns { verdict, analysis }.
async function checkCapturedPhoto(shotKey, blob) {
  const analysis = await analyzePhoto(blob);
  if (analysis.issues.length) return { verdict: 'fail', analysis };
  try {
    const v = await verifyShotContent(shotKey, analysis.blob);
    if (v && v.ok) return { verdict: 'pass', analysis };
    return {
      verdict: 'fail',
      analysis: { ...analysis, issues: [{ code: 'content', text: (v && v.reason) || 'That photo does not show what this shot needs. Retake it.' }] }
    };
  } catch {
    return {
      verdict: 'fail',
      analysis: { ...analysis, issues: [{ code: 'verify-error', text: "That photo couldn't be checked — retake it." }] }
    };
  }
}

// The live stage shared by the shot screen and the damage screen:
// video feed with the outline on top of it, or — when the camera
// could not open — the explanation and a retry button. There is no
// other way to supply a photo.
function cameraStageHTML(outlineType) {
  if (camError) {
    return `
    <div class="cam-stage cam-stage-error">
      <div class="cam-error">
        <p><strong>The camera didn't open.</strong> These photos have to be taken with your phone's camera, right here on this page — that's what lets a manager trust them enough to put a firm number on your trade. Allow camera access for this site in your browser settings, then try again.</p>
        <button class="btn-amber" id="cam-retry" type="button">Try the camera again</button>
      </div>
    </div>`;
  }
  return `
    <div class="cam-stage">
      <video id="shot-video" autoplay playsinline muted></video>
      <div class="cam-overlay">${overlaySVG(outlineType)}</div>
    </div>`;
}

function wireCameraRetry() {
  const retry = document.querySelector('#cam-retry');
  if (retry) retry.addEventListener('click', () => { camError = false; renderPhotoApp(); });
}

function photoTopbarHTML() {
  const s = photoState;
  let label = 'Trade photos';
  let count = '';
  if (s.screen === 'capture') {
    const shot = SHOTS[s.idx];
    label = shot.label;
    count = `Shot ${s.idx + 1} of ${TOTAL_SHOTS}`;
  } else if (s.screen === 'damage') {
    label = 'Damage close-ups';
    count = 'Almost done';
  } else if (s.screen === 'review') {
    label = 'Review';
    count = 'Check them over';
  } else if (s.screen === 'done') {
    label = 'Sent';
    count = '';
  }
  const progress = s.screen === 'capture' ? ((s.idx) / TOTAL_SHOTS) * 100
    : s.screen === 'damage' ? 92
    : s.screen === 'review' ? 97
    : s.screen === 'done' ? 100 : 4;
  return `
  <div class="photo-topbar">
    <span class="step-count">${esc(count || label)}</span>
    ${s.screen === 'capture' ? `<span class="shot-tag">${SHOTS[s.idx].required ? 'Required' : 'Optional — firmer number'}</span>` : `<span class="shot-tag">${esc(label)}</span>`}
  </div>
  <div class="progress-track"><div class="progress-fill" style="width:${progress}%"></div></div>`;
}

function renderPhotoApp() {
  if (!photoState) photoState = freshPhotoState();
  const s = photoState;
  // The camera runs only while a live capture stage is on screen.
  // Every other state — verdict, prep, review, done — stops the
  // tracks so the camera light is never on behind a still photo.
  const liveStage = (s.screen === 'capture' && !s.pending) ||
    (s.screen === 'damage' && s.damagePending && s.damagePending.verdict === 'live');
  if (!liveStage) stopCamera();
  if (s.screen === 'prep') return renderPhotoPrep();
  if (s.screen === 'capture') return renderPhotoCapture();
  if (s.screen === 'damage') return renderPhotoDamage();
  if (s.screen === 'review') return renderPhotoReview();
  if (s.screen === 'done') return renderPhotoDone();
}

function renderPhotoPrep() {
  const s = photoState;
  const ctxNote = s.hasContext
    ? `<div class="check-note good">Got your trade info for the ${esc(s.contact.vehicle || 'vehicle')}. Add photos and a real manager can put a firmer number on it, faster.<br><button class="link-btn" id="pf-fresh" type="button">Different vehicle? Start over</button></div>`
    : '';
  const contactFields = s.hasContext ? '' : `
    <div class="contact-mini">
      <label><span>Your name</span><input id="pf-name" value="${esc(s.contact.name)}" autocomplete="name" /></label>
      <label><span>Your phone number</span><input id="pf-phone" type="tel" value="${esc(s.contact.phone)}" autocomplete="tel" /></label>
      <label><span>Vehicle (year, make, model)</span><input id="pf-vehicle" value="${esc(s.contact.vehicle)}" placeholder="2019 Ford F-150" /></label>
      <label><span>Mileage</span><input id="pf-mileage" inputmode="numeric" value="${esc(s.contact.mileage)}" placeholder="85,000" /></label>
      <label class="consent" style="display:flex;gap:8px;align-items:center;font-weight:600;"><input type="checkbox" id="pf-consent" ${s.consent ? 'checked' : ''} /> Text me about my trade.</label>
    </div>`;
  app.innerHTML = `
  <div class="photo-app">
    ${photoTopbarHTML()}
    <div class="photo-main">
      <h1>Photograph your trade</h1>
      <p>About a dozen guided photos — roughly four minutes — is what lets a real manager put a firm number on your vehicle without seeing it in person. A number based on a guess is the kind that changes at the store. These photos are how yours doesn't.</p>
      ${ctxNote}
      <h2>Before you start</h2>
      <ul class="prep-list">
        <li>Wash the vehicle if you can — dirt hides dents.</li>
        <li>Park in an open, well-lit spot with room to walk all the way around it.</li>
        <li>Avoid direct sunlight and don't use portrait mode or flash.</li>
        <li>Don't move the vehicle once you start.</li>
        <li>Every photo is checked as you take it — if one isn't usable, it will ask you to retake it on the spot.</li>
      </ul>
      ${contactFields}
      <div class="photo-actions">
        <button class="btn-amber" id="pf-start" type="button">Start the photos</button>
        <a class="btn-ghost" href="#/trade" style="text-align:center;">Back to the trade form</a>
      </div>
      <p style="margin-top:14px;font-size:14px;">Rather not mess with photos? Just bring it by and we'll look at it in person.</p>
    </div>
  </div>`;
  const freshBtn = document.querySelector('#pf-fresh');
  if (freshBtn) freshBtn.addEventListener('click', () => {
    clearTradeContext();
    photoState = freshPhotoState();
    renderPhotoApp();
  });
  document.querySelector('#pf-start').addEventListener('click', () => {
    if (!s.hasContext) {
      s.contact.name = document.querySelector('#pf-name').value.trim();
      s.contact.phone = document.querySelector('#pf-phone').value.trim();
      s.contact.vehicle = document.querySelector('#pf-vehicle').value.trim();
      s.contact.mileage = document.querySelector('#pf-mileage').value.trim();
      s.consent = document.querySelector('#pf-consent').checked;
      if (!s.contact.name || !s.contact.phone || !s.contact.vehicle) {
        alert('I need your name, phone, and the vehicle so the photos land with the right trade.');
        return;
      }
      if (!s.consent) {
        alert('Check the text consent box so I can text you your number.');
        return;
      }
      writeTradeContext({ name: s.contact.name, phone: s.contact.phone, vehicle: s.contact.vehicle, mileage: s.contact.mileage, intent: s.contact.intent || '' });
      s.hasContext = true;
    }
    s.screen = 'capture';
    s.idx = 0;
    renderPhotoApp();
  });
}

function renderPhotoCapture() {
  const s = photoState;
  const shot = SHOTS[s.idx];
  const pending = s.pending;
  let body = '';
  if (!pending) {
    body = `
      <h2>${esc(shot.label)}</h2>
      <p>${esc(shot.instruction)}</p>
      ${cameraStageHTML(shot.outline)}
      <div class="photo-actions">
        ${camError ? '' : '<button class="btn-amber" id="shot-capture" type="button">Take photo</button>'}
        ${shot.required ? '' : '<button class="link-btn" id="shot-skip" type="button">Skip this shot</button>'}
      </div>`;
  } else if (pending.verdict === 'checking') {
    body = `
      <h2>${esc(shot.label)}</h2>
      <p>Checking that photo...</p>
      <img class="shot-preview" src="${pending.analysis.thumbUrl}" alt="Your ${esc(shot.label)} photo" />`;
  } else if (pending.verdict === 'fail') {
    const failAttempts = s.results[shot.key]?.attempts || 0;
    const canUseAnyway = failAttempts >= 2 && !!pending.analysis.blob;
    body = `
      <h2>${esc(shot.label)}</h2>
      <img class="shot-preview" src="${pending.analysis.thumbUrl}" alt="Your ${esc(shot.label)} photo" />
      <div class="check-note bad">${pending.analysis.issues.map(i => esc(i.text)).join('<br>')}</div>
      <div class="photo-actions">
        <button class="btn-amber" id="shot-retake" type="button">Retake photo</button>
        ${canUseAnyway ? '<button class="btn-ghost" id="shot-use-anyway" type="button">Use it anyway</button>' : ''}
        ${shot.required ? '' : '<button class="link-btn" id="shot-skip" type="button">Skip this shot</button>'}
      </div>`;
  } else {
    body = `
      <h2>${esc(shot.label)}</h2>
      <img class="shot-preview" src="${pending.analysis.thumbUrl}" alt="Your ${esc(shot.label)} photo" />
      <div class="check-note good">That one works.</div>
      <div class="photo-actions">
        <button class="btn-amber" id="shot-next" type="button">${s.idx + 1 >= TOTAL_SHOTS ? 'Continue' : 'Next shot'}</button>
        <button class="btn-ghost" id="shot-retake" type="button">Retake</button>
      </div>`;
  }
  app.innerHTML = `
  <div class="photo-app">
    ${photoTopbarHTML()}
    <div class="photo-main">${body}</div>
  </div>`;
  if (!pending) {
    initCamera(document.querySelector('#shot-video'));
    wireCameraRetry();
    const cap = document.querySelector('#shot-capture');
    if (cap) cap.addEventListener('click', handleShotCapture);
  }
  const retake = document.querySelector('#shot-retake');
  if (retake) retake.addEventListener('click', () => { s.pending = null; renderPhotoApp(); });
  const useAnyway = document.querySelector('#shot-use-anyway');
  if (useAnyway) useAnyway.addEventListener('click', () => {
    const a = s.pending.analysis;
    s.results[shot.key] = { status: 'ok', blob: a.blob, thumbUrl: a.thumbUrl, issues: a.issues || [], width: a.width, height: a.height, attempts: s.results[shot.key]?.attempts || 0, flagged: true };
    s.pending = null;
    advanceShot();
  });
  const skip = document.querySelector('#shot-skip');
  if (skip) skip.addEventListener('click', () => {
    s.results[shot.key] = { status: 'skipped', attempts: s.results[shot.key]?.attempts || 0 };
    s.pending = null;
    advanceShot();
  });
  const next = document.querySelector('#shot-next');
  if (next) next.addEventListener('click', () => { s.pending = null; advanceShot(); });
}

async function handleShotCapture() {
  const s = photoState;
  if (!s) return;
  const shot = SHOTS[s.idx];
  const video = document.querySelector('#shot-video');
  if (!video) return;
  const blob = await captureFrameBlob(video);
  stopCamera();
  const prevAttempts = s.results[shot.key]?.attempts || 0;
  if (!blob) {
    s.results[shot.key] = { status: 'attempt', attempts: prevAttempts + 1 };
    s.pending = { verdict: 'fail', analysis: { thumbUrl: '', issues: [{ code: 'unreadable', text: 'That photo could not be taken. Retake it.' }] } };
    renderPhotoApp();
    return;
  }
  s.pending = { verdict: 'checking', analysis: { thumbUrl: URL.createObjectURL(blob) } };
  renderPhotoApp();
  let outcome;
  try {
    outcome = await checkCapturedPhoto(shot.key, blob);
  } catch {
    outcome = { verdict: 'fail', analysis: { thumbUrl: URL.createObjectURL(blob), issues: [{ code: 'unreadable', text: 'That photo could not be read. Retake it.' }] } };
  }
  if (photoState !== s) return; // navigated away while it was checking
  if (outcome.verdict === 'pass') {
    const a = outcome.analysis;
    s.results[shot.key] = { status: 'ok', blob: a.blob, thumbUrl: a.thumbUrl, issues: [], width: a.width, height: a.height, attempts: prevAttempts };
  } else {
    s.results[shot.key] = { status: 'attempt', attempts: prevAttempts + 1 };
  }
  s.pending = outcome;
  renderPhotoApp();
}

function advanceShot() {
  const s = photoState;
  if (s.idx + 1 < TOTAL_SHOTS) {
    s.idx += 1;
    // Crossing from required (first 8) into optional shots.
    if (s.idx === 8) {
      // fall through to the optional intro via damage-style interstitial:
      // reuse capture screen; optional shots are skippable the same way.
    }
    s.screen = 'capture';
  } else {
    s.screen = 'damage';
  }
  renderPhotoApp();
}

function renderPhotoDamage() {
  const s = photoState;
  const items = s.damage.map((r, i) => `
    <div class="review-item">
      <img src="${r.thumbUrl}" alt="Damage close-up ${i + 1}" />
      <div class="r-body"><b>Damage close-up ${i + 1}</b>Looks good</div>
    </div>`).join('');
  let pendingBlock = '';
  if (s.damagePending) {
    const p = s.damagePending;
    if (p.verdict === 'live') {
      pendingBlock = `
        <p>Line the damage up inside the frame and take the photo.</p>
        ${cameraStageHTML('damage')}
        <div class="photo-actions">
          ${camError ? '' : '<button class="btn-amber" id="dmg-capture" type="button">Take photo</button>'}
          <button class="link-btn" id="dmg-discard" type="button">Cancel</button>
        </div>`;
    } else if (p.verdict === 'fail') {
      pendingBlock = `
        <img class="shot-preview" src="${p.analysis.thumbUrl}" alt="Damage photo to check" />
        <div class="check-note bad">${p.analysis.issues.map(i => esc(i.text)).join('<br>')}</div>
        <div class="photo-actions">
          <button class="btn-amber" id="dmg-retake" type="button">Retake photo</button>
          <button class="link-btn" id="dmg-discard" type="button">Discard this one</button>
        </div>`;
    } else if (p.verdict === 'pass') {
      pendingBlock = `
        <img class="shot-preview" src="${p.analysis.thumbUrl}" alt="Damage photo" />
        <div class="check-note good">That one works.</div>
        <div class="photo-actions">
          <button class="btn-amber" id="dmg-keep" type="button">Keep this photo</button>
          <button class="btn-ghost" id="dmg-retake" type="button">Retake</button>
        </div>`;
    } else {
      pendingBlock = '<p>Checking that photo...</p>';
    }
  }
  app.innerHTML = `
  <div class="photo-app">
    ${photoTopbarHTML()}
    <div class="photo-main">
      <h2>Any damage to show?</h2>
      <p>Dents, scratches, curb rash, a cracked windshield — close-ups of the flaws get you a number that holds up. Hiding them just moves the surprise to the store. Skip this if there is nothing to show.</p>
      ${items ? `<div class="review-grid">${items}</div>` : ''}
      ${pendingBlock}
      ${!s.damagePending ? `
      <div class="photo-actions">
        <button class="btn-amber" id="dmg-add" type="button">Add a damage photo</button>
        <button class="btn-dark" id="dmg-done" type="button">Review my photos</button>
      </div>` : ''}
    </div>
  </div>`;
  const add = document.querySelector('#dmg-add');
  if (add) add.addEventListener('click', () => { s.damagePending = { verdict: 'live' }; renderPhotoApp(); });
  if (s.damagePending && s.damagePending.verdict === 'live') {
    initCamera(document.querySelector('#shot-video'));
    wireCameraRetry();
    const cap = document.querySelector('#dmg-capture');
    if (cap) cap.addEventListener('click', handleDamageCapture);
  }
  const done = document.querySelector('#dmg-done');
  if (done) done.addEventListener('click', () => { s.screen = 'review'; renderPhotoApp(); });
  const keep = document.querySelector('#dmg-keep');
  if (keep) keep.addEventListener('click', () => {
    const a = s.damagePending.analysis;
    s.damage.push({ status: 'ok', blob: a.blob, thumbUrl: a.thumbUrl, issues: [], width: a.width, height: a.height });
    s.damagePending = null;
    s.damageAttempts = 0;
    renderPhotoApp();
  });
  const retake = document.querySelector('#dmg-retake');
  if (retake) retake.addEventListener('click', () => { s.damagePending = { verdict: 'live' }; renderPhotoApp(); });
  const discard = document.querySelector('#dmg-discard');
  if (discard) discard.addEventListener('click', () => { s.damagePending = null; renderPhotoApp(); });
}

async function handleDamageCapture() {
  const s = photoState;
  if (!s) return;
  const video = document.querySelector('#shot-video');
  if (!video) return;
  const blob = await captureFrameBlob(video);
  stopCamera();
  if (!blob) {
    s.damageAttempts = (s.damageAttempts || 0) + 1;
    s.damagePending = { verdict: 'fail', analysis: { thumbUrl: '', issues: [{ code: 'unreadable', text: 'That photo could not be taken. Retake it.' }] } };
    renderPhotoApp();
    return;
  }
  s.damagePending = { verdict: 'checking', analysis: { thumbUrl: URL.createObjectURL(blob) } };
  renderPhotoApp();
  let outcome;
  try {
    outcome = await checkCapturedPhoto('damage', blob);
  } catch {
    outcome = { verdict: 'fail', analysis: { thumbUrl: URL.createObjectURL(blob), issues: [{ code: 'unreadable', text: 'That photo could not be read. Retake it.' }] } };
  }
  if (photoState !== s) return; // navigated away while it was checking
  if (outcome.verdict === 'fail') s.damageAttempts = (s.damageAttempts || 0) + 1;
  s.damagePending = outcome;
  renderPhotoApp();
}

function renderPhotoReview() {
  const s = photoState;
  const items = SHOTS.map((shot, i) => {
    const r = s.results[shot.key];
    if (!r || r.status === 'skipped' || r.status === 'attempt') {
      return `<div class="review-item"><div class="r-body"><b>${esc(shot.label)}</b><span class="missing">No photo</span><br><button class="link-btn" data-retake="${i}" type="button">Take it</button></div></div>`;
    }
    return `<div class="review-item">
      <img src="${r.thumbUrl}" alt="${esc(shot.label)}" />
      <div class="r-body"><b>${esc(shot.label)}</b>Looks good<br><button class="link-btn" data-retake="${i}" type="button">Retake</button></div>
    </div>`;
  }).join('');
  const dmg = s.damage.length ? `<p style="margin-top:6px;">Damage close-ups attached: ${s.damage.length}</p>` : '';
  app.innerHTML = `
  <div class="photo-app">
    ${photoTopbarHTML()}
    <div class="photo-main">
      <h2>Review your photos</h2>
      <p>Vehicle: ${esc(s.contact.vehicle || 'Not specified')}${s.contact.mileage ? ` &bull; ${esc(s.contact.mileage)} miles` : ''}<br>
      These go to Jeremy with your trade info. He'll text your number ${timingPromise()}.</p>
      <div class="review-grid">${items}</div>
      ${dmg}
      <div class="photo-actions">
        <button class="btn-amber" id="review-submit" type="button">Send my photos</button>
        <p class="form-msg" id="review-msg" role="status"></p>
      </div>
    </div>
  </div>`;
  document.querySelectorAll('[data-retake]').forEach(btn => btn.addEventListener('click', () => {
    s.idx = Number(btn.dataset.retake);
    s.pending = null;
    s.screen = 'capture';
    renderPhotoApp();
  }));
  document.querySelector('#review-submit').addEventListener('click', submitPhotos);
}

async function submitPhotos() {
  const s = photoState;
  const msg = document.querySelector('#review-msg');
  const btn = document.querySelector('#review-submit');
  btn.disabled = true;
  msg.textContent = 'Sending...';
  // The photo folder is named with this lead's own id (generated here
  // and passed explicitly in the insert below) so the Trade Inbox can
  // tie the photos to the lead by folder name alone. Fallback keeps
  // the old timestamp-phone folder shape if randomUUID is unavailable.
  const leadId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : null;
  const folder = leadId || `${Date.now()}-${(s.contact.phone || '').replace(/[^0-9]/g, '') || 'nophone'}`;
  const lines = [];
  let captured = 0;
  let uploaded = 0;
  const entries = SHOTS.map(shot => ({ shot, r: s.results[shot.key] }));
  s.damage.forEach((r, i) => entries.push({ shot: { key: `damage-${i + 1}`, label: `Damage close-up ${i + 1}` }, r }));
  for (const { shot, r } of entries) {
    if (!r || r.status === 'skipped' || r.status === 'attempt') {
      lines.push(`${shot.label}: not taken`);
      continue;
    }
    captured++;
    const path = `${folder}/${shot.key}.jpg`;
    const flagNote = r.flagged ? ` — FLAGGED: customer sent this photo anyway after it failed the photo check (${(r.issues || []).map(i => i.code).join(', ') || 'check failed'})` : '';
    const { error } = await supabase.storage.from('trade-photos').upload(path, r.blob, { contentType: 'image/jpeg', upsert: true });
    if (!error) {
      uploaded++;
      lines.push(`${shot.label}: uploaded to trade-photos/${path}${flagNote}`);
    } else {
      lines.push(`${shot.label}: captured ${r.width}x${r.height} — UPLOAD FAILED: ${error.message}${flagNote}`);
    }
  }
  const uploadNote = captured > 0 && uploaded < captured
    ? `\nNOTE: ${captured - uploaded} of ${captured} photos did not upload (storage bucket 'trade-photos' may not exist yet — see supabase/migrations/2026-12-07-trade-photos-bucket.sql). Photo metadata is recorded here; the photos themselves were not saved.`
    : '';
  const message = `Trade photos for ${s.contact.vehicle || 'unspecified vehicle'}${s.contact.mileage ? `, ${s.contact.mileage} miles` : ''}. Submitted from the guided photo flow. Number promised: ${timingPromise()}.\n${lines.join('\n')}${uploadNote}`;
  const { error } = await supabase.from('leads').insert({
    ...(leadId ? { id: leadId } : {}),
    name: s.contact.name || null,
    phone: s.contact.phone || null,
    email: null,
    vehicle_vin: null,
    stock_number: null,
    message,
    source: 'trade-photos',
    intent: s.contact.intent || null,
    text_consent: !!s.consent,
    status: 'new'
  });
  if (error) {
    btn.disabled = false;
    msg.textContent = `Something went wrong sending that. Call or text me at ${PHONE} and I will take it from there.`;
    return;
  }
  if (s.consent && s.contact.phone) {
    notifyLeadText({ name: s.contact.name || null, phone: s.contact.phone, vehicle: s.contact.vehicle || '', source: 'trade-photos' });
  }
  s.submitResult = { captured, uploaded };
  s.screen = 'done';
  renderPhotoApp();
}

function renderPhotoDone() {
  const s = photoState;
  const r = s.submitResult || { captured: 0, uploaded: 0 };
  const photoLine = r.captured === 0
    ? 'Your trade info is in.'
    : r.uploaded === r.captured
      ? `Your info and all ${r.captured} photos are in.`
      : `Your trade info is in. The photos did not come through on this end — I'll text you about them, or just bring the vehicle by and we'll look at it in person.`;
  app.innerHTML = `
  <div class="photo-app">
    ${photoTopbarHTML()}
    <div class="photo-main">
      <h1>Got it — thank you.</h1>
      <p>${photoLine}</p>
      <p>A real manager appraises every trade, so I'll text you an actual number we can write a check for ${timingPromise()}. If you need me before then, call or text me at ${PHONE}.</p>
      <div class="photo-actions">
        <a class="btn-amber" href="${smsHref}" style="text-align:center;">Text Jeremy</a>
        <a class="btn-ghost" href="#/inventory" style="text-align:center;">Back to inventory</a>
      </div>
    </div>
  </div>`;
}

/* ---------------------------------------------------------------- router */
function route() {
  const h = location.hash || '#/';
  stopCamera();
  camError = false;
  photoState = null;
  vehKey = null;
  lastVehicleViewKey = null;
  const [path, qs] = h.split('?');
  const params = new URLSearchParams(qs || '');
  if (path.startsWith('#/vehicle/')) {
    renderVehiclePage(decodeURIComponent(path.slice('#/vehicle/'.length)));
    window.scrollTo(0, 0);
  } else if (path.startsWith('#/trade/photos')) {
    renderPhotoApp();
    window.scrollTo(0, 0);
  } else if (path.startsWith('#/reviews')) {
    renderReviews();
    window.scrollTo(0, 0);
  } else if (path.startsWith('#/trade')) {
    renderTrade();
    window.scrollTo(0, 0);
  } else if (path.startsWith('#/inventory') || path === '#inventory') {
    renderInventoryPage(params);
    window.scrollTo(0, 0);
  } else {
    renderHome();
    window.scrollTo(0, 0);
  }
}

window.addEventListener('hashchange', route);
route();
