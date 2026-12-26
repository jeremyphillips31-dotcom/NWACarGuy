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
    if (!target || !target.closest) return;
    const vehicleOf = el => {
      const holder = el.closest('[data-stock], [data-vin], [data-title]');
      return {
        stock_number: holder && holder.dataset ? holder.dataset.stock || null : null,
        vin: holder && holder.dataset ? holder.dataset.vin || null : null,
        vehicle_title: holder && holder.dataset ? holder.dataset.title || null : null
      };
    };
    // Anchors carrying data-track-event fire that event type instead of
    // the tel:/sms: defaults (the window-sticker link fires
    // sticker_view) — mirrors the static vehicle pages' tracker.
    const tagged = target.closest('a[data-track-event]');
    if (tagged) {
      trackEvent(tagged.getAttribute('data-track-event'), vehicleOf(tagged));
      return;
    }
    const anchor = target.closest('a[href^="tel:"], a[href^="sms:"]');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    trackEvent(href.startsWith('tel:') ? 'call_click' : 'text_click', vehicleOf(anchor));
  } catch {
    // A tracking failure must never interfere with the tap itself.
  }
});

/* Mobile menu: ONE delegated listener for the whole app (the header
   re-renders on every view, so nothing binds per render). Tapping the
   Menu button toggles the panel under the header; tapping any link
   inside the panel closes it again. The button is an anchor carrying
   data-track-event="menu_open", so the tracker above records the open. */
document.addEventListener('click', event => {
  try {
    const target = event.target;
    if (!target || !target.closest) return;
    const btn = target.closest('.menu-btn');
    if (btn) {
      event.preventDefault();
      const menu = document.querySelector('.mobile-menu');
      if (menu) {
        const open = menu.classList.toggle('open');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
      return;
    }
    if (target.closest('.mobile-menu a')) {
      const menu = document.querySelector('.mobile-menu');
      if (menu) menu.classList.remove('open');
      const openBtn = document.querySelector('.menu-btn');
      if (openBtn) openBtn.setAttribute('aria-expanded', 'false');
    }
  } catch {
    // Menu behavior must never break the tap that triggered it.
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
// Body class ('truck' | 'suv' | 'car' | null) for the filter pills
// and body labels. The vehicles table's body_style column is the
// authoritative source — it is populated on every row and carries
// the feed's own classification ("Truck Crew Cab", "SUV", "Sedan",
// "Pickup"...). The model-name classifier further down is only a
// fallback for a row with no body_style, and it matches whole
// tokens: the old substring match classified every "Titanium" trim
// as a Nissan Titan truck ('titan' inside 'titanium'), which put a
// Fusion sedan in the Trucks filter (live tap-test, 2026-12-24).
// Mirrors bodyStyle() in scripts/gen-vehicle-pages.mjs — keep the
// two in sync.
const TRUCK_MODELS = ['f-150', 'f-250', 'f-350', 'f-450', 'f-250sd', 'f-350sd', 'f-450sd', 'f-550sd', 'super duty', 'ranger', 'maverick', 'silverado', 'sierra', 'colorado', 'canyon', 'tacoma', 'tundra', 'frontier', 'titan', 'gladiator', 'ram 1500', 'ram 2500', 'ram 3500', 'ridgeline'];
const SUV_MODELS = ['bronco', 'explorer', 'expedition', 'escape', 'edge', 'ecosport', 'mach-e', 'wrangler', 'grand cherokee', 'cherokee', 'compass', 'renegade', 'wagoneer', 'durango', 'equinox', 'traverse', 'tahoe', 'suburban', 'trailblazer', 'blazer', 'acadia', 'terrain', 'yukon', 'envision', 'encore', 'enclave', 'aviator', 'nautilus', 'corsair', 'navigator', 'xt4', 'xt5', 'xt6', 'escalade', 'pilot', 'passport', 'cr-v', 'hr-v', 'rav4', 'highlander', '4runner', 'sequoia', 'pathfinder', 'armada', 'rogue', 'murano', 'kicks', 'santa fe', 'tucson', 'palisade', 'kona', 'sorento', 'telluride', 'sportage', 'seltos', 'outback', 'forester', 'ascent', 'crosstrek', 'atlas', 'tiguan', 'taos', 'cx-5', 'cx-50', 'cx-90'];

function bodyClassFromColumn(vehicle) {
  const b = (vehicle.body_style || '').trim().toLowerCase();
  if (!b) return null;
  if (b.includes('truck') || b === 'pickup') return 'truck';
  if (b === 'suv' || b === 'sport utility' || b === 'cuv' || b === 'crossovers' || b === 'mpv') return 'suv';
  return 'car';
}

// Whole-token match: the token must not be glued to a following
// letter, so 'titan' matches the Nissan Titan but never "Titanium",
// and 'edge' never matches inside another word.
function modelTokenHit(hay, token) {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^a-z0-9])' + esc + '(?![a-z])').test(hay);
}

function bodyStyle(vehicle) {
  const fromColumn = bodyClassFromColumn(vehicle);
  if (fromColumn) return fromColumn;
  const hay = `${(vehicle.model || '').toLowerCase()} ${(vehicle.title || '').toLowerCase()}`;
  if (TRUCK_MODELS.some(m => modelTokenHit(hay, m))) return 'truck';
  if (SUV_MODELS.some(m => modelTokenHit(hay, m))) return 'suv';
  if (vehicle.model) return 'car';
  return null;
}

// The trade-photo flow collects the vehicle as free text ("2019 Ford
// F-150"), not a structured inventory record. Derive the photo-outline
// body style from that text with the same model keywords bodyStyle()
// uses above, so there is one classifier, not two. Returns null when
// the text doesn't say — the caller then asks with one tap.
function photoBodyStyle(text) {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return null;
  if (TRUCK_MODELS.some(m => modelTokenHit(t, m))) return 'truck';
  if (SUV_MODELS.some(m => modelTokenHit(t, m))) return 'suv';
  // bodyStyle() calls any other named model a car; on free text, only
  // trust that when the text actually looks like a vehicle (a year and
  // at least two words) — otherwise ask instead of guessing.
  if (/\b(19|20)\d{2}\b/.test(t) && t.trim().split(/\s+/).length >= 2) return 'car';
  return null;
}

function isSuperDuty(vehicle) {
  /* Tightened 2026-12-25: match on model + trim only. The old
     version also read the raw feed title, which is how non-Super
     Duty trucks leaked into "super duty" results; it also missed
     the F-550SD entirely (the regex stopped at f-450). */
  const hay = `${(vehicle.model || '').toLowerCase()} ${(vehicle.trim || '').toLowerCase()}`;
  return hay.includes('super duty') || /f-(250|350|450|550)/.test(hay);
}

/* -------------------------------------- data correction layer
   (2026-12-24, Jeremy's ruling after the data-integrity scan:
   the Lewis feed's fields are NOT trusted blindly — where a
   record contradicts itself, the site displays what the vehicle
   actually is. Corrections live in this display layer, applied
   once when vehicles load; the stored data is never edited.
   Mirrors normalizeVehicle() in scripts/gen-vehicle-pages.mjs —
   keep the two in sync. Photos are NEVER gated.)

   Effective condition: demos/loaners never exceed ~5,000 miles;
   a high-mile "new" vehicle is a buy-back the store system
   reverted to its original NEW designation. Displays as USED
   when the feed says used, OR model year <= 2024, OR mileage
   > 5,000. Null mileage never flips on mileage. */
function effCondition(v) {
  const feed = (v.condition || '').toLowerCase();
  if (feed !== 'new') return 'used';
  const year = Number(v.year || 0);
  if (year && year <= 2024) return 'used';
  const miles = (v.mileage == null || v.mileage === '') ? null : Number(v.mileage);
  if (miles != null && Number.isFinite(miles) && miles > 5000) return 'used';
  return 'new';
}

/* MPG suppression: the feed sometimes maps a model's hybrid fuel
   economy onto the gasoline version. When the numbers contradict
   the powertrain, the line is omitted — never replaced. */
function isElectricOrHybrid(v) {
  const hay = `${v.engine || ''} ${v.trim || ''} ${v.model || ''}`.toLowerCase();
  return /hybrid|electric|powerboost|plug-in|phev|\bev\b/.test(hay);
}
function mpgSuppressed(v) {
  const city = Number(v.mpg_city || 0);
  const hwy = Number(v.mpg_hwy || 0);
  if (!city && !hwy) return false;
  if (city >= 38 && !isElectricOrHybrid(v)) return true;
  if (city && hwy && city - hwy > 8) return true;
  return false;
}

/* Equipment-text cleanup: strip the scraped "Disclaimer" toggle
   word and trailing " Close" artifact from feature strings. */
function cleanFeature(s) {
  return String(s)
    .replace(/\bDisclaimer\b/g, '')
    .replace(/\s+Close\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,])/g, '$1')
    .trim();
}

/* ALL-CAPS feed strings render in title case (conservative:
   >= 80% uppercase letters, digit/slash tokens untouched,
   acronyms preserved). Mirrors capsFix() in the generator. */
const TITLE_ACRONYMS = new Set(['AWD', 'FWD', 'RWD', 'GMC', 'BMW', 'XL', 'XLT', 'STX', 'GT', 'LT', 'RS', 'SS', 'RT', 'SRT', 'FX4', 'HEV', 'PHEV', 'EV', 'SLT', 'SLE', 'RTL', 'XLE', 'XSE', 'SE', 'LE', 'EX', 'LX', 'LTZ', 'RST', 'RTL-E', 'CR-V', 'HR-V', 'EX-L', 'EX-T']);
function capsFix(str) {
  if (str == null) return str;
  const s = String(str);
  const letters = s.replace(/[^A-Za-z]/g, '');
  if (letters.length < 3) return s;
  const upper = letters.replace(/[^A-Z]/g, '').length;
  if (upper / letters.length < 0.8) return s;
  return s.split(/(\s+)/).map(tok => {
    if (!tok.trim() || /\d/.test(tok) || tok.includes('/')) return tok;
    // Whole-token acronym match first: hyphenated badges (RTL-E,
    // CR-V, EX-L) never match the single-word regex below and used
    // to render "Rtl-e" / "Cr-v" / "Ex-l".
    if (TITLE_ACRONYMS.has(tok.toUpperCase())) return tok.toUpperCase();
    const m = tok.match(/^([^A-Za-z]*)([A-Za-z]+)([^A-Za-z]*)$/);
    if (!m) return tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase();
    const core = TITLE_ACRONYMS.has(m[2].toUpperCase()) ? m[2].toUpperCase() : m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
    return m[1] + core + m[3];
  }).join('');
}

/* Title dedupe (2026-12-24): collapse immediately-repeated word
   tokens in composed titles ("Ranger Ranger", "ProMaster
   Promaster"), case-insensitive. Mirrors dedupeTitle() in
   site/scripts/gen-vehicle-pages.mjs — keep in sync. */
function dedupeTitle(str) {
  if (str == null) return str;
  const toks = String(str).split(/(\s+)/);
  const out = [];
  let prev = null;
  for (const t of toks) {
    if (t.trim()) {
      const low = t.toLowerCase();
      if (prev === low) { out.pop(); continue; }
      prev = low;
    }
    out.push(t);
  }
  return out.join('');
}

function normalizeVehicle(v) {
  v.condition = effCondition(v);
  if (mpgSuppressed(v)) { v.mpg_city = null; v.mpg_hwy = null; }
  if (Array.isArray(v.features)) v.features = v.features.map(f => (typeof f === 'string' ? cleanFeature(f) : f));
  v.make = capsFix(v.make);
  v.model = capsFix(v.model);
  v.trim = capsFix(v.trim);
  if (v.title) v.title = capsFix(v.title);
  return v;
}

function guarantee(vehicle) {
  // Tier-naming lines carry the context clause (2026-12-25): the
  // named tier is the one this vehicle's year and miles qualify for.
  if ((vehicle.condition || '').toLowerCase() === 'new') return 'Includes the Lewis 10-year/120,000-mile powertrain warranty — the tier this vehicle\'s year and miles qualify for.';
  const mi = Number(vehicle.mileage || 0);
  if (!mi) return 'Ask me which Lewis Guarantee coverage applies.';
  if (mi <= 50000) return 'Lewis Guarantee: 5-year/60,000-mile warranty — the tier this vehicle\'s year and miles qualify for.';
  if (mi <= 100000) return 'Lewis Guarantee: 3-year/36,000-mile warranty — the tier this vehicle\'s year and miles qualify for.';
  if (mi <= 150000) return 'Lewis Guarantee: 6-month/6,000-mile warranty — the tier this vehicle\'s year and miles qualify for.';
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
        <a href="/blog/qa/">Ask the Salesman</a>
        <a href="#/trade">What's my trade worth?</a>
        <a href="${smsHref}">Text Jeremy</a>
      </nav>
      <div class="header-socials">
        <a href="https://www.facebook.com/TheNWACarGuy" target="_blank" rel="noopener">Facebook</a>
        <a href="https://www.instagram.com/nwacarguy/" target="_blank" rel="noopener">Instagram</a>
        <a href="https://www.youtube.com/@NwaCarGuy" target="_blank" rel="noopener">YouTube</a>
      </div>
      <a class="call-btn" href="${telHref}">${PHONE}</a>
      <a class="menu-btn" href="#" data-track-event="menu_open" aria-expanded="false">Menu</a>
    </div>
  </header>
  <nav class="mobile-menu" aria-label="Site menu">
    <a href="#/inventory">Inventory</a>
    <a href="#/reviews">Reviews</a>
    <a href="/blog/">Blog</a>
    <a href="/blog/qa/">Ask the Salesman</a>
    <a href="#/trade">What's my trade worth?</a>
    <a href="/happy-customers/">Happy Customers</a>
    <a href="${smsHref}">Text Jeremy</a>
    <a href="${telHref}">Call ${PHONE}</a>
    <div class="menu-label">Follow along</div>
    <a href="https://facebook.com/jeremy.phillips.750" target="_blank" rel="noopener">Facebook &mdash; Jeremy Phillips</a>
    <a href="https://www.facebook.com/TheNWACarGuy" target="_blank" rel="noopener">Facebook &mdash; NWA Car Guy</a>
    <a href="https://www.instagram.com/nwacarguy/" target="_blank" rel="noopener">Instagram &mdash; @nwacarguy</a>
    <a href="https://www.youtube.com/@NwaCarGuy" target="_blank" rel="noopener">YouTube &mdash; NwaCarGuy</a>
  </nav>`;
}

function footerHTML() {
  return `
  <footer class="site-footer">
    <div class="big">One guy. Every vehicle. No runaround.</div>
    <div>Jeremy Phillips &bull; Springdale, Arkansas &bull; Call / Text ${PHONE}</div>
    <div class="social"><a href="https://facebook.com/jeremy.phillips.750" target="_blank" rel="noopener">Facebook &mdash; Jeremy Phillips</a> &middot; <a href="https://www.facebook.com/TheNWACarGuy" target="_blank" rel="noopener">Facebook &mdash; NWA Car Guy</a> &middot; <a href="https://www.instagram.com/nwacarguy/" target="_blank" rel="noopener">Instagram &mdash; @nwacarguy</a> &middot; <a href="https://www.youtube.com/@NwaCarGuy" target="_blank" rel="noopener">YouTube &mdash; NwaCarGuy</a></div>
    <div class="legal"><a href="/blog/">Blog</a> &middot; <a href="/happy-customers/">Happy Customers</a> &middot; <a href="https://nwacarguy.com/privacy">Privacy Policy</a> &middot; <a href="https://nwacarguy.com/terms">Terms &amp; Conditions</a></div>
    <p class="fine">Pricing, availability, equipment, and mileage should be verified before purchase. Inventory is shared across Lewis Automotive Group stores. This website is independently operated by Jeremy Phillips to help shoppers explore available inventory and make informed vehicle-buying decisions.</p>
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
  { id: 'newcdjr', label: 'New Chrysler Dodge Jeep Ram', short: 'new Chrysler Dodge Jeep Ram', seeAll: 'See all new Chrysler Dodge Jeep Ram', btnShort: 'New CDJR' },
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

/* Window sticker (Monroney) PDF on the manufacturer's own sticker
   service, keyed by VIN — NEW vehicles only. Mirrors stickerUrl() in
   site/scripts/gen-vehicle-pages.mjs (the static vehicle pages):
   Ford serves every Ford VIN from FordDirect; Chrysler/Dodge/Jeep/
   Ram from Chrysler's hostd service. A new unit of any other make
   gets no button (no verified endpoint). */
function stickerUrl(v) {
  if ((v.condition || '').toLowerCase() !== 'new') return null;
  const vin = String(v.vin || '').trim();
  if (!vin) return null;
  const make = (v.make || '').trim().toLowerCase();
  if (make === 'ford') return `https://www.windowsticker.forddirect.com/windowsticker.pdf?vin=${encodeURIComponent(vin)}`;
  if (CDJR_MAKES.includes(make)) return `https://www.chrysler.com/hostd/windowsticker/getWindowStickerPdf.do?vin=${encodeURIComponent(vin)}`;
  return null;
}

function bucketShort(id) {
  return (BUCKETS.find(b => b.id === id) || BUCKETS[0]).short;
}

function defaultFilters() {
  return {
    q: '', make: 'all', model: 'all',
    minPrice: '', maxPrice: '', minYear: '', maxYear: '',
    store: 'all', superDuty: false, sort: 'price-asc',
    // Quick-filter groups (2026-12-24 fix): body group and max
    // mileage are their own fields so quick pills COMBINE instead
    // of replacing each other. The price pills write maxPrice.
    bodyGroup: '', maxMiles: '',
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
  bucket: 'all',
  // Snapshot of the last inventory state (bucket + filters), saved
  // on every applyFilters so leaving for a vehicle page and coming
  // back restores the shopper's place instead of resetting it.
  savedState: null,
  filters: defaultFilters()
};

function onVehiclesLoaded() {
  const n = inv.vehicles.length;
  const hc = document.querySelector('#hero-count');
  if (hc) hc.textContent = `${n} vehicles`;
  const bb = document.querySelector('#browse-btn');
  if (bb) bb.textContent = 'Browse Vehicles';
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
    // Data correction layer: normalize once at load so every view
    // (cards, detail, buckets, filters) reads corrected values.
    all.forEach(normalizeVehicle);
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
  const title = dedupeTitle(decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}`.trim()));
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

/* Featured picking, price-spread pass (2026-12-25, outside audit
   round 4): the new rows used to sort price-DESC, so the homepage
   led with four $103k–$110k Fords (CDJR $89k–$109k) and read as
   expensive-specialty-only to the sub-$30k buyer the site writes
   for. Now each row's four picks come one from each price quartile
   of its gated pool, so a row spans what the bucket actually
   costs. Quality gates: priced vehicles with at least one usable
   photo first; the pool relaxes in steps (drop the photo gate,
   then drop the priced gate) only when a step can't fill a row.
   The used row keeps its $8,000–$40,000 sanity band (now on
   effPrice, so a feed-residue "price" can't sneak a unit in) and
   prefers low miles inside each quartile; new rows prefer the
   most-photographed unit inside each quartile. The per-model cap
   of 2 still applies across the row. */
function featuredPicks(bucketId) {
  let pool = inv.vehicles.filter(v => bucketOf(v) === bucketId);
  if (bucketId === 'used') {
    pool = pool.filter(v => { const p = effPrice(v); return p != null && p >= 8000 && p <= 40000; });
  }
  const priced = pool.filter(v => effPrice(v) != null);
  const withPhoto = priced.filter(v => vehiclePhotos(v).length > 0);
  for (const tier of [withPhoto, priced, pool]) {
    if (tier.length >= 4) return quartilePicks(tier, bucketId);
  }
  return quartilePicks(pool, bucketId);
}

// One pick per price quartile of the pool (sorted by effPrice
// ascending; unpriced units, possible only in the last-resort tier,
// sort last). Inside a quartile, bandRank decides: used prefers
// low miles, new prefers the most usable photos. Top-up passes
// keep the row at 4 whenever the pool has 4+ vehicles.
function quartilePicks(pool, bucketId) {
  const sorted = [...pool].sort((a, b) => (effPrice(a) ?? Infinity) - (effPrice(b) ?? Infinity));
  const n = sorted.length;
  const counts = {};
  const capOf = v => counts[(v.model || '').trim()] || 0;
  const take = v => { counts[(v.model || '').trim()] = capOf(v) + 1; };
  const picks = [];
  for (let q = 0; q < 4 && picks.length < 4; q++) {
    const band = sorted.slice(Math.floor((q * n) / 4), Math.floor(((q + 1) * n) / 4));
    if (!band.length) continue;
    const ranked = [...band].sort((a, b) => bandRank(a, bucketId) - bandRank(b, bucketId));
    const pick = ranked.find(v => capOf(v) < 2) || ranked[0];
    take(pick);
    picks.push(pick);
  }
  for (const v of sorted) {
    if (picks.length >= 4) break;
    if (picks.includes(v) || capOf(v) >= 2) continue;
    take(v);
    picks.push(v);
  }
  for (const v of sorted) {
    if (picks.length >= 4) break;
    if (!picks.includes(v)) picks.push(v);
  }
  return picks;
}

function bandRank(v, bucketId) {
  if (bucketId === 'used') return v.mileage == null ? Infinity : Number(v.mileage);
  return -vehiclePhotos(v).length;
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

/* Quick pills (2026-12-24 fix): the old single-chip state made
   every pill REPLACE the previous one — "Trucks" then "Under $30K"
   silently dropped the Trucks filter. Pills now live in
   independent groups that AND together in applyFilters:
   - body group (Trucks / SUVs / Cars) -> filters.bodyGroup,
     matched against the derived bodyStyle() so it works on the
     whole fleet (the old pills borrowed the enrichment-only
     bodyFacet, which hid every unenriched vehicle);
   - price group (Under $15K / $20K / $30K) -> filters.maxPrice,
     mutually exclusive WITHIN the group, and the same field the
     Max price input writes, so pill and input never disagree;
   - Super Duty -> its own boolean toggle.
   Clicking an active pill again turns it off. "All" clears just
   the quick groups. */

/* Filter state <-> URL: the inventory hash carries the full state
   (#/inventory?bucket=used&body=truck&maxprice=30000...), written
   with replaceState on every applyFilters (no history spam, no
   hashchange loop), so a filtered view is shareable/bookmarkable
   and the browser Back button lands on it. applyFilters also
   snapshots the state into inv.savedState, which
   renderInventoryPage restores when the shopper returns from a
   vehicle page via its plain #/inventory links. */
const FILTER_PARAMS = [
  ['q', 'q'], ['make', 'make'], ['model', 'model'],
  ['minPrice', 'minprice'], ['maxPrice', 'maxprice'],
  ['minYear', 'minyear'], ['maxYear', 'maxyear'],
  ['store', 'store'], ['sort', 'sort'],
  ['bodyGroup', 'body'], ['maxMiles', 'maxmiles'],
  ['bodyFacet', 'bodyfacet'], ['fuel', 'fuel'], ['drivetrain', 'drivetrain']
];
const FILTER_BOOL_PARAMS = [
  ['superDuty', 'superduty'], ['thirdRow', 'thirdrow'],
  ['heated', 'heated'], ['leather', 'leather'], ['sunroof', 'sunroof']
];

function filtersFromParams(params) {
  const f = defaultFilters();
  for (const [key, param] of FILTER_PARAMS) {
    if (params.has(param)) f[key] = params.get(param);
  }
  for (const [key, param] of FILTER_BOOL_PARAMS) {
    if (params.has(param)) f[key] = params.get(param) === '1';
  }
  return f;
}

function syncFilterURL() {
  if (!document.querySelector('#inv-grid')) return;
  inv.savedState = { bucket: inv.bucket, filters: { ...inv.filters } };
  const f = inv.filters;
  const d = defaultFilters();
  const p = new URLSearchParams();
  p.set('bucket', inv.bucket);
  for (const [key, param] of FILTER_PARAMS) {
    if (f[key] !== d[key] && f[key] !== '' && f[key] != null) p.set(param, String(f[key]));
  }
  for (const [key, param] of FILTER_BOOL_PARAMS) {
    if (f[key]) p.set(param, '1');
  }
  const qs = p.toString();
  try {
    history.replaceState(null, '', `#/inventory${qs ? `?${qs}` : ''}`);
  } catch { /* replaceState can throw in odd embedding contexts; the savedState snapshot still restores the view. */ }
}

/* "Inventory updated" stamp: the freshest updated_at across the
   loaded fleet, formatted for shoppers ("Dec 24, 2026"). Mirrors
   formatUpdatedLabel() in the static generator. */
const UPDATED_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function inventoryUpdatedLabel() {
  let freshest = '';
  for (const v of inv.vehicles) {
    if (v.updated_at && String(v.updated_at) > freshest) freshest = String(v.updated_at);
  }
  if (!freshest) return null;
  const d = new Date(freshest);
  if (Number.isNaN(d.getTime())) return null;
  return `${UPDATED_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function applyFilters() {
  const f = inv.filters;
  const query = f.q.trim().toLowerCase();
  const querySquished = query.replace(/[-\s]/g, '');
  inv.bucketList = currentBucketList();
  const poolA = inv.bucketList.filter(v => {
    /* Keyword search matches title fields only — year, make, model,
       trim, stock number (2026-12-25 tightening: exterior color and
       other descriptive text no longer pull in stray matches). */
    const text = decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''} ${v.stock_number || ''}`).toLowerCase();
    /* Search matching: the raw substring, a punctuation-squished
       substring (so "f250", "F-250" and "f 250" all match the
       feed's "F-250SD"), and the Super Duty alias ("super duty"
       matches F-250SD/F-350SD/F-450SD trucks whose searchable
       text never contains the words). */
    const textOk = !query
      || text.includes(query)
      || (!!querySquished && text.replace(/[-\s]/g, '').includes(querySquished))
      || (querySquished.includes('superduty') && isSuperDuty(v));
    const p = effPrice(v);
    const priceOk = (!f.minPrice || (p != null && p >= Number(f.minPrice)))
      && (!f.maxPrice || (p != null && p <= Number(f.maxPrice)));
    const makeOk = f.make === 'all' || (v.make || '') === f.make;
    const modelOk = f.model === 'all' || (v.model || '') === f.model;
    const yearOk = (!f.minYear || (v.year != null && Number(v.year) >= Number(f.minYear)))
      && (!f.maxYear || (v.year != null && Number(v.year) <= Number(f.maxYear)));
    const storeOk = f.store === 'all' || (v.store || '') === f.store;
    const sdOk = !f.superDuty || isSuperDuty(v);
    const bodyOk = !f.bodyGroup || bodyStyle(v) === f.bodyGroup;
    const milesOk = !f.maxMiles || (v.mileage != null && Number(v.mileage) <= Number(f.maxMiles));
    return textOk && priceOk && makeOk && modelOk && yearOk && storeOk && sdOk && bodyOk && milesOk;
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
  syncFilterURL();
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
  inv.bucketList = currentBucketList();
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
  set('#f-maxmiles', f.maxMiles);
  set('#f-sort', f.sort);
  set('#f-bodyfacet', f.bodyFacet);
  set('#f-fuel', f.fuel);
  set('#f-drivetrain', f.drivetrain);
  const setChk = (sel, on) => { const el = document.querySelector(sel); if (el) el.checked = !!on; };
  setChk('#f-thirdrow', f.thirdRow);
  setChk('#f-heated', f.heated);
  setChk('#f-leather', f.leather);
  setChk('#f-sunroof', f.sunroof);
  // Quick-pill active states are DERIVED from filter state, so a
  // pill lights whenever its condition holds — whether it was set
  // by the pill, the matching input, a shared URL, or a restore.
  document.querySelectorAll('[data-bodygroup]').forEach(c => c.classList.toggle('active', f.bodyGroup === c.dataset.bodygroup));
  document.querySelectorAll('[data-pricecap]').forEach(c => c.classList.toggle('active', String(f.maxPrice) === c.dataset.pricecap));
  const sdChip = document.querySelector('[data-superduty]');
  if (sdChip) sdChip.classList.toggle('active', !!f.superDuty);
  const allChip = document.querySelector('[data-qclear]');
  if (allChip) allChip.classList.toggle('active', !f.bodyGroup && !f.maxPrice && !f.superDuty);
  const toggle = document.querySelector('#more-toggle');
  if (toggle) {
    const layerBActive = !!(f.bodyFacet || f.fuel || f.drivetrain || f.thirdRow || f.heated || f.leather || f.sunroof);
    toggle.classList.toggle('active', layerBActive);
    if (layerBActive) {
      const panel = document.querySelector('#more-panel');
      if (panel) panel.hidden = false;
    }
  }
  // Active-filter count on the mobile Filters toggle, so a shopper
  // can see filters are on while the region is collapsed. Counts
  // every control inside the collapsible region against defaults
  // (the search text lives outside the region and is not counted).
  const fcount = document.querySelector('#filters-count');
  if (fcount) {
    const d = defaultFilters();
    let n = 0;
    for (const k of ['make', 'model', 'minPrice', 'maxPrice', 'minYear', 'maxYear', 'store', 'bodyGroup', 'maxMiles', 'bodyFacet', 'fuel', 'drivetrain']) {
      if (f[k] !== d[k]) n++;
    }
    for (const k of ['superDuty', 'thirdRow', 'heated', 'leather', 'sunroof']) {
      if (f[k]) n++;
    }
    if (f.sort !== d.sort) n++;
    fcount.textContent = n ? ` (${n} on)` : '';
  }
}

function clearAllFilters() {
  // Mutate, never replace: the inventory page's control handlers hold a
  // reference to this object, so swapping it would silently disconnect
  // every control after the first clear-all.
  Object.assign(inv.filters, defaultFilters());
  // Clear-all also clears the BUCKET (round-2 audit find: after
  // clearing, a text search stayed trapped inside the previously
  // selected bucket — e.g. "Super Duty" only searched Used, and a
  // first-timer couldn't tell new matches existed). "All" is a real
  // bucket value now: the bucket list becomes the whole fleet, and
  // syncFilterURL writes bucket=all so a shared link says so too.
  inv.bucket = 'all';
  document.querySelectorAll('.bucket-btn').forEach(b => b.classList.toggle('active', b.dataset.bucket === inv.bucket));
  populateFilterOptions();
  syncFilterUI();
  applyFilters();
}

/* The vehicle pool for the current bucket — 'all' means the whole
   fleet (the state Clear-all lands in); anything else is the
   bucketOf() split used everywhere else on the site. */
function currentBucketList() {
  return inv.bucket === 'all' ? [...inv.vehicles] : inv.vehicles.filter(v => bucketOf(v) === inv.bucket);
}

function bucketCountNoun() {
  return inv.bucket === 'all' ? 'vehicles' : `${bucketShort(inv.bucket)} vehicles`;
}

function renderInventory() {
  const grid = document.querySelector('#inv-grid');
  const count = document.querySelector('.count-line');
  if (!grid) return;
  if (count) {
    count.textContent = inv.loaded
      ? (inv.filtered.length !== inv.bucketList.length
          ? `${inv.filtered.length} of ${inv.bucketList.length} ${bucketCountNoun()} match`
          : `${inv.bucketList.length} ${bucketCountNoun()}`)
      : 'Loading inventory...';
  }
  const upd = document.querySelector('#inv-updated');
  if (upd && inv.loaded) {
    const label = inventoryUpdatedLabel();
    upd.textContent = label ? `Inventory updated ${label}` : '';
  }
  grid.innerHTML = inv.filtered.map(vehicleCardHTML).join('')
    || '<p class="empty">No vehicles match those filters. Try clearing the search, or text me what you are after and I will hunt it down.</p>';
}

function updateBucketCounts() {
  document.querySelectorAll('[data-bucket-count]').forEach(el => {
    const n = el.dataset.bucketCount === 'all'
      ? inv.vehicles.length
      : inv.vehicles.filter(v => bucketOf(v) === el.dataset.bucketCount).length;
    el.textContent = `${n} vehicles`;
  });
  // Homepage featured-row counts: the SAME bucketOf() split over the
  // SAME normalized data as the inventory page and the static
  // section pages, so the numbers a shopper sees on the homepage
  // are the numbers the sections carry. (Round-2 audit reported a
  // homepage CDJR figure of 245 against /cdjr/'s 164; no count
  // element existed on the homepage in the shipped code to produce
  // it — these are the homepage's first displayed counts, computed
  // identically to every other surface.)
  document.querySelectorAll('[data-home-count]').forEach(el => {
    const n = inv.vehicles.filter(v => bucketOf(v) === el.dataset.homeCount).length;
    el.textContent = `${n} vehicles`;
  });
}

/* -------------------------------------------------------------------- home */
function renderHome() {
  app.innerHTML = `
  ${headerHTML()}
  <section class="hero">
    <img class="me" src="${HERO_PHOTO}" alt="Ford F-150 Platinum at Springdale Ford" />
    <div>
      <h1>I'm Jeremy. I sell Fords in Springdale — and I've got <b id="hero-count">hundreds of vehicles</b> behind me.</h1>
      <p>I'm Jeremy, a salesperson at Springdale Ford — and I can help you shop the inventory of every Lewis Automotive store, all on one site, with my number on every vehicle. No call center, no lead form that vanishes into a system. You get me.</p>
      <div class="cta-row">
        <a class="text" href="${smsHref}">Text me: ${PHONE}</a>
        <a class="browse" href="https://m.me/jeremy.phillips.750" target="_blank" rel="noopener" data-track-event="messenger_click">Message me on Facebook</a>
        <a class="browse" href="#/inventory" id="browse-btn">Browse Vehicles</a>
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

  <section class="ask-salesman">
    <h2>Ask the Salesman</h2>
    <p class="ask-lede">Real questions from real shoppers — answered straight, the way I'd answer them on the lot. Yours isn't here? Text it to me and I'll answer it myself.</p>
    <div class="ask-grid">
      <article class="ask-card">
        <h3>Can you just tell me what my payment will be?</h3>
        <p>Not honestly — not yet. A monthly payment isn't a price I can look up. It's the end of a math problem, and the math needs four things from your side of the deal:</p>
        <a href="/blog/qa/what-will-my-payment-be/">Read the full answer &rarr;</a>
      </article>
      <article class="ask-card">
        <h3>Do dealerships mark up your interest rate?</h3>
        <p>Many do — and it's legal, common, and invisible unless you know to look. Here's the whole trick in two sentences.</p>
        <a href="/blog/qa/do-dealers-mark-up-interest-rates/">Read the full answer &rarr;</a>
      </article>
      <article class="ask-card">
        <h3>How do I get a real number on my trade-in?</h3>
        <p>A real number comes from a real appraisal: a manager looks at your actual vehicle — its condition, mileage, accident history, tires, what it needs and what it doesn't — and puts a firm figure on it.</p>
        <a href="/blog/qa/real-trade-in-value/">Read the full answer &rarr;</a>
      </article>
      <article class="ask-card">
        <h3>Is an 84-month car loan ever a good idea?</h3>
        <p>Rarely — and only when you're choosing it from strength, not necessity: a genuinely low promotional rate, real money down, a vehicle you'll keep eight to ten years, and a payment well below what you could actually afford.</p>
        <a href="/blog/qa/is-an-84-month-loan-a-good-idea/">Read the full answer &rarr;</a>
      </article>
    </div>
    <div class="ask-actions">
      <a class="btn-amber" href="${smsHref}?body=${encodeURIComponent('Question for you: ')}" data-track-event="ask_salesman">Ask me a question</a>
      <a class="ask-more" href="/blog/qa/">See more questions and answers</a>
    </div>
  </section>

  <section class="reviews-strip">
    <span class="strip-stars" role="img" aria-label="Rated ${reviewsData.googleRating} out of 5 stars"><span class="strip-stars-bg">★★★★★</span><span class="strip-stars-fill" style="width:${(reviewsData.googleRating / 5) * 100}%">★★★★★</span></span>
    <p class="reviews-strip-text"><strong>${reviewsData.googleRating} stars</strong> across ${reviewsData.googleReviewCount.toLocaleString()} Google reviews — ${reviewsData.jeremyReviewCount} customers name Jeremy in theirs.</p>
    <a class="reviews-strip-link" href="#/reviews">Read the reviews &rarr;</a>
  </section>

  ${BUCKETS.map(b => `
  <section class="featured-row">
    <div class="row-head">
      <h2>${b.label} <span class="row-count" data-home-count="${b.id}"></span></h2>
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
  /* State entry rules (2026-12-24): an explicit URL wins — a
     shared/bookmarked filtered link, the homepage search (?q=),
     and the featured rows' ?bucket= links all arrive as params.
     With NO params (the plain #/inventory links, e.g. coming back
     from a vehicle page), restore the shopper's saved state
     instead of resetting their shopping session. First visit ever:
     defaults. Default bucket is 'all' (2026-12-25 micro-fix): the
     page heading says "All inventory", so an unspecified bucket —
     plain #/inventory, the /inventory/ redirect, the top-nav link,
     a ?q= search — must show the whole fleet, not New Ford. An
     explicit ?bucket= still wins, and the H1 names the active
     bucket so heading and content always agree. */
  const hasParams = [...params.keys()].length > 0;
  if (hasParams) {
    const bucketParam = params.get('bucket');
    inv.bucket = (bucketParam === 'all' || BUCKETS.some(b => b.id === bucketParam)) ? bucketParam : 'all';
    inv.filters = filtersFromParams(params);
  } else if (inv.savedState) {
    inv.bucket = inv.savedState.bucket;
    inv.filters = { ...defaultFilters(), ...inv.savedState.filters };
  } else {
    inv.bucket = 'all';
    inv.filters = defaultFilters();
  }

  const storeOptions = STORES.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  app.innerHTML = `
  ${headerHTML()}
  <section class="inv-head">
    <h1>${inv.bucket === 'all' ? 'All inventory' : esc(bucketLabel(inv.bucket))}</h1>
    <p>Every vehicle on the ground across Lewis Automotive Group — pick a group, then search and filter inside it.</p>
  </section>

  <div class="bucket-switch" role="group" aria-label="Inventory groups">
      <button class="bucket-btn${inv.bucket === 'all' ? ' active' : ''}" data-bucket="all" type="button">All vehicles<span class="bucket-count" data-bucket-count="all">${inv.loaded ? `${inv.vehicles.length} vehicles` : 'Loading...'}</span></button>
    ${BUCKETS.map(b => `
      <button class="bucket-btn${inv.bucket === b.id ? ' active' : ''}" data-bucket="${b.id}" type="button">${b.btnShort && b.btnShort !== b.label ? `<span class="bucket-label-long">${b.label}</span><span class="bucket-label-short">${b.btnShort}</span>` : b.label}<span class="bucket-count" data-bucket-count="${b.id}">${inv.loaded ? `${inv.vehicles.filter(v => bucketOf(v) === b.id).length} vehicles` : 'Loading...'}</span></button>`).join('')}
  </div>

  <div class="search-zone">
    <div class="search-box">
      <input id="q" type="text" placeholder="What are you looking for? &quot;F-150&quot;, &quot;Bronco&quot;, &quot;Platinum&quot;, stock #..." value="${esc(inv.filters.q)}" />
      <button id="q-btn" type="button">Search</button>
    </div>
    <button class="filters-toggle" id="filters-toggle" type="button" aria-expanded="false" aria-controls="inv-filter-region">Filters<span class="filters-count" id="filters-count"></span></button>
    <div class="inv-filter-region" id="inv-filter-region">
    <div class="chips" role="group" aria-label="Quick filters">
      <button class="chip" data-qclear type="button">All</button>
      <button class="chip" data-bodygroup="truck" type="button">Trucks</button>
      <button class="chip" data-bodygroup="suv" type="button">SUVs</button>
      <button class="chip" data-bodygroup="car" type="button">Cars</button>
      <button class="chip" data-pricecap="15000" type="button">Under $15K</button>
      <button class="chip" data-pricecap="20000" type="button">Under $20K</button>
      <button class="chip" data-pricecap="30000" type="button">Under $30K</button>
      <button class="chip" data-superduty type="button">Super Duty</button>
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
      <select id="f-maxmiles" aria-label="Maximum mileage">
        <option value="">Any mileage</option>
        <option value="25000">Under 25,000 miles</option>
        <option value="50000">Under 50,000 miles</option>
        <option value="75000">Under 75,000 miles</option>
        <option value="100000">Under 100,000 miles</option>
      </select>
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
  </div>

  <div class="count-line">Loading inventory...</div>
  <div class="inv-updated" id="inv-updated"></div>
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
  const f = inv.filters;
  const on = (sel, ev, fn) => { const el = document.querySelector(sel); if (el) el.addEventListener(ev, fn); };
  // Quick pills: independent groups, toggles within a group (see
  // the quick-pill note above applyFilters). Each writes its own
  // filter field; syncFilterUI derives the lit pills from state.
  document.querySelectorAll('[data-bodygroup]').forEach(c => c.addEventListener('click', () => {
    f.bodyGroup = f.bodyGroup === c.dataset.bodygroup ? '' : c.dataset.bodygroup;
    syncFilterUI();
    applyFilters();
  }));
  document.querySelectorAll('[data-pricecap]').forEach(c => c.addEventListener('click', () => {
    f.maxPrice = String(f.maxPrice) === c.dataset.pricecap ? '' : c.dataset.pricecap;
    syncFilterUI();
    applyFilters();
  }));
  on('[data-superduty]', 'click', () => { f.superDuty = !f.superDuty; syncFilterUI(); applyFilters(); });
  on('[data-qclear]', 'click', () => { f.bodyGroup = ''; f.maxPrice = ''; f.superDuty = false; syncFilterUI(); applyFilters(); });
  on('#f-make', 'change', e => { f.make = e.target.value; populateModelOptions(); syncFilterUI(); applyFilters(); });
  on('#f-model', 'change', e => { f.model = e.target.value; applyFilters(); });
  on('#f-minyear', 'change', e => { f.minYear = e.target.value; applyFilters(); });
  on('#f-maxyear', 'change', e => { f.maxYear = e.target.value; applyFilters(); });
  on('#f-store', 'change', e => { f.store = e.target.value; applyFilters(); });
  on('#f-minprice', 'input', e => { f.minPrice = e.target.value; applyFilters(); });
  on('#f-maxprice', 'input', e => { f.maxPrice = e.target.value; syncFilterUI(); applyFilters(); });
  on('#f-maxmiles', 'change', e => { f.maxMiles = e.target.value; applyFilters(); });
  on('#f-sort', 'change', e => { f.sort = e.target.value; applyFilters(); });
  on('#f-bodyfacet', 'change', e => { f.bodyFacet = e.target.value; syncFilterUI(); applyFilters(); });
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
  // Mobile filter collapse: the toggle only renders at <=700px
  // (CSS); it opens/closes the whole filter region. Desktop ignores
  // the class — the region is always visible there.
  on('#filters-toggle', 'click', () => {
    const region = document.querySelector('#inv-filter-region');
    const btn = document.querySelector('#filters-toggle');
    if (!region || !btn) return;
    const open = region.classList.toggle('open');
    btn.setAttribute('aria-expanded', String(open));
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

/* Similar vehicles (re-ranked 2026-12-24, round-2 audit find:
   make/model-only scoring with a price-DESC tiebreak recommended
   an $87,034 Lightning as "similar" to a $6,844 Freestyle). Rank
   by (1) price proximity — closest absolute difference first,
   unpriced last; (2) same body class; (3) same model, then same
   make; (4) same effective condition. Candidates stay inside the
   subject's bucket, as before. Mirrors similarVehicles() in
   site/scripts/gen-vehicle-pages.mjs — keep in sync. */
/* Similar-vehicle scoring, second pass (2026-12-25): one score —
   price difference stays primary, a different body class adds a
   flat $2,000 penalty, and mileage difference adds $0.03 per mile.
   Family and condition remain as tiebreakers. Mirrors
   similarVehicles() in scripts/gen-vehicle-pages.mjs — keep in
   sync. */
const SIMILAR_BODY_PENALTY = 2000;
const SIMILAR_MILE_PENALTY = 0.03;
function similarVehicles(v) {
  const bucket = bucketOf(v);
  const vp = effPrice(v);
  const vBody = bodyStyle(v);
  const vMake = (v.make || '').toLowerCase();
  const vModel = (v.model || '').toLowerCase();
  const vCond = (v.condition || '').toLowerCase();
  const vMiles = v.mileage == null ? null : Number(v.mileage);
  const rankKey = x => {
    const p = effPrice(x);
    let score;
    if (vp == null) score = p == null ? 1 : 0;
    else if (p == null) score = 1e12;
    else {
      score = Math.abs(p - vp);
      if (bodyStyle(x) !== vBody) score += SIMILAR_BODY_PENALTY;
      const xm = x.mileage == null ? null : Number(x.mileage);
      if (vMiles != null && xm != null && Number.isFinite(xm)) {
        score += Math.abs(xm - vMiles) * SIMILAR_MILE_PENALTY;
      }
    }
    const famRank = (vModel && (x.model || '').toLowerCase() === vModel) ? 0
      : (vMake && (x.make || '').toLowerCase() === vMake) ? 1 : 2;
    const condRank = (x.condition || '').toLowerCase() === vCond ? 0 : 1;
    return [score, famRank, condRank];
  };
  return inv.vehicles
    .filter(x => x !== v && bucketOf(x) === bucket)
    .sort((a, b) => {
      const ka = rankKey(a);
      const kb = rankKey(b);
      for (let i = 0; i < ka.length; i++) {
        if (ka[i] !== kb[i]) return ka[i] - kb[i];
      }
      return 0;
    })
    .slice(0, 4);
}

/* Honest-label test (2026-12-25, outside audit round 4): the
   section is only called "Similar vehicles" when at least one of
   the recommendations is a genuine comparable — same body class,
   price within ±40% of the subject, and mileage within 75,000
   miles of the subject. When the ranking could only find
   price-neighbours (a $6,844 Freestyle next to a 236k-mile
   Charger), the honest title is "Other vehicles in your price
   range". Missing price, mileage, or body data can never prove a
   comparable, so it fails the test. Mirrors similarHeading() in
   scripts/gen-vehicle-pages.mjs — keep in sync. */
function similarHeading(v, list) {
  const vp = effPrice(v);
  const vBody = bodyStyle(v);
  const vMiles = v.mileage == null ? null : Number(v.mileage);
  const genuine = list.some(x => {
    if (vBody == null || bodyStyle(x) !== vBody) return false;
    const p = effPrice(x);
    if (vp == null || p == null) return false;
    if (Math.abs(p - vp) > 0.4 * vp) return false;
    const xm = x.mileage == null ? null : Number(x.mileage);
    if (vMiles == null || xm == null || !Number.isFinite(xm)) return false;
    return Math.abs(xm - vMiles) <= 75000;
  });
  return genuine ? 'Similar vehicles' : 'Other vehicles in your price range';
}

function findVehicle(key) {
  const k = (key || '').trim().toLowerCase();
  if (!k) return null;
  return inv.vehicles.find(x => (x.stock_number || '').toLowerCase() === k)
    || inv.vehicles.find(x => (x.vin || '').toLowerCase() === k)
    || null;
}

/* ------------------------------------- vehicle-view parity blocks
   (Wave 2, 2026-12-25: the SPA vehicle view gains the three blocks
   the static vehicle pages already had — payment estimator, virtual
   walkaround, sticky mobile action bar — plus the out-the-door
   text capture both surfaces share. Markup, math and copy mirror
   renderVehiclePage() in scripts/gen-vehicle-pages.mjs; the static
   pages run theirs as inline scripts, the SPA wires the same logic
   from paintVehiclePage because innerHTML scripts never execute.) */

/* Payment estimator credit tiers: average auto-loan APRs by credit
   range from Experian's State of the Automotive Finance Market,
   Q3 2025 (VantageScore bands) — national AVERAGES, never an offer
   and never a dealer-supplied rate. Mirrors ESTIMATOR_TIERS in the
   generator — keep in sync. */
const ESTIMATOR_TIERS = [
  { id: 'excellent', label: 'Excellent', range: '781–850', newApr: 4.88, usedApr: 7.43 },
  { id: 'good', label: 'Good', range: '661–780', newApr: 6.51, usedApr: 9.65 },
  { id: 'average', label: 'Average', range: '601–660', newApr: 9.77, usedApr: 14.11 },
  { id: 'fair', label: 'Fair', range: '501–600', newApr: 13.34, usedApr: 19.00 },
  { id: 'building', label: 'Building credit', range: '300–500', newApr: 15.85, usedApr: 21.60 }
];
const ESTIMATOR_SOURCE = 'Experian, State of the Automotive Finance Market, Q3 2025';
const TEXT_ME_NUMBER_URL = 'https://nwa-inventory-importer.jeremyphillips31.workers.dev/text-me-the-number';

function estimatorHTML(v, price, title, stockTag) {
  const isUsed = bucketOf(v) === 'used';
  const options = ESTIMATOR_TIERS.map(t => {
    const apr = isUsed ? t.usedApr : t.newApr;
    return `<option value="${t.id}" data-apr="${apr}"${t.id === 'average' ? ' selected' : ''}>${t.label} (${t.range})</option>`;
  }).join('');
  const def = ESTIMATOR_TIERS.find(t => t.id === 'average');
  const defApr = isUsed ? def.usedApr : def.newApr;
  const realBody = encodeURIComponent(`Hi Jeremy, I ran the payment estimator on the ${title} (${stockTag}) — can you give me the real number on it?`);
  return `
    <section class="estimator" id="estimator">
      <h2>Estimate your payment</h2>
      <p class="est-intro">Run your own numbers on this vehicle. Everything you type stays on this page — nothing is sent or saved anywhere.</p>
      <div class="est-grid">
        <label class="est-field">Vehicle price
          <input id="d-est-price" type="number" inputmode="decimal" min="0" step="any" value="${price != null ? price : ''}" placeholder="Enter price" />
        </label>
        <label class="est-field">Cash down
          <input id="d-est-down" type="number" inputmode="decimal" min="0" step="any" value="0" />
        </label>
        <label class="est-field">Trade-in value
          <input id="d-est-trade" type="number" inputmode="decimal" min="0" step="any" value="0" />
        </label>
        <label class="est-field">Payoff on your trade (what you still owe)
          <input id="d-est-payoff" type="number" inputmode="decimal" min="0" step="any" value="0" />
        </label>
        <label class="est-field">Your credit range
          <select id="d-est-tier">${options}</select>
        </label>
        <div class="est-field est-ratebox">Average rate for this range
          <div class="est-rate"><b id="d-est-rate-val">${defApr.toFixed(2)}%</b> APR</div>
        </div>
        <label class="est-field">Your own rate (if your bank or credit union pre-approved you)
          <input id="d-est-apr" type="number" inputmode="decimal" min="0" max="30" step="0.01" placeholder="APR % — overrides the range" />
        </label>
        <label class="est-field">Loan term
          <select id="d-est-term">
            <option value="36">36 months</option>
            <option value="48">48 months</option>
            <option value="60" selected>60 months</option>
            <option value="72">72 months</option>
            <option value="84">84 months</option>
          </select>
        </label>
      </div>
      <div class="est-out">
        <div class="est-out-label">Estimated payment</div>
        <div class="est-amount" id="d-est-amount">$&mdash;</div>
        <div class="est-financed" id="d-est-financed"></div>
        <div class="est-totals" id="d-est-totals"></div>
      </div>
      <p class="est-disclaimer">This is an estimate built from the numbers you put in — not a quote and not an offer. Your real payment depends on credit approval, taxes and fees, and what your trade is actually worth. I don't mark up interest rates, and I'll give you the real number in writing before you ever come in.</p>
      <a class="btn-amber" href="${smsHref}?body=${realBody}">Text Jeremy for the real number</a>
      <p class="est-source">Rates are national averages by credit range for ${isUsed ? 'used' : 'new'}-car loans — ${ESTIMATOR_SOURCE}. Averages are not an offer of credit; your actual rate comes from the lender.</p>
    </section>`;
}

function captureHTML() {
  return `
    <section class="otd">
      <h2>Want the out-the-door number in writing?</h2>
      <form class="otd-form" id="d-otd-form" novalidate>
        <label class="otd-label">Your mobile number
          <input class="otd-phone" id="d-otd-phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(479) 555-0123" required />
        </label>
        <button class="btn-amber" type="submit">Text it to me</button>
      </form>
      <p class="otd-disclosure">I'll text you the number for this vehicle myself. No lists, no robocalls — a text from me.</p>
      <p class="otd-msg" id="d-otd-msg" role="status"></p>
    </section>`;
}

const WA_MIN_PHOTOS = 6;
function walkaroundHTML(photos, title) {
  if (photos.length < WA_MIN_PHOTOS) return '';
  return `
    <section class="walkaround" id="walkaround">
      <h2>Virtual Walkaround</h2>
      <p class="wa-intro">Take the tour — every photo of this vehicle, in the order the gallery runs. Press play and let it walk you around, or tap the photo: right side for the next one, left side to go back.</p>
      <div class="wa-stage" id="d-wa-stage" tabindex="0" role="button" aria-label="Virtual walkaround viewer. Activate the Next and Back buttons, tap the photo, or use the arrow keys to move through the photos.">
        <img id="d-wa-img" src="${esc(photos[0])}" alt="${esc(title)} — walkaround photo 1 of ${photos.length}" />
        <div class="wa-caption" id="d-wa-caption"></div>
        <div class="wa-progress"><span id="d-wa-bar"></span></div>
      </div>
      <div class="wa-controls">
        <button type="button" class="btn-ghost" id="d-wa-prev">&larr; Back</button>
        <button type="button" class="btn-amber" id="d-wa-play">Play</button>
        <button type="button" class="btn-ghost" id="d-wa-next">Next &rarr;</button>
      </div>
    </section>`;
}

/* Wiring for the three blocks above — the SPA counterpart of the
   static pages' inline scripts, behavior-identical. */
function wireVehicleExtras(v, photos, title) {
  /* Estimator */
  const priceEl = document.querySelector('#d-est-price');
  if (priceEl) {
    const downEl = document.querySelector('#d-est-down');
    const tradeEl = document.querySelector('#d-est-trade');
    const payoffEl = document.querySelector('#d-est-payoff');
    const tierEl = document.querySelector('#d-est-tier');
    const termEl = document.querySelector('#d-est-term');
    const aprEl = document.querySelector('#d-est-apr');
    const rateVal = document.querySelector('#d-est-rate-val');
    const amtEl = document.querySelector('#d-est-amount');
    const finEl = document.querySelector('#d-est-financed');
    const totEl = document.querySelector('#d-est-totals');
    const num = el => { const n = parseFloat(el.value); return (isFinite(n) && n > 0) ? n : 0; };
    const fmt = n => '$' + Math.round(n).toLocaleString('en-US');
    const calc = () => {
      const opt = tierEl.options[tierEl.selectedIndex];
      const customApr = parseFloat(aprEl.value);
      const hasCustom = isFinite(customApr) && customApr >= 0 && aprEl.value.trim() !== '';
      const apr = hasCustom ? customApr : (parseFloat(opt.getAttribute('data-apr')) || 0);
      rateVal.textContent = apr.toFixed(2) + '%';
      const price = num(priceEl);
      const financed = price - num(downEl) - (num(tradeEl) - num(payoffEl));
      const n = parseInt(termEl.value, 10) || 60;
      if (price <= 0) {
        amtEl.textContent = '$—';
        finEl.textContent = 'Enter the vehicle price to estimate a payment.';
        totEl.textContent = '';
        return;
      }
      if (financed <= 0) {
        amtEl.textContent = '$0';
        finEl.textContent = 'On the numbers you entered, your cash down and trade cover the price — nothing left to finance.';
        totEl.textContent = '';
        return;
      }
      const r = apr / 100 / 12;
      const m = r > 0 ? financed * r / (1 - Math.pow(1 + r, -n)) : financed / n;
      const total = m * n;
      const interest = Math.max(0, total - financed);
      amtEl.textContent = fmt(m) + '/mo';
      finEl.textContent = 'Estimated amount financed: ' + fmt(financed) + ' over ' + n + ' months at ' + apr.toFixed(2) + '% APR' + (hasCustom ? ' (the rate you entered).' : ' (the average for this credit range).');
      totEl.textContent = 'Total interest ' + fmt(interest) + ' — total repaid ' + fmt(total) + ' over the ' + n + '-month term.';
    };
    [priceEl, downEl, tradeEl, payoffEl, tierEl, termEl, aprEl].forEach(el => {
      el.addEventListener('input', calc);
      el.addEventListener('change', calc);
    });
    calc();
  }

  /* Out-the-door capture */
  const form = document.querySelector('#d-otd-form');
  if (form) {
    const input = document.querySelector('#d-otd-phone');
    const msg = document.querySelector('#d-otd-msg');
    form.addEventListener('submit', e => {
      e.preventDefault();
      let digits = (input.value || '').replace(/\D/g, '');
      if (digits.length === 11 && digits.charAt(0) === '1') digits = digits.slice(1);
      if (digits.length !== 10) { msg.textContent = "That number doesn't look complete — check it and try again."; return; }
      const btn = form.querySelector('button');
      btn.disabled = true;
      msg.textContent = 'Sending...';
      fetch(TEXT_ME_NUMBER_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: digits, stock_or_key: v.stock_number || (v.vin ? String(v.vin).slice(-8) : ''), page: location.href })
      }).then(r => r.json().catch(() => ({})).then(j => ({ ok: r.ok, j })))
        .then(res => {
          if (res.ok && res.j && res.j.ok) {
            form.style.display = 'none';
            msg.textContent = "Got it — I'll text you the number myself. — Jeremy";
          } else {
            btn.disabled = false;
            msg.textContent = (res.j && res.j.error) ? res.j.error : `Something went wrong — text me at ${PHONE} and I will send it myself.`;
          }
        })
        .catch(() => {
          btn.disabled = false;
          msg.textContent = `Something went wrong — text me at ${PHONE} and I will send it myself.`;
        });
    });
  }

  /* Virtual walkaround */
  const stage = document.querySelector('#d-wa-stage');
  if (stage) {
    const LABELS = photos.map((_, i) => i === 0 ? 'Front 3/4 view' : i === 1 ? 'Exterior view' : '');
    const img = document.querySelector('#d-wa-img');
    const cap = document.querySelector('#d-wa-caption');
    const bar = document.querySelector('#d-wa-bar');
    const playBtn = document.querySelector('#d-wa-play');
    let idx = 0, timer = null, started = false;
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const caption = i => {
      const base = 'Photo ' + (i + 1) + ' of ' + photos.length;
      return LABELS[i] ? LABELS[i] + ' · ' + base : base;
    };
    const show = (i, animate) => {
      idx = (i + photos.length) % photos.length;
      img.style.opacity = '0';
      setTimeout(() => {
        img.src = photos[idx];
        img.alt = `${title} — walkaround photo ` + (idx + 1) + ' of ' + photos.length;
        img.classList.remove('wa-kb-a', 'wa-kb-b');
        if (animate && !reduceMotion) {
          void img.offsetWidth;
          img.classList.add(idx % 2 ? 'wa-kb-b' : 'wa-kb-a');
        }
        img.style.opacity = '1';
      }, animate ? 160 : 0);
      cap.textContent = caption(idx);
      bar.style.width = ((idx + 1) / photos.length * 100) + '%';
      const next = new Image();
      next.src = photos[(idx + 1) % photos.length];
    };
    const start = () => {
      if (timer) return;
      timer = setInterval(() => { show(idx + 1, true); }, 3500);
      playBtn.textContent = 'Pause';
      if (!started) {
        started = true;
        trackEvent('tour_start', v);
      }
    };
    const stop = () => {
      if (timer) { clearInterval(timer); timer = null; }
      playBtn.textContent = 'Play';
    };
    playBtn.addEventListener('click', () => { timer ? stop() : start(); });
    document.querySelector('#d-wa-next').addEventListener('click', () => { stop(); show(idx + 1, true); });
    document.querySelector('#d-wa-prev').addEventListener('click', () => { stop(); show(idx - 1, true); });
    stage.addEventListener('click', event => {
      const rect = stage.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width;
      stop();
      show(idx + (x < 0.5 ? -1 : 1), true);
    });
    stage.addEventListener('keydown', event => {
      if (event.key === 'ArrowRight') { stop(); show(idx + 1, true); }
      if (event.key === 'ArrowLeft') { stop(); show(idx - 1, true); }
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
    show(0, false);
    if (!reduceMotion && 'IntersectionObserver' in window) {
      let seen = false;
      const io = new IntersectionObserver(entries => {
        if (!seen && entries[0].isIntersecting) { seen = true; start(); io.disconnect(); }
      }, { threshold: 0.35 });
      io.observe(stage);
    }
  }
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
        <a class="btn-dark" href="#/inventory">Browse Vehicles</a>
      </div>
    </div>`;
    return;
  }
  const title = dedupeTitle(decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}`.trim()));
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
  const stockTag = `stock ${v.stock_number || (v.vin ? String(v.vin).slice(-8) : '')}`;
  const smsBody = encodeURIComponent(`Hi Jeremy, I'm looking at the ${title} (${stockTag}) on nwacarguy.com`);
  const availBody = encodeURIComponent(`Hi Jeremy, is the ${title} (${stockTag}) still available?`);
  const walkBody = encodeURIComponent(`Hi Jeremy, could you shoot a quick walkaround video of the ${title} (${stockTag}) and text it to me?`);
  const sticker = stickerUrl(v);
  const rows = specRows(v);
  const feats = featureList(v);
  const similar = similarVehicles(v);
  const bucket = bucketOf(v);
  const price = effPrice(v);
  wrap.innerHTML = `
  <div class="veh-wrap">
    <a class="back-link" href="#/inventory">&larr; Back to ${esc(bucketLabel(bucket))}</a>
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
        <div class="detail-ctas intent-row">
          <a class="btn-amber" href="${smsHref}?body=${availBody}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Check Availability</a>
          <a class="btn-dark" href="${smsHref}?body=${walkBody}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Request a Walkaround Video</a>
          <a class="btn-dark" href="#/trade">Value My Trade</a>
          ${sticker ? `<a class="btn-dark" href="${sticker}" target="_blank" rel="noopener" data-track-event="sticker_view" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">View window sticker</a>` : ''}
          <a class="btn-dark" href="https://m.me/jeremy.phillips.750" target="_blank" rel="noopener" data-track-event="messenger_click" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Message me on Facebook</a>
          <a class="btn-dark" href="${smsHref}?body=${smsBody}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Text Jeremy about this vehicle</a>
          <a class="btn-ghost" href="${telHref}" data-stock="${esc(v.stock_number || '')}" data-vin="${esc(v.vin || '')}" data-title="${esc(title)}">Call ${PHONE}</a>
        </div>
        ${rows.length ? `<div class="spec-grid">${rows.map(([label, val]) => `<div class="spec"><b>${esc(label)}</b><span>${esc(val)}</span></div>`).join('')}</div>` : ''}
      </div>
    </section>
    ${captureHTML()}
    ${walkaroundHTML(photos, title)}
    ${estimatorHTML(v, price, title, stockTag)}
    ${feats.length ? `
    <section class="features-block">
      <h2>Features &amp; equipment</h2>
      <ul class="features-list${feats.length > 24 ? ' collapsed' : ''}">
        ${feats.map((ft, i) => `<li${i >= 24 ? ' class="extra"' : ''}>${esc(decodeEntities(ft))}</li>`).join('')}
      </ul>
      ${feats.length > 24 ? '<button class="link-btn" id="feat-toggle" type="button">Show all features</button>' : ''}
    </section>` : ''}
    ${similar.length ? `
    <h2 class="section">${similarHeading(v, similar)}</h2>
    <section class="grid">${similar.map(vehicleCardHTML).join('')}</section>` : ''}
  </div>
  <div class="sticky-cta">
    <a class="sticky-btn sticky-text" href="${smsHref}?body=${smsBody}">Text Jeremy</a>
    <a class="sticky-btn sticky-avail" href="${smsHref}?body=${availBody}">Check Availability</a>
  </div>`;

  wireVehicleExtras(v, photos, title);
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
// Dealership holidays count as non-working days for the appraisal
// promise, same as Sundays: New Year's Day (Jan 1), Independence
// Day (Jul 4), Thanksgiving (4th Thursday of November), Christmas
// Day (Dec 25). Dates are America/Chicago calendar dates. Saturdays
// stay working days. Mirrors isCtHoliday() in the Worker.
function isCtHoliday(year, month, day, weekday) {
  if (month === 1 && day === 1) return true;   // New Year's Day
  if (month === 7 && day === 4) return true;   // Independence Day
  if (month === 12 && day === 25) return true; // Christmas Day
  if (month === 11 && weekday === 'Thu' && day >= 22 && day <= 28) return true; // Thanksgiving
  return false;
}

// Timing promise, from the copy pack: a real manager appraises every
// trade — no appraisals on Sundays, dealership holidays, or after
// 6 PM (America/Chicago). Mirrors tradeTimingPromise() in the
// Worker — same rules, same wording.
function timingPromise(now = new Date()) {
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

// Fire-and-forget: ask the Worker to text JEREMY that a trade-photo
// submission just landed (the customer ack above never told him a
// lead existed — he only found them by opening the Trade Inbox).
// The Worker re-checks the lead by id against Supabase before
// sending, and any failure here is silent like notifyLeadText.
const LEAD_ALERT_URL = 'https://nwa-inventory-importer.jeremyphillips31.workers.dev/lead-alert';
function notifyLeadAlert(payload) {
  try {
    fetch(LEAD_ALERT_URL, {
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
    ${DEMO_OK ? `<p class="demo-entry full"><a href="?demo=1#/trade/photos">Demo — no camera:</a> walk the photo flow with sample photos and judge the outlines. Preview only — nothing is sent.</p>` : ''}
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
  { key: 'vin', label: 'VIN barcode', required: true, outline: 'vin', instruction: "Open the driver door and find the sticker on the door frame. Step in close and fill the frame with the sticker — the barcode goes inside the amber box." },
  { key: 'odometer', label: 'Odometer', required: true, outline: 'dash', instruction: 'Sit in the driver seat and start the vehicle so the dash lights up. Hold the phone steady in front of the cluster — the mileage reading goes inside the amber box.' },
  { key: 'front', label: 'Front', required: true, outline: 'front', instruction: 'Stand square in front of the vehicle, about six steps back, and fit the whole front inside the outline.' },
  { key: 'front34-driver', label: 'Front 3/4 — driver side', required: true, outline: 'front34', instruction: 'Stand at the front driver-side corner, two steps back, so the front and the driver side both show. Fit the whole vehicle inside the outline.' },
  { key: 'driver-profile', label: 'Driver side profile', required: true, outline: 'side', instruction: 'Stand square to the driver side and step back until the whole side fits inside the outline — nose to tail.' },
  { key: 'rear34-driver', label: 'Rear 3/4 — driver side', required: true, outline: 'rear34', instruction: 'Stand at the rear driver-side corner, two steps back, so the back and the driver side both show. Fit the whole vehicle inside the outline.' },
  { key: 'rear', label: 'Rear', required: true, outline: 'rear', instruction: 'Stand square behind the vehicle, about six steps back, and fit the whole rear inside the outline.' },
  { key: 'front-seats', label: 'Front seats', required: true, outline: 'seats', instruction: 'Stand at the open driver door and take a picture of the front seats. Fit both front seats inside the frame.' },
  { key: 'back-seat', label: 'Back seat', required: true, outline: 'seats', instruction: 'Stand at the open left rear door and take a picture of the back seat. Fit the whole back seat inside the frame.' },
  { key: 'rear34-passenger', label: 'Rear 3/4 — passenger side', required: false, outline: 'rear34', flip: true, instruction: 'Stand at the rear passenger-side corner, two steps back, so the back and the passenger side both show. Fit the whole vehicle inside the outline.' },
  { key: 'passenger-profile', label: 'Passenger side profile', required: false, outline: 'side', flip: true, instruction: 'Stand square to the passenger side and step back until the whole side fits inside the outline — nose to tail.' },
  { key: 'front34-passenger', label: 'Front 3/4 — passenger side', required: false, outline: 'front34', flip: true, instruction: 'Stand at the front passenger-side corner, two steps back, so the front and the passenger side both show. Fit the whole vehicle inside the outline.' },
  { key: 'wheel', label: 'Tire tread — worst tire', required: false, outline: 'tread', instruction: 'Find the tire that is in the worst shape and get in close on its tread. Fill the band with the tread where it meets the ground, so the wear shows.' }
];
const TOTAL_SHOTS = SHOTS.length;

/* ==== TRADE OUTLINES (new set) ====
   Drawn natively on a 480x360 (4:3) canvas — the exact shape of the
   camera stage — so the overlay is never stretched. Three body styles
   (truck / suv / car) chosen automatically from the vehicle the
   customer typed; passenger-side shots are the driver-side drawings
   mirrored. White stroke over the live camera, amber dashed frame,
   amber highlight on the one zone each shot is about. The 3/4 views
   are built on one vanishing point (~y=150, off-frame right) so the
   front/rear face turns away and the side genuinely recedes. */

/* Overlay art: Jeremy's own master set (2026-12-21) — 48 white-line
   PNGs in site/public/outlines/{truck,suv,sedan}/, one per shot per
   body style, passenger sides drawn separately (no mirroring). The
   amber dashed frame stays as the stage border. OUTLINE_ART below is
   the retired hand-drawn set, kept only for reference. */
const OUTLINE_FILES = {
  'front34|false': b => `01_${b}_front_three_quarter_driver.png`,
  'front|false': b => `02_${b}_front_straight.png`,
  'front34|true': b => `03_${b}_front_three_quarter_passenger.png`,
  'side|false': b => `04_${b}_driver_side_profile.png`,
  'side|true': b => `05_${b}_passenger_side_profile.png`,
  'rear34|false': b => `06_${b}_rear_three_quarter_driver.png`,
  'rear|false': b => `07_${b}_rear_straight.png`,
  'rear34|true': b => `08_${b}_rear_three_quarter_passenger.png`,
  'dash|false': b => `11_${b}_odometer_mileage.png`,
  'vin|false': b => `12_${b}_vin_label.png`,
  'damage|false': b => `16_${b}_damage_closeup.png`
};

/* Inline guides (no PNG master): the seat steps use a plain rectangle
   that matches the camera frame itself, and the tread step uses a
   horizontal band for a tread close-up. Same treatment as the drawn
   set — bold white single outline inside the amber dashed frame. */
function inlineGuideSVG(type, F) {
  const W = 'stroke="#ffffff" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0.95"';
  const shape = type === 'seats'
    ? `<rect x="42" y="36" width="396" height="288" rx="10" ${W}/>`
    : `<rect x="30" y="128" width="420" height="104" rx="14" ${W}/>`;
  return `<svg viewBox="0 0 480 360" preserveAspectRatio="none" aria-hidden="true">${shape}</svg>`;
}

function outlineSVG(type, body, flip) {
  const F = 'stroke="#f5a300" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0.95"';
  const frame = `<svg viewBox="0 0 480 360" preserveAspectRatio="none" aria-hidden="true"><rect x="14" y="14" width="452" height="332" rx="12" ${F} stroke-dasharray="11 9"/></svg>`;
  if (type === 'seats' || type === 'tread') return `${frame}${inlineGuideSVG(type, F)}`;
  const folder = body === 'suv' ? 'suv' : body === 'car' ? 'sedan' : 'truck';
  const pick = OUTLINE_FILES[`${type}|${!!flip}`] || OUTLINE_FILES[`${type}|false`] || OUTLINE_FILES['side|false'];
  const src = `/outlines/${folder}/${pick(folder)}`;
  return `${frame}<img class="cam-overlay-img" src="${src}" alt="" draggable="false">`;
}

function overlaySVG(type, body, flip) {
  return outlineSVG(type, body, flip);
}

function _wheel(cx, cy, r, S, T) {
  return `<circle cx="${cx}" cy="${cy}" r="${r}" ${S}/><circle cx="${cx}" cy="${cy}" r="${Math.round(r * 0.48)}" ${T}/>`;
}
function _arch(cx, baseY, rx, ry, S) {
  return `<path d="M${cx - rx} ${baseY} A${rx} ${ry} 0 0 1 ${cx + rx} ${baseY}" ${S}/>`;
}
function _ground(x1, y1, x2, y2, T) {
  return `<path d="M${x1} ${y1} L${x2} ${y2}" ${T}/>`;
}

/* ---------------------------------------------------------- side profiles */
function _sideTruck(S, T, F) {
  return `
  <path d="M46 284 L42 240 Q42 216 56 207 L64 194 L174 184 L216 118 Q219 109 230 109 L310 109 Q321 109 323 119 L327 176 L446 176 Q458 176 458 190 L458 268 Q458 288 438 288 L409 288 A37 40 0 0 0 335 288 L153 288 A37 40 0 0 0 79 288 L58 288 Q46 288 46 284 Z" ${S}/>
  ${_wheel(116, 279, 27, S, T)}${_wheel(372, 279, 27, S, T)}
  <path d="M224 121 L304 121 L308 172 L208 172 Q204 145 224 121 Z" ${T}/>
  <path d="M263 121 L265 172" ${T}/>
  <path d="M265 178 L267 282 M316 178 L318 282" ${T}/>
  <path d="M238 190 L256 190 M290 190 L308 190" ${T}/>
  <path d="M202 148 L187 152 L189 167 L204 165 Z" ${T}/>
  <path d="M48 214 L76 208 L78 226 L50 230 Z" ${T}/>
  <path d="M445 188 L456 188 L456 224 L445 224 Z" ${T}/>
  <path d="M330 198 L452 198" ${T}/>
  <rect x="336" y="206" width="17" height="21" rx="3" ${T}/>
  <path d="M168 280 L322 280" ${T}/>
  ${_ground(28, 312, 452, 312, T)}`;
}

function _sideSUV(S, T, F) {
  return `
  <path d="M46 284 L42 238 Q42 218 58 210 L66 196 L158 186 L202 120 Q205 110 216 110 L398 110 Q410 110 414 122 L440 168 Q450 186 450 210 L450 266 Q450 288 430 288 L403 288 A37 40 0 0 0 329 288 L151 288 A37 40 0 0 0 77 288 L58 288 Q46 288 46 284 Z" ${S}/>
  ${_wheel(114, 279, 27, S, T)}${_wheel(366, 279, 27, S, T)}
  <path d="M214 122 L392 122 L416 166 L204 168 Q200 142 214 122 Z" ${T}/>
  <path d="M268 122 L269 168 M322 122 L323 168 M368 122 L372 167" ${T}/>
  <path d="M268 174 L269 282 M322 174 L323 282" ${T}/>
  <path d="M240 188 L258 188 M294 188 L312 188" ${T}/>
  <path d="M198 150 L185 154 L187 168 L202 166 Z" ${T}/>
  <path d="M48 218 L74 212 L76 230 L50 234 Z" ${T}/>
  <path d="M436 190 L448 196 L448 218 L434 214 Z" ${T}/>
  ${_ground(28, 312, 452, 312, T)}`;
}

function _sideCar(S, T, F) {
  return `
  <path d="M44 282 L42 244 Q42 226 58 218 L70 204 L182 190 L240 134 Q246 124 262 123 L322 124 Q336 125 348 138 L398 178 L440 184 Q452 188 452 206 L452 262 Q452 286 432 286 L397 286 A33 34 0 0 0 331 286 L147 286 A33 34 0 0 0 81 286 L52 286 Q44 286 44 282 Z" ${S}/>
  ${_wheel(114, 280, 24, S, T)}${_wheel(364, 280, 24, S, T)}
  <path d="M238 142 L318 141 L344 178 L214 180 Q216 158 238 142 Z" ${T}/>
  <path d="M284 141 L285 179" ${T}/>
  <path d="M284 184 L285 278" ${T}/>
  <path d="M256 196 L272 196" ${T}/>
  <path d="M208 158 L195 162 L197 175 L212 173 Z" ${T}/>
  <path d="M48 224 L72 219 L74 233 L50 236 Z" ${T}/>
  <path d="M432 196 L450 200 L450 216 L430 212 Z" ${T}/>
  ${_ground(28, 310, 452, 310, T)}`;
}

/* ---------------------------------------------------------- front 3/4 */
function _front34Truck(S, T, F) {
  return `
  <path d="M78 272 L78 128 L185 116 L262 94 L276 48 L368 58 L370 118 L458 128 L452 272 L434 273 A30 28 0 0 0 376 276 L254 284 A38 36 0 0 0 178 286 L185 288 Z" ${S}/>
  <path d="M158 100 L180 54 L276 48" ${T}/>
  <path d="M262 94 L276 48 L360 60 L366 112 Z" ${T}/>
  <path d="M314 55 L315 106" ${T}/>
  ${_wheel(214, 270, 30, S, T)}${_wheel(404, 266, 24, S, T)}
  <path d="M98 164 L166 157 L166 208 L98 214 Z" ${T}/>
  <path d="M100 186 L165 180" ${T}/>
  <path d="M140 140 L178 136 L178 156 L142 158 Z" ${T}/>
  <path d="M82 138 L95 139 L95 153 L82 152 Z" ${T}/>
  <path d="M80 246 L183 258 M80 264 L183 276" ${T}/>
  <path d="M302 108 L304 258 M364 114 L366 238" ${T}/>
  <path d="M278 120 L294 121 M332 122 L348 123" ${T}/>
  <path d="M372 140 L452 148" ${T}/>
  ${_ground(36, 309, 466, 285, T)}`;
}

function _front34SUV(S, T, F) {
  return `
  <path d="M80 274 L80 132 L184 120 L258 98 L272 52 L366 62 L452 150 L448 270 L428 271 A28 27 0 0 0 374 274 L248 284 A37 35 0 0 0 176 286 L184 288 Z" ${S}/>
  <path d="M80 132 L156 108 L258 98" ${T}/>
  <path d="M156 108 L178 56 L272 52" ${T}/>
  <path d="M258 98 L272 52 L358 64 L362 114 Z" ${T}/>
  <path d="M312 59 L313 110" ${T}/>
  ${_wheel(210, 272, 29, S, T)}${_wheel(400, 268, 24, S, T)}
  <path d="M96 170 L168 163 L168 210 L96 216 Z" ${T}/>
  <path d="M98 192 L167 186" ${T}/>
  <path d="M140 146 L178 142 L178 160 L142 162 Z" ${T}/>
  <path d="M84 152 L96 153 L96 166 L84 165 Z" ${T}/>
  <path d="M82 242 L182 252" ${T}/>
  <path d="M314 112 L316 254" ${T}/>
  <path d="M286 122 L302 123 M332 124 L348 125" ${T}/>
  ${_ground(36, 309, 466, 289, T)}`;
}

function _front34Car(S, T, F) {
  return `
  <path d="M82 262 L82 168 L182 158 L256 128 L276 84 L352 88 L450 168 L446 262 L424 262 A26 25 0 0 0 374 264 L240 272 A33 32 0 0 0 176 274 L182 276 Z" ${S}/>
  <path d="M82 168 L160 140 L256 128" ${T}/>
  <path d="M160 140 L196 90 L276 84" ${T}/>
  <path d="M256 128 L276 84 L344 92 L356 138 Z" ${T}/>
  <path d="M314 90 L318 136" ${T}/>
  ${_wheel(206, 262, 27, S, T)}${_wheel(398, 256, 22, S, T)}
  <path d="M98 198 L166 192 L166 214 L98 218 Z" ${T}/>
  <path d="M122 180 L176 174 L178 188 L126 194 Z" ${T}/>
  <path d="M86 186 L98 187 L98 198 L86 197 Z" ${T}/>
  <path d="M84 238 L180 246" ${T}/>
  <path d="M320 140 L322 244" ${T}/>
  <path d="M292 150 L308 150" ${T}/>
  <path d="M186 254 L360 247" ${T}/>
  ${_ground(36, 299, 466, 274, T)}`;
}

/* ---------------------------------------------------------- rear 3/4 */
function _rear34Truck(S, T, F) {
  return `
  <path d="M76 270 L76 126 L182 114 L338 116 L342 56 L434 60 L452 112 L450 262 L437 264 A27 26 0 0 0 383 266 L252 280 A36 35 0 0 0 180 282 L182 286 Z" ${S}/>
  <path d="M434 60 L344 54" ${T}/>
  <path d="M348 60 L428 64 L446 108 L350 110 Z" ${T}/>
  <path d="M388 62 L390 109" ${T}/>
  ${_wheel(216, 268, 30, S, T)}${_wheel(410, 264, 23, S, T)}
  <path d="M158 134 L178 132 L178 192 L158 194 Z" ${T}/>
  <path d="M80 140 L92 141 L92 190 L80 189 Z" ${T}/>
  <path d="M104 146 L148 142 L149 152 L105 156 Z" ${T}/>
  <path d="M78 210 L180 202 M78 240 L180 250" ${T}/>
  <path d="M190 146 L334 140 M190 190 L334 184" ${T}/>
  <circle cx="322" cy="152" r="7" ${T}/>
  <path d="M392 110 L394 248" ${T}/>
  <path d="M360 124 L376 125 M406 126 L422 127" ${T}/>
  <path d="M448 102 L461 106 L459 118 L448 116 Z" ${T}/>
  ${_ground(36, 308, 466, 284, T)}`;
}

function _rear34SUV(S, T, F) {
  return `
  <path d="M76 272 L76 128 L180 116 L204 60 L428 70 L448 118 L446 264 L435 265 A27 26 0 0 0 381 267 L250 280 A36 35 0 0 0 178 282 L180 286 Z" ${S}/>
  <path d="M428 70 L212 58" ${T}/>
  <path d="M210 72 L420 80 L440 114 L214 116 Z" ${T}/>
  <path d="M300 76 L302 114 M362 79 L364 115" ${T}/>
  ${_wheel(214, 268, 30, S, T)}${_wheel(408, 264, 23, S, T)}
  <path d="M90 146 L164 138 L164 198 L90 204 Z" ${T}/>
  <path d="M98 196 L156 190" ${T}/>
  <path d="M156 214 L174 212 L174 236 L156 238 Z" ${T}/>
  <path d="M104 218 L146 214" ${T}/>
  <path d="M78 246 L178 256" ${T}/>
  <path d="M366 116 L368 246" ${T}/>
  <path d="M332 124 L348 125 M404 127 L420 128" ${T}/>
  <path d="M444 108 L457 112 L455 124 L444 122 Z" ${T}/>
  ${_ground(36, 308, 466, 284, T)}`;
}

function _rear34Car(S, T, F) {
  return `
  <path d="M78 264 L78 150 L178 140 L216 84 L414 92 L446 140 L444 258 L430 259 A26 25 0 0 0 380 261 L244 272 A33 32 0 0 0 178 274 L178 276 Z" ${S}/>
  <path d="M414 92 L224 82" ${T}/>
  <path d="M224 92 L406 98 L436 134 L228 132 Z" ${T}/>
  <path d="M318 95 L320 133" ${T}/>
  ${_wheel(210, 262, 27, S, T)}${_wheel(404, 256, 22, S, T)}
  <path d="M92 164 L162 157 L162 200 L92 204 Z" ${T}/>
  <path d="M154 210 L172 208 L172 228 L154 230 Z" ${T}/>
  <path d="M104 214 L144 211" ${T}/>
  <path d="M80 240 L176 248" ${T}/>
  <path d="M368 134 L370 240" ${T}/>
  <path d="M340 140 L356 141" ${T}/>
  <path d="M442 130 L455 134 L453 146 L442 144 Z" ${T}/>
  ${_ground(36, 299, 466, 274, T)}`;
}

/* ---------------------------------------------------------- front / rear */
function _frontTruck(S, T, F) {
  const lights = [192, 218, 244, 270, 296].map(x => `<rect x="${x}" y="48" width="12" height="7" rx="2" ${F}/>`).join('');
  return `
  <rect x="92" y="244" width="32" height="52" rx="9" ${S}/>
  <rect x="356" y="244" width="32" height="52" rx="9" ${S}/>
  <path d="M96 296 L100 190 Q102 168 128 162 L146 118 L162 68 Q240 50 318 68 L334 118 L352 162 Q378 168 380 190 L384 296 Z" ${S}/>
  <path d="M152 114 L168 74 L312 74 L328 114 Z" ${T}/>
  <path d="M172 176 L308 176 L312 238 L168 238 Z" ${S}/>
  <path d="M174 196 L310 196 M174 216 L310 216" ${T}/>
  <path d="M118 178 L164 174 L166 202 L120 204 Z" ${S}/>
  <path d="M316 174 L362 178 L360 204 L314 202 Z" ${S}/>
  <rect x="90" y="134" width="25" height="40" rx="6" ${S}/>
  <rect x="365" y="134" width="25" height="40" rx="6" ${S}/>
  <path d="M104 258 L376 258" ${T}/>
  <rect x="146" y="270" width="22" height="12" rx="3" ${T}/>
  <rect x="312" y="270" width="22" height="12" rx="3" ${T}/>
  <rect x="214" y="266" width="52" height="22" rx="3" ${T}/>
  ${lights}
  ${_ground(64, 312, 416, 312, T)}`;
}

function _frontSUV(S, T, F) {
  return `
  <rect x="94" y="246" width="30" height="48" rx="9" ${S}/>
  <rect x="356" y="246" width="30" height="48" rx="9" ${S}/>
  <path d="M98 294 L102 196 Q104 174 128 168 L144 122 L160 72 Q240 54 320 72 L336 122 L352 168 Q376 174 378 196 L382 294 Z" ${S}/>
  <path d="M154 118 L170 78 L310 78 L326 118 Z" ${T}/>
  <path d="M186 184 L294 184 L296 230 L184 230 Z" ${S}/>
  <path d="M188 206 L295 206" ${T}/>
  <path d="M116 184 L168 178 L170 208 L118 210 Z" ${S}/>
  <path d="M312 178 L364 184 L362 210 L310 208 Z" ${S}/>
  <rect x="92" y="138" width="24" height="38" rx="6" ${S}/>
  <rect x="364" y="138" width="24" height="38" rx="6" ${S}/>
  <path d="M168 56 L168 68 M312 56 L312 68" ${T}/>
  <path d="M106 256 L374 256" ${T}/>
  <rect x="216" y="264" width="48" height="20" rx="3" ${T}/>
  ${_ground(64, 310, 416, 310, T)}`;
}

function _frontCar(S, T, F) {
  return `
  <rect x="98" y="248" width="30" height="48" rx="9" ${S}/>
  <rect x="352" y="248" width="30" height="48" rx="9" ${S}/>
  <path d="M92 292 L98 216 Q100 200 122 196 L150 150 L168 104 Q170 96 182 96 L298 96 Q310 96 312 104 L330 150 L358 196 Q380 200 382 216 L388 292 Z" ${S}/>
  <path d="M158 146 L176 108 L304 108 L322 146 Z" ${T}/>
  <path d="M112 208 L168 200 L172 218 L116 224 Z" ${S}/>
  <path d="M312 200 L368 208 L364 224 L308 218 Z" ${S}/>
  <path d="M196 214 L284 214 L284 228 L196 228 Z" ${T}/>
  <rect x="92" y="152" width="23" height="36" rx="6" ${S}/>
  <rect x="365" y="152" width="23" height="36" rx="6" ${S}/>
  <path d="M106 256 L374 256" ${T}/>
  ${_ground(64, 308, 416, 308, T)}`;
}

function _rearTruck(S, T, F) {
  return `
  <rect x="92" y="246" width="32" height="48" rx="9" ${S}/>
  <rect x="356" y="246" width="32" height="48" rx="9" ${S}/>
  <path d="M150 120 L156 72 Q157 62 170 62 L310 62 Q323 62 324 72 L330 120" ${S}/>
  <path d="M156 70 L324 70 L318 118 L162 118 Z" ${T}/>
  <rect x="227" y="50" width="26" height="9" rx="3" ${F}/>
  <path d="M102 292 L104 140 Q104 122 126 120 L354 120 Q376 122 376 140 L378 292 Z" ${S}/>
  <path d="M104 132 L376 132" ${T}/>
  <rect x="110" y="142" width="17" height="66" rx="4" ${S}/>
  <rect x="353" y="142" width="17" height="66" rx="4" ${S}/>
  <rect x="215" y="148" width="50" height="13" rx="4" ${T}/>
  <path d="M104 190 L376 190 M104 232 L376 232" ${T}/>
  <path d="M128 262 L352 262 M140 276 L340 276" ${T}/>
  <rect x="316" y="294" width="24" height="10" rx="5" ${T}/>
  ${_ground(64, 312, 416, 312, T)}`;
}

function _rearSUV(S, T, F) {
  return `
  <rect x="94" y="248" width="30" height="46" rx="9" ${S}/>
  <rect x="356" y="248" width="30" height="46" rx="9" ${S}/>
  <path d="M102 292 L104 128 Q104 108 128 106 L352 106 Q376 108 376 128 L378 292 Z" ${S}/>
  <path d="M138 122 L342 122 L336 186 L144 186 Z" ${T}/>
  <path d="M170 178 L310 178" ${T}/>
  <path d="M110 208 L156 208 L156 226 L110 226 Z" ${S}/>
  <path d="M324 208 L370 208 L370 226 L324 226 Z" ${S}/>
  <path d="M214 200 L266 200" ${T}/>
  <path d="M110 262 L370 262" ${T}/>
  ${_ground(64, 310, 416, 310, T)}`;
}

function _rearCar(S, T, F) {
  return `
  <rect x="96" y="248" width="30" height="46" rx="9" ${S}/>
  <rect x="354" y="248" width="30" height="46" rx="9" ${S}/>
  <path d="M100 290 L102 170 Q103 152 124 148 L160 108 Q164 98 178 98 L302 98 Q316 98 320 108 L356 148 Q377 152 378 170 L380 290 Z" ${S}/>
  <path d="M170 140 L196 110 L284 110 L310 140 Z" ${T}/>
  <path d="M102 176 L378 176" ${T}/>
  <path d="M110 190 L168 190 L168 206 L110 206 Z" ${S}/>
  <path d="M312 190 L370 190 L370 206 L312 206 Z" ${S}/>
  <rect x="214" y="222" width="52" height="24" rx="3" ${T}/>
  <path d="M108 258 L372 258" ${T}/>
  ${_ground(64, 308, 416, 308, T)}`;
}

/* ---------------------------------------------------------- close-ups */
function _dash(S, T, F) {
  return `
  <path d="M82 244 L82 156 Q82 108 138 100 L342 100 Q398 108 398 156 L398 244" ${S}/>
  <path d="M82 156 Q240 106 398 156" ${T}/>
  <path d="M122 208 A58 58 0 0 1 218 146" ${S}/>
  <path d="M358 208 A58 58 0 0 0 262 146" ${S}/>
  <path d="M128 182 L141 186 M141 157 L151 166 M339 157 L329 166 M352 182 L339 186" ${T}/>
  <rect x="198" y="140" width="84" height="50" rx="6" ${F}/>
  <path d="M216 202 L264 202 M222 214 L258 214" ${T}/>
  <path d="M100 330 A168 168 0 0 1 380 330" ${S}/>
  <rect x="217" y="282" width="46" height="22" rx="9" ${S}/>
  <path d="M217 293 L158 322 M263 293 L322 322 M240 304 L240 330" ${S}/>`;
}

function _interior(S, T, F) {
  return `
  <path d="M34 20 L92 118" ${S}/>
  <path d="M92 118 L318 110 L318 146 L150 160" ${S}/>
  <path d="M150 118 Q186 104 224 114" ${T}/>
  <rect x="158" y="126" width="28" height="10" rx="3" ${T}/>
  <rect x="240" y="118" width="48" height="30" rx="4" ${T}/>
  <path d="M188 150 L182 168" ${T}/>
  <g transform="rotate(-12 168 208)">
    <ellipse cx="168" cy="208" rx="37" ry="43" ${S}/>
    <ellipse cx="168" cy="208" rx="14" ry="16" ${S}/>
    <path d="M168 224 L168 246 M154 200 L134 190 M182 200 L202 190" ${S}/>
  </g>
  <path d="M292 152 L312 220" ${T}/>
  <path d="M288 172 L320 180 L316 194 L284 186 Z" ${T}/>
  <rect x="326" y="66" width="64" height="40" rx="12" ${S}/>
  <path d="M314 110 Q306 178 316 246 L400 246 Q410 178 400 110 Z" ${S}/>
  <path d="M310 246 L414 246 Q432 248 430 270 Q428 282 412 282 L326 282 Q306 278 310 246 Z" ${S}/>
  ${_ground(56, 304, 452, 304, T)}`;
}

function _vin(S, T, F) {
  const widths = [3, 2, 5, 2, 2, 3, 6, 2, 3, 2, 2, 5, 3, 2, 6, 3, 2, 2, 4, 2, 3, 5, 2, 3, 2, 2, 6, 3, 2, 4, 2, 3, 2, 5, 3, 2, 2, 4, 3, 6, 2, 3];
  let x = 122;
  let bars = '';
  for (const w of widths) { bars += `<path d="M${x} 178 L${x} 226" stroke="#ffffff" stroke-width="${w}" opacity="0.9"/>`; x += w + 4; if (x > 352) break; }
  return `
  <rect x="84" y="92" width="312" height="176" rx="10" ${S}/>
  <path d="M108 122 L236 122 M108 140 L204 140" ${T}/>
  <rect x="322" y="112" width="44" height="44" rx="4" ${T}/>
  <path d="M344 112 L344 156 M322 134 L366 134" ${T}/>
  <rect x="108" y="168" width="264" height="68" rx="6" ${F}/>
  ${bars}
  <path d="M108 252 L188 252" ${T}/>`;
}

function _wheelShot(S, T, F) {
  let ticks = '';
  for (let i = 0; i < 12; i++) {
    const a = (i * 30) * Math.PI / 180;
    const x1 = 240 + 99 * Math.cos(a), y1 = 180 + 99 * Math.sin(a);
    const x2 = 240 + 107 * Math.cos(a), y2 = 180 + 107 * Math.sin(a);
    ticks += `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)}" ${T}/>`;
  }
  const spokes = [[240, 127], [290, 164], [271, 223], [209, 223], [190, 164]]
    .map(([x, y]) => `<path d="M240 180 L${x} ${y}" stroke="#ffffff" stroke-width="8" fill="none" stroke-linecap="round" opacity="0.92"/>`).join('');
  return `
  <circle cx="240" cy="180" r="106" ${S}/>
  <circle cx="240" cy="180" r="88" ${T}/>
  ${ticks}
  <circle cx="240" cy="180" r="57" ${S}/>
  ${spokes}
  <circle cx="240" cy="180" r="15" ${S}/>`;
}

function _damage(S, T, F) {
  return `
  <rect x="140" y="84" width="200" height="192" rx="10" ${S} stroke-dasharray="8 7"/>
  <path d="M240 138 L252 168 L284 170 L260 190 L268 222 L240 204 L212 222 L220 190 L196 170 L228 168 Z" ${F}/>`;
}

const OUTLINE_ART = {
  side: (b, S, T, F) => b === 'suv' ? _sideSUV(S, T, F) : b === 'car' ? _sideCar(S, T, F) : _sideTruck(S, T, F),
  'front34': (b, S, T, F) => b === 'suv' ? _front34SUV(S, T, F) : b === 'car' ? _front34Car(S, T, F) : _front34Truck(S, T, F),
  'rear34': (b, S, T, F) => b === 'suv' ? _rear34SUV(S, T, F) : b === 'car' ? _rear34Car(S, T, F) : _rear34Truck(S, T, F),
  front: (b, S, T, F) => b === 'suv' ? _frontSUV(S, T, F) : b === 'car' ? _frontCar(S, T, F) : _frontTruck(S, T, F),
  rear: (b, S, T, F) => b === 'suv' ? _rearSUV(S, T, F) : b === 'car' ? _rearCar(S, T, F) : _rearTruck(S, T, F),
  dash: (b, S, T, F) => _dash(S, T, F),
  interior: (b, S, T, F) => _interior(S, T, F),
  vin: (b, S, T, F) => _vin(S, T, F),
  wheel: (b, S, T, F) => _wheelShot(S, T, F),
  damage: (b, S, T, F) => _damage(S, T, F)
};
/* ==== END TRADE OUTLINES ==== */

let photoState = null;

const TRADE_CONTEXT_KEY = 'nwa-trade-context';

const TRADE_CONTEXT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function readTradeContext() {
  try {
    const raw = sessionStorage.getItem(TRADE_CONTEXT_KEY);
    if (!raw) return null;
    const ctx = JSON.parse(raw);
    // The context lives in sessionStorage only, so it dies with the
    // tab. The age check is a backstop for a tab left open for days:
    // past a week, the visitor is most likely starting a different
    // trade, and greeting them with the old vehicle is worse than
    // asking once. A context with no savedAt is expired too.
    if (!ctx || !ctx.savedAt || Date.now() - ctx.savedAt > TRADE_CONTEXT_MAX_AGE_MS) {
      clearTradeContext();
      return null;
    }
    return ctx;
  } catch { return null; }
}

// Written by the trade form AND by the photo flow's prep screen, to
// sessionStorage ONLY: it carries the customer's info from the form
// to the photo flow within the same sitting, so they enter it exactly
// once per visit. It is deliberately NOT kept in localStorage — the
// site does not remember a visitor's trade between visits. When the
// tab closes, the context is gone.
function writeTradeContext(ctx) {
  const raw = JSON.stringify({ ...ctx, savedAt: Date.now() });
  try { sessionStorage.setItem(TRADE_CONTEXT_KEY, raw); } catch { /* private mode */ }
}

function clearTradeContext() {
  try { sessionStorage.removeItem(TRADE_CONTEXT_KEY); } catch { /* private mode */ }
  try { localStorage.removeItem(TRADE_CONTEXT_KEY); } catch { /* private mode */ }
}

// Older versions of this code mirrored the trade context into
// localStorage, where it could linger for up to a week after the
// visit. Delete any such leftover on sight, so a returning visitor's
// previously saved trade is wiped rather than left to expire.
try { localStorage.removeItem(TRADE_CONTEXT_KEY); } catch { /* private mode */ }

function freshPhotoState() {
  const ctx = readTradeContext();
  return {
    screen: 'prep', // prep | capture | damage | review | done
    idx: 0,
    bodyStyle: null, // 'truck' | 'suv' | 'car' once derived from the vehicle text (or picked)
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

  // The stored copy IS the capture: no downscale, no second encode.
  // Jeremy appraises from these photos, so what uploads is the frame
  // exactly as captureFrameBlob produced it (native stream size,
  // JPEG 0.92). The /verify-photo content check gets its own smaller
  // throwaway copy (see verifyCopyBlob) — that check is a yes/no,
  // not the record.
  URL.revokeObjectURL(url);
  return { issues, blob, width: W, height: H, thumbUrl: URL.createObjectURL(blob) };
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
    camStarting = navigator.mediaDevices.getUserMedia({
      // Ask for a real picture, not the browser's default: with no
      // size named, WebKit hands back a 640x480 stream, and the 4:3
      // crop in captureFrameBlob then cuts a portrait frame down to
      // 480x360 — under the quality gate's 640px floor, so EVERY shot
      // failed "low resolution" no matter how it was taken. `ideal`
      // (never `exact`, which throws on iOS) lets the browser pick
      // the nearest supported 4:3 size; captureFrameBlob already
      // captures at the stream's native videoWidth/videoHeight.
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1440 } },
      audio: false
    })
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

// The content check only needs to recognize the subject, and the
// Worker caps its request body — so it gets a throwaway copy at the
// size it has always received (max 1600px, JPEG 0.82), while the
// photo that is stored and uploaded stays the untouched capture.
// Any failure here falls back to the capture itself.
async function verifyCopyBlob(blob) {
  try {
    const { img, url } = await loadImageFromBlob(blob);
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    if (scale >= 1) { URL.revokeObjectURL(url); return blob; }
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    return (await new Promise(res => c.toBlob(res, 'image/jpeg', 0.82))) || blob;
  } catch {
    return blob;
  }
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
    const v = await verifyShotContent(shotKey, await verifyCopyBlob(analysis.blob));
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
function cameraStageHTML(shot) {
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
      <div class="cam-overlay">${overlaySVG(shot.outline, photoState && photoState.bodyStyle, shot.flip)}</div>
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
  } else if (s.screen === 'bodystyle') {
    label = 'Your vehicle';
    count = 'One quick thing';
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
  if (s.screen === 'bodystyle') return renderPhotoBodyStyle();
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
        ${DEMO_OK && !DEMO_ON ? '<a class="btn-ghost" href="?demo=1#/trade/photos" style="text-align:center;">Demo — no camera (judge the outlines)</a>' : ''}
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
    // Pick the outline set before the first shot: derive the body
    // style from the vehicle text; only ask when it can't be told.
    const derived = photoBodyStyle(s.contact.vehicle);
    if (derived) {
      s.bodyStyle = derived;
      s.screen = 'capture';
      s.idx = 0;
    } else {
      s.screen = 'bodystyle';
    }
    renderPhotoApp();
  });
}

function renderPhotoBodyStyle() {
  const s = photoState;
  app.innerHTML = `
  <div class="photo-app">
    ${photoTopbarHTML()}
    <div class="photo-main">
      <h2>Quick question — what are we photographing?</h2>
      <p>The photo guides are shaped for the vehicle, so the outlines line up with what you're standing in front of. Pick the one that matches yours.</p>
      <div class="bodystyle-grid">
        <button class="bodystyle-btn" type="button" data-body="truck"><strong>Pickup truck</strong><span>Full-size or midsize, any cab</span></button>
        <button class="bodystyle-btn" type="button" data-body="suv"><strong>SUV or crossover</strong><span>Enclosed back, hatch or liftgate</span></button>
        <button class="bodystyle-btn" type="button" data-body="car"><strong>Car</strong><span>Sedan, coupe, hatchback</span></button>
      </div>
    </div>
  </div>`;
  document.querySelectorAll('[data-body]').forEach(btn => btn.addEventListener('click', () => {
    s.bodyStyle = btn.getAttribute('data-body');
    s.screen = 'capture';
    s.idx = 0;
    renderPhotoApp();
  }));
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
      ${cameraStageHTML(shot)}
      <div class="photo-actions">
        ${camError ? '' : '<button class="btn-amber" id="shot-capture" type="button">Take photo</button>'}
        ${shot.required ? '' : '<button class="link-btn" id="shot-skip" type="button">Skip this shot</button>'}
      </div>`;
  } else if (pending.verdict === 'checking') {
    body = `
      <h2>${esc(shot.label)}</h2>
      <img class="shot-preview" src="${pending.analysis.thumbUrl}" alt="Your ${esc(shot.label)} photo" />
      <div class="photo-checking" role="status">
        <span class="checking-spinner" aria-hidden="true"></span>
        <div>
          <strong>Checking that photo...</strong>
          <span>Sharpness, light, and that it shows the right thing. Just a few seconds.</span>
        </div>
      </div>`;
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
        ${cameraStageHTML({ outline: 'damage' })}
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
      pendingBlock = `
        <img class="shot-preview" src="${p.analysis.thumbUrl}" alt="Damage photo, being checked" />
        <div class="photo-checking" role="status">
          <span class="checking-spinner" aria-hidden="true"></span>
          <div>
            <strong>Checking that photo...</strong>
            <span>Sharpness, light, and that it shows the right thing. Just a few seconds.</span>
          </div>
        </div>`;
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
    const { error } = await supabase.storage.from('trade-photos').upload(path, r.blob, { contentType: 'image/jpeg', upsert: false });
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
  // Alert Jeremy himself — not consent-gated (it is not a customer
  // text) and scoped to this photo flow only. Carries the lead id so
  // the Worker can verify the lead really just landed.
  notifyLeadAlert({ lead_id: leadId, name: s.contact.name || null, phone: s.contact.phone || null, vehicle: s.contact.vehicle || '', photos: uploaded });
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

/* ============================================================ DEMO MODE
   Preview-only walkthrough of the photo flow: no camera, no AI
   check, no uploads, no lead, no texts. Sample photos are real
   gallery photos pulled from three live listings (one truck, one
   SUV, one sedan) and matched to each shot step by angle; where a
   gallery has no photo at a step's angle, the closest photo stands
   in and the screen says so. The copies in site/public/demo/ are
   self-hosted because dealer-CDN URLs rotate and die. Available only on the overhaul
   preview host (or with ?demo=1 in the address) — the entry points
   render only under the same gate, so the demo can never be
   reached from, or confused with, the production tool. */
const DEMO_HOST_OK = location.hostname.includes('trade-overhaul-preview');
const DEMO_PARAMS = new URLSearchParams(location.search);
const DEMO_OK = DEMO_HOST_OK || DEMO_PARAMS.has('demo');
const DEMO_ON = DEMO_OK && DEMO_PARAMS.get('demo') === '1';

const DEMO_VEHICLES = {
  truck: {
    label: '2018 Ford F-150 XLT', stock: 'JKF11679',
    notes: {
      odometer: 'This gallery’s widest dash shot is the closest it has — the cluster is small in the frame; there is no dedicated odometer close-up.',
      'front34-passenger': 'The angle is right but the truck is a different (red) F-150 — the black truck’s gallery has no front 3/4 from the passenger side.'
    },
    shots: {
      'vin': ['/demo/truck/g34.jpg'],
      'odometer': ['/demo/truck/g35.jpg'],
      'front': ['/demo/truck/g31.jpg'],
      'front34-driver': ['/demo/truck/g20.jpg', '/demo/truck/g31.jpg'],
      'driver-profile': ['/demo/truck/g25.jpg', '/demo/truck/g30.jpg'],
      'rear34-driver': ['/demo/truck/g28.jpg'],
      'rear': ['/demo/truck/g29.jpg', '/demo/truck/g28.jpg'],
      'front-seats': ['/demo/truck/g37.jpg'],
      'back-seat': ['/demo/truck/g33.jpg'],
      'rear34-passenger': ['/demo/truck/g29.jpg'],
      'passenger-profile': ['/demo/truck/g27.jpg'],
      'front34-passenger': ['/demo/truck/g24.jpg'],
      'wheel': ['/demo/truck/g32.jpg'],
      'damage': ['/demo/truck/g39.jpg']
    }
  },
  suv: {
    label: '2023 Nissan Rogue S', stock: 'PC931437',
    notes: {},
    shots: {
      'vin': ['/demo/suv/g16.jpg'],
      'odometer': ['/demo/suv/g18.jpg', '/demo/suv/g19.jpg', '/demo/suv/g10.jpg'],
      'front': ['/demo/suv/g01.jpg'],
      'front34-driver': ['/demo/suv/g00.jpg', '/demo/suv/g01.jpg'],
      'driver-profile': ['/demo/suv/g02.jpg'],
      'rear34-driver': ['/demo/suv/g03.jpg'],
      'rear': ['/demo/suv/g04.jpg'],
      'front-seats': ['/demo/suv/g12.jpg'],
      'back-seat': ['/demo/suv/g09.jpg'],
      'rear34-passenger': ['/demo/suv/g04.jpg'],
      'passenger-profile': ['/demo/suv/g05.jpg'],
      'front34-passenger': ['/demo/suv/g06.jpg'],
      'wheel': ['/demo/suv/g07.jpg'],
      'damage': ['/demo/suv/g08.jpg']
    }
  },
  car: {
    label: '2024 Hyundai Elantra SEL', stock: 'RU724141',
    notes: {},
    shots: {
      'vin': ['/demo/car/g15.jpg'],
      'odometer': ['/demo/car/g18.jpg', '/demo/car/g19.jpg', '/demo/car/g10.jpg'],
      'front': ['/demo/car/g01.jpg'],
      'front34-driver': ['/demo/car/g00.jpg', '/demo/car/g01.jpg'],
      'driver-profile': ['/demo/car/g02.jpg'],
      'rear34-driver': ['/demo/car/g03.jpg'],
      'rear': ['/demo/car/g04.jpg'],
      'front-seats': ['/demo/car/g12.jpg'],
      'back-seat': ['/demo/car/g09.jpg'],
      'rear34-passenger': ['/demo/car/g04.jpg'],
      'passenger-profile': ['/demo/car/g05.jpg'],
      'front34-passenger': ['/demo/car/g06.jpg'],
      'wheel': ['/demo/car/g07.jpg'],
      'damage': ['/demo/car/g08.jpg']
    }
  }
};

// Notes shown on steps where no gallery photo truly matches the angle.
const DEMO_NOTES = {
  vin: 'No listing gallery includes a door-jamb VIN photo, so a close-up from the same vehicle stands in — judge the outline’s frame, not the picture.',
  front: 'This gallery carries no straight-on front shot; the front 3/4 is the closest it has.',
  'rear34-passenger': 'This gallery carries no rear 3/4 from the passenger side; the closest rear angle stands in.',
  damage: 'Listing galleries don’t include damage photos; a close-up stands in so the frame can be judged.',
  wheel: 'No listing gallery includes a tread close-up, so the full-wheel photo stands in — judge the tread band’s frame, not the picture.'
};

let demoState = null;

function freshDemoWalk() {
  return { idx: 0, used: {}, skipped: {}, alt: {}, damage: false, finished: false };
}

function freshDemoState() {
  return {
    screen: 'prep', // prep | capture | damage | review | done
    body: 'truck',
    walks: { truck: freshDemoWalk(), suv: freshDemoWalk(), car: freshDemoWalk() }
  };
}

function demoBannerHTML() {
  return `<div class="demo-banner">DEMO MODE — sample photos, no camera, nothing is sent</div>`;
}

function demoTopbarHTML() {
  const s = demoState;
  const w = s.walks[s.body];
  let label = 'Trade photos — demo';
  let count = '';
  if (s.screen === 'capture') {
    label = SHOTS[w.idx].label;
    count = `Shot ${w.idx + 1} of ${TOTAL_SHOTS}`;
  } else if (s.screen === 'damage') { label = 'Damage close-ups'; count = 'Almost done'; }
  else if (s.screen === 'review') { label = 'Review'; count = 'Check them over'; }
  else if (s.screen === 'done') { label = 'Demo complete'; }
  const progress = s.screen === 'capture' ? (w.idx / TOTAL_SHOTS) * 100
    : s.screen === 'damage' ? 92
    : s.screen === 'review' ? 97
    : s.screen === 'done' ? 100 : 4;
  return `
  <div class="photo-topbar">
    <span class="step-count">${esc(count || label)}</span>
    <span class="shot-tag demo-tag">DEMO</span>
  </div>
  <div class="progress-track"><div class="progress-fill" style="width:${progress}%"></div></div>`;
}

function demoSwitcherHTML() {
  const s = demoState;
  const chip = (b, name, sub) => `<button type="button" class="demo-chip${s.body === b ? ' active' : ''}" data-demo-body="${b}"><strong>${name}</strong><span>${sub}</span></button>`;
  return `
  <p class="demo-switch-label">Body style — switch any time to judge that outline set:</p>
  <div class="demo-switch">
    ${chip('truck', 'Pickup truck', 'F-150 photos')}
    ${chip('suv', 'SUV', 'Rogue photos')}
    ${chip('car', 'Car', 'Elantra photos')}
  </div>`;
}

function wireDemoSwitcher() {
  document.querySelectorAll('[data-demo-body]').forEach(btn => btn.addEventListener('click', () => {
    const s = demoState;
    s.body = btn.getAttribute('data-demo-body');
    if (s.walks[s.body].finished) s.walks[s.body] = freshDemoWalk();
    if (s.screen === 'review' || s.screen === 'done') s.screen = 'capture';
    renderDemoApp();
  }));
}

function demoNoteFor(body, key) {
  const v = DEMO_VEHICLES[body];
  return (v.notes && v.notes[key]) || DEMO_NOTES[key] || '';
}

function renderDemoApp() {
  if (!demoState) demoState = freshDemoState();
  stopCamera();
  const s = demoState;
  if (s.screen === 'prep') return renderDemoPrep();
  if (s.screen === 'capture') return renderDemoCapture();
  if (s.screen === 'damage') return renderDemoDamage();
  if (s.screen === 'review') return renderDemoReview();
  if (s.screen === 'done') return renderDemoDone();
}

function renderDemoPrep() {
  const s = demoState;
  const v = DEMO_VEHICLES[s.body];
  app.innerHTML = `
  <div class="photo-app">
    ${demoBannerHTML()}
    ${demoTopbarHTML()}
    <div class="photo-main">
      <h1>Photograph your trade — demo</h1>
      <p>This is the real photo flow with the camera swapped out. Each step shows a photo from a real listing — the ${esc(v.label)} (stock ${esc(v.stock)}) — behind the same outline a customer would see, so you can judge how the outlines land. Nothing here is sent anywhere.</p>
      ${demoSwitcherHTML()}
      <div class="contact-mini" aria-label="Demo trade info (pre-filled)">
        <label><span>Your name</span><input value="Demo Driver" disabled /></label>
        <label><span>Your phone number</span><input value="479-555-0100" disabled /></label>
        <label><span>Vehicle (year, make, model)</span><input value="${esc(v.label)}" disabled /></label>
        <label><span>Mileage</span><input value="72,000" disabled /></label>
      </div>
      <p style="font-size:14px;">In the real tool this info is asked once, then the camera opens. Here it’s pre-filled with dummy details — no form, no lead, no text.</p>
      <h2>Before you start</h2>
      <ul class="prep-list">
        <li>Wash the vehicle if you can — dirt hides dents.</li>
        <li>Park in an open, well-lit spot with room to walk all the way around it.</li>
        <li>Avoid direct sunlight and don't use portrait mode or flash.</li>
        <li>Don't move the vehicle once you start.</li>
        <li>Every photo is checked as you take it — if one isn't usable, it will ask you to retake it on the spot. <strong>(That AI check is skipped in this demo and labeled on each step.)</strong></li>
      </ul>
      <div class="photo-actions">
        <button class="btn-amber" id="demo-start" type="button">Start the demo photos</button>
        <a class="btn-ghost" href="#/trade" style="text-align:center;">Back to the trade form</a>
      </div>
    </div>
  </div>`;
  wireDemoSwitcher();
  document.querySelector('#demo-start').addEventListener('click', () => {
    demoState.screen = 'capture';
    renderDemoApp();
  });
}

function renderDemoCapture() {
  const s = demoState;
  const w = s.walks[s.body];
  const v = DEMO_VEHICLES[s.body];
  const shot = SHOTS[w.idx];
  const cands = v.shots[shot.key] || [];
  const alt = (w.alt[shot.key] || 0) % Math.max(1, cands.length);
  const url = cands[alt];
  const note = demoNoteFor(s.body, shot.key);
  app.innerHTML = `
  <div class="photo-app">
    ${demoBannerHTML()}
    ${demoTopbarHTML()}
    <div class="photo-main">
      <h2>${esc(shot.label)}</h2>
      <p>${esc(shot.instruction)}</p>
      ${demoSwitcherHTML()}
      <div class="cam-stage">
        <img class="demo-sample" src="${url}" alt="Sample photo — ${esc(shot.label)}" />
        <div class="cam-overlay">${overlaySVG(shot.outline, s.body, shot.flip)}</div>
        <div class="demo-wm" aria-hidden="true">DEMO</div>
      </div>
      <div class="check-note warn">
        <strong>Demo sample</strong> — ${esc(v.label)} (stock ${esc(v.stock)}), gallery photo ${alt + 1} of ${cands.length} for this angle.
        ${note ? `<br>${esc(note)}` : ''}
        <br>In the real tool your camera fills this stage and the photo is checked by AI before you can continue — <strong>that check is skipped in demo</strong>.
      </div>
      <div class="photo-actions">
        <button class="btn-amber" id="demo-use" type="button">Use photo</button>
        <button class="btn-ghost" id="demo-retake" type="button">Retake${cands.length > 1 ? ' — see another photo' : ''}</button>
        ${shot.required ? '' : '<button class="link-btn" id="demo-skip" type="button">Skip this shot</button>'}
        ${w.idx > 0 ? '<button class="link-btn" id="demo-back" type="button">Back to previous shot</button>' : ''}
      </div>
    </div>
  </div>`;
  wireDemoSwitcher();
  document.querySelector('#demo-use').addEventListener('click', () => {
    w.used[shot.key] = url;
    delete w.skipped[shot.key];
    if (w.idx + 1 < TOTAL_SHOTS) { w.idx += 1; } else { s.screen = 'damage'; }
    renderDemoApp();
  });
  document.querySelector('#demo-retake').addEventListener('click', () => {
    w.alt[shot.key] = alt + 1;
    renderDemoApp();
  });
  const skip = document.querySelector('#demo-skip');
  if (skip) skip.addEventListener('click', () => {
    w.skipped[shot.key] = true;
    delete w.used[shot.key];
    if (w.idx + 1 < TOTAL_SHOTS) { w.idx += 1; } else { s.screen = 'damage'; }
    renderDemoApp();
  });
  const back = document.querySelector('#demo-back');
  if (back) back.addEventListener('click', () => { w.idx -= 1; renderDemoApp(); });
}

function renderDemoDamage() {
  const s = demoState;
  const v = DEMO_VEHICLES[s.body];
  const url = (v.shots.damage || [])[0];
  app.innerHTML = `
  <div class="photo-app">
    ${demoBannerHTML()}
    ${demoTopbarHTML()}
    <div class="photo-main">
      <h2>Any damage to show?</h2>
      <p>Dents, scratches, curb rash, a cracked windshield — close-ups of the flaws get you a number that holds up. Hiding them just moves the surprise to the store. Skip this if there is nothing to show.</p>
      ${demoSwitcherHTML()}
      <div class="cam-stage">
        <img class="demo-sample" src="${url}" alt="Sample photo — damage close-up" />
        <div class="cam-overlay">${overlaySVG('damage', s.body, false)}</div>
        <div class="demo-wm" aria-hidden="true">DEMO</div>
      </div>
      <div class="check-note warn">
        <strong>Demo sample</strong> — ${esc(v.label)} (stock ${esc(v.stock)}).
        <br>${esc(demoNoteFor(s.body, 'damage'))}
        <br>In the real tool your camera fills this stage and the photo is checked by AI before you can continue — <strong>that check is skipped in demo</strong>.
      </div>
      <div class="photo-actions">
        <button class="btn-amber" id="demo-dmg-use" type="button">Use photo</button>
        <button class="btn-dark" id="demo-dmg-skip" type="button">No damage photos — review</button>
      </div>
    </div>
  </div>`;
  wireDemoSwitcher();
  document.querySelector('#demo-dmg-use').addEventListener('click', () => {
    s.walks[s.body].damage = true;
    s.screen = 'review';
    renderDemoApp();
  });
  document.querySelector('#demo-dmg-skip').addEventListener('click', () => {
    s.screen = 'review';
    renderDemoApp();
  });
}

function renderDemoReview() {
  const s = demoState;
  const w = s.walks[s.body];
  const v = DEMO_VEHICLES[s.body];
  const items = SHOTS.map((shot, i) => {
    if (w.used[shot.key]) {
      return `<div class="review-item">
        <img src="${w.used[shot.key]}" alt="${esc(shot.label)}" />
        <div class="r-body"><b>${esc(shot.label)}</b>Sample used<br><button class="link-btn" data-demo-retake="${i}" type="button">Look again</button></div>
      </div>`;
    }
    return `<div class="review-item"><div class="r-body"><b>${esc(shot.label)}</b><span class="missing">${w.skipped[shot.key] ? 'Skipped' : 'No photo'}</span><br><button class="link-btn" data-demo-retake="${i}" type="button">Look at it</button></div></div>`;
  }).join('');
  app.innerHTML = `
  <div class="photo-app">
    ${demoBannerHTML()}
    ${demoTopbarHTML()}
    <div class="photo-main">
      <h2>Review your photos</h2>
      <p>Vehicle: ${esc(v.label)} &bull; 72,000 miles (demo details)<br>
      In the real tool these go to Jeremy with your trade info. <strong>In this demo they go nowhere.</strong></p>
      <div class="review-grid">${items}</div>
      ${w.damage ? '<p style="margin-top:6px;">Damage close-ups attached: 1 (demo sample)</p>' : ''}
      <div class="check-note warn"><strong>Demo:</strong> the real button here says “Send my photos” and sends everything to Jeremy. This one just finishes the demo — no lead, no upload, no text.</div>
      <div class="photo-actions">
        <button class="btn-amber" id="demo-finish" type="button">Finish demo</button>
      </div>
    </div>
  </div>`;
  document.querySelectorAll('[data-demo-retake]').forEach(btn => btn.addEventListener('click', () => {
    w.idx = Number(btn.dataset.demoRetake);
    s.screen = 'capture';
    renderDemoApp();
  }));
  document.querySelector('#demo-finish').addEventListener('click', () => {
    w.finished = true;
    s.screen = 'done';
    renderDemoApp();
  });
}

function renderDemoDone() {
  const s = demoState;
  const names = { truck: 'Pickup truck', suv: 'SUV', car: 'Car' };
  const rows = ['truck', 'suv', 'car'].map(b => {
    const w = s.walks[b];
    const usedCount = Object.keys(w.used).length + (w.damage ? 1 : 0);
    const skipped = SHOTS.filter(sh => w.skipped[sh.key]).map(sh => sh.label);
    const state = w.finished
      ? `walked — ${usedCount} photos used${skipped.length ? `; skipped: ${skipped.join(', ')}` : ''}${w.damage ? '; damage sample used' : ''}`
      : (usedCount ? `partly walked — ${usedCount} photos used so far` : 'not walked yet');
    return `<li><strong>${names[b]}</strong> (${esc(DEMO_VEHICLES[b].label)}): ${esc(state)}</li>`;
  }).join('');
  const w = s.walks[s.body];
  const walkedList = SHOTS.filter(sh => w.used[sh.key]).map(sh => esc(sh.label)).join(', ');
  app.innerHTML = `
  <div class="photo-app">
    ${demoBannerHTML()}
    ${demoTopbarHTML()}
    <div class="photo-main">
      <h1>Demo complete.</h1>
      <p><strong>Nothing was submitted.</strong> No lead was created, no photos were uploaded, and no text was sent — this demo only shows the screens.</p>
      <h2>What you just walked (${esc(names[s.body])})</h2>
      <p>${walkedList || 'No shots were used.'}${w.damage ? '<br>Plus the damage close-up step.' : ''}</p>
      <h2>All three outline sets</h2>
      <ul class="prep-list">${rows}</ul>
      ${demoSwitcherHTML()}
      <div class="photo-actions">
        <button class="btn-amber" id="demo-again" type="button">Start the demo over</button>
        <a class="btn-ghost" href="#/trade" style="text-align:center;">Back to the trade form</a>
      </div>
    </div>
  </div>`;
  wireDemoSwitcher();
  document.querySelector('#demo-again').addEventListener('click', () => {
    demoState = freshDemoState();
    renderDemoApp();
  });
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
    if (DEMO_ON) { renderDemoApp(); } else { renderPhotoApp(); }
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
