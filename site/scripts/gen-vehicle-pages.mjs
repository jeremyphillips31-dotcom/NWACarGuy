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

   It also writes one section index page per bucket at the bucket
   root (dist/<bucket>/index.html → /ford/, /cdjr/, /used/) listing
   that bucket's vehicles with cards linking to their own pages —
   see SECTION_DEFS below. The three section URLs are in the sitemap
   alongside BLOG_PATHS.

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

/* Payment estimator credit tiers (UX preview, 2026-12-22).
   Average auto-loan APRs by credit range from Experian's State of
   the Automotive Finance Market, Q3 2025 (VantageScore bands) —
   national AVERAGES, never an offer and never a dealer-supplied
   rate. Refresh these constants when a newer quarter is published.
   New-car averages are used on /ford/ + /cdjr/ pages, used-car
   averages on /used/ pages. Tier labels are plain-language; the
   score ranges are Experian's bands. */
const ESTIMATOR_TIERS = [
  { id: 'excellent', label: 'Excellent', range: '781–850', newApr: 4.88, usedApr: 7.43 },
  { id: 'good', label: 'Good', range: '661–780', newApr: 6.51, usedApr: 9.65 },
  { id: 'average', label: 'Average', range: '601–660', newApr: 9.77, usedApr: 14.11 },
  { id: 'fair', label: 'Fair', range: '501–600', newApr: 13.34, usedApr: 19.00 },
  { id: 'building', label: 'Building credit', range: '300–500', newApr: 15.85, usedApr: 21.60 }
];
const ESTIMATOR_SOURCE = 'Experian, State of the Automotive Finance Market, Q3 2025';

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

/* -------------------------------------- data correction layer
   (2026-12-24, Jeremy's ruling after the data-integrity scan in
   ~/workspace/nwacarguy-website/audit-2026-12-24/: the Lewis feed's
   fields are NOT trusted blindly. Where a record contradicts
   itself, the site displays what the vehicle actually is. The
   corrections live HERE, in the display layer — the stored data
   is never edited — and src/main.js mirrors them in its own
   normalizeVehicle() so the SPA and the static pages can never
   disagree. Photos are NEVER gated: a thin or empty gallery is
   normal business and the vehicle stays listed.)

   Effective condition (Jeremy, from the floor): demos and service
   loaners never exceed ~5,000 miles at Lewis; a "new" vehicle with
   real miles on it is one that was bought there new, traded back
   in, and reverted by the store system to its original NEW
   designation. So a vehicle displays as USED when the feed says
   used, OR its model year is 2024 or older, OR it has more than
   5,000 miles — whatever the feed designation says. A null mileage
   never flips a vehicle on mileage; the year test still applies. */
function effCondition(v) {
  const feed = (v.condition || '').toLowerCase();
  if (feed !== 'new') return 'used';
  const year = Number(v.year || 0);
  if (year && year <= 2024) return 'used';
  const miles = (v.mileage == null || v.mileage === '') ? null : Number(v.mileage);
  if (miles != null && Number.isFinite(miles) && miles > 5000) return 'used';
  return 'new';
}

/* MPG suppression: the feed sometimes maps a model's HYBRID fuel
   economy onto its gasoline version (verified: a 2.0L gas Maverick
   showing the hybrid's 40 city / 34 highway). When the numbers
   contradict the powertrain, the fuel-economy line is omitted —
   never replaced with an invented number. */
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

/* Equipment-text cleanup: the feed's feature strings carry scraps
   of the source site's expandable-disclaimer markup — a standalone
   "Disclaimer" where the toggle sat and a trailing " Close". Strip
   both, keep the real content. */
function cleanFeature(s) {
  return String(s)
    .replace(/\bDisclaimer\b/g, '')
    .replace(/\s+Close\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,])/g, '$1')
    .trim();
}

/* ALL-CAPS feed strings (heaviest on CDJR trims: "WARLOCK CREW CAB
   4X4 6'4' BOX") render in title case. Conservative: a field only
   converts when >= 80% of its letters are uppercase; tokens with
   digits (4X4, 6'4') or slashes (C/C) pass through untouched, and
   known acronyms keep their caps. */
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

/* One normalization pass over a fetched row; every helper below
   then reads the corrected values (condition drives bucketOf,
   guarantee, stickerUrl, effPrice and the NEW/USED label; the MPG
   fields are nulled when suppressed; features and title fields are
   cleaned). Mutates the row — it is this build's own copy. */
function normalizeVehicle(v) {
  v.condition = effCondition(v);
  if (mpgSuppressed(v)) { v.mpg_city = null; v.mpg_hwy = null; }
  if (Array.isArray(v.features)) v.features = v.features.map(f => (typeof f === 'string' ? cleanFeature(f) : f));
  v.make = capsFix(v.make);
  v.model = capsFix(v.model);
  v.trim = capsFix(v.trim);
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

const TRUCK_MODELS = ['f-150', 'f-250', 'f-350', 'f-450', 'f-250sd', 'f-350sd', 'f-450sd', 'f-550sd', 'super duty', 'ranger', 'maverick', 'silverado', 'sierra', 'colorado', 'canyon', 'tacoma', 'tundra', 'frontier', 'titan', 'gladiator', 'ram 1500', 'ram 2500', 'ram 3500', 'ridgeline'];
const SUV_MODELS = ['bronco', 'explorer', 'expedition', 'escape', 'edge', 'ecosport', 'mach-e', 'wrangler', 'grand cherokee', 'cherokee', 'compass', 'renegade', 'wagoneer', 'durango', 'equinox', 'traverse', 'tahoe', 'suburban', 'trailblazer', 'blazer', 'acadia', 'terrain', 'yukon', 'envision', 'encore', 'enclave', 'aviator', 'nautilus', 'corsair', 'navigator', 'xt4', 'xt5', 'xt6', 'escalade', 'pilot', 'passport', 'cr-v', 'hr-v', 'rav4', 'highlander', '4runner', 'sequoia', 'pathfinder', 'armada', 'rogue', 'murano', 'kicks', 'santa fe', 'tucson', 'palisade', 'kona', 'sorento', 'telluride', 'sportage', 'seltos', 'outback', 'forester', 'ascent', 'crosstrek', 'atlas', 'tiguan', 'taos', 'cx-5', 'cx-50', 'cx-90'];

/* Body class ('truck' | 'suv' | 'car' | null): the body_style
   column is authoritative (populated on every row — "Truck Crew
   Cab", "SUV", "Sedan", "Pickup"...). The model-name classifier is
   only a fallback for a row with no body_style, and it matches
   whole tokens: the old substring match classified every
   "Titanium" trim as a Nissan Titan truck ('titan' inside
   'titanium'), which put a Fusion sedan in the Trucks filter
   (live tap-test, 2026-12-24). Mirrors bodyStyle() in
   site/src/main.js — keep the two in sync. */
function bodyClassFromColumn(vehicle) {
  const b = (vehicle.body_style || '').trim().toLowerCase();
  if (!b) return null;
  if (b.includes('truck') || b === 'pickup') return 'truck';
  if (b === 'suv' || b === 'sport utility' || b === 'cuv' || b === 'crossovers' || b === 'mpv') return 'suv';
  return 'car';
}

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

/* Super Duty determination — mirrors isSuperDuty() in
   site/src/main.js exactly (model + trim only; F-250/350/450/550
   in either feed spelling, or the words "super duty"). Used to
   seed the section pages' search text with the alias: titles say
   "F-350SD", so without these tokens a shopper typing "Super
   Duty" into a section page's search got 0 matches while the
   app search found the trucks (2026-12-25 micro-fix). */
function isSuperDuty(v) {
  const hay = `${(v.model || '').toLowerCase()} ${(v.trim || '').toLowerCase()}`;
  return hay.includes('super duty') || /f-(250|350|450|550)/.test(hay);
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

/* Window sticker (Monroney) PDF on the manufacturer's own sticker
   service, keyed by VIN — NEW vehicles only (Jeremy, 2026-12-23).
   Ford serves every Ford VIN from FordDirect; Chrysler/Dodge/Jeep/
   Ram from Chrysler's hostd service. Both URL patterns verified
   live 2026-12-23 against 9 real inventory VINs (incl. an in-transit
   unit): HTTP 200 + application/pdf on every sample. A new unit of
   any other make gets no button (no verified endpoint). */
function stickerUrl(v) {
  if ((v.condition || '').toLowerCase() !== 'new') return null;
  const vin = String(v.vin || '').trim();
  if (!vin) return null;
  const make = (v.make || '').trim().toLowerCase();
  if (make === 'ford') return `https://www.windowsticker.forddirect.com/windowsticker.pdf?vin=${encodeURIComponent(vin)}`;
  if (CDJR_MAKES.includes(make)) return `https://www.chrysler.com/hostd/windowsticker/getWindowStickerPdf.do?vin=${encodeURIComponent(vin)}`;
  return null;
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

/* Similar vehicles (re-ranked 2026-12-24, round-2 audit find: a
   $6,844 Freestyle was "similar to" an $87,034 Lightning and an
   $83,208 F-350, because the old score only counted make/model and
   then sorted by price DESC). A similar vehicle is first of all a
   similar BUDGET: rank by (1) price proximity to the subject —
   closest absolute difference first, unpriced vehicles last;
   (2) same body class; (3) same model, then same make; (4) same
   effective condition. Candidates stay inside the subject's bucket
   (the existing pool), so condition ties are rare but ranked.
   Second pass (2026-12-25): the rank is now one score — price
   difference stays primary, a different body class adds a flat
   $2,000 penalty, and mileage difference adds $0.03 per mile —
   so a $12,629 F-350SD stops returning same-price crossovers and a
   low-mile Maverick stops returning a 146k-mile Ram, while the
   $6,844 Freestyle keeps its $7,999–$8,629 list (verified against
   live data). Family and condition remain as tiebreakers.
   Mirrors similarVehicles() in site/src/main.js — keep in sync. */
const SIMILAR_BODY_PENALTY = 2000;
const SIMILAR_MILE_PENALTY = 0.03;
function similarVehicles(v, all) {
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
  return all
    .filter(x => x !== v && bucketOf(x) === bucket && vehicleKey(x))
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
   site/src/main.js — keep in sync. */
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

/* Title dedupe (2026-12-24): the feed sometimes repeats a word
   back-to-back in the composed title — model "Ranger" + trim
   "Ranger 4X4 C/C" rendered "2027 Ford Ranger Ranger 4X4 C/C", and
   "ProMaster Promaster" carried both casings of the same word.
   Collapse immediately-repeated word tokens (case-insensitive);
   non-adjacent repeats and everything else pass through untouched.
   Mirrors dedupeTitle() in site/src/main.js — keep in sync. */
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

/* Vehicles whose displayed title the dedupe actually changed —
   counted once per vehicle (vehicleTitle runs several times per
   page) and logged by main() so the fix's reach is on the record. */
const dedupedTitleKeys = new Set();

const UPDATED_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function formatUpdatedLabel(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${UPDATED_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function vehicleTitle(v) {
  const raw = decodeEntities(`${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}`.trim());
  const clean = dedupeTitle(raw);
  if (clean !== raw) {
    const k = vehicleKey(v);
    if (k) dedupedTitleKeys.add(k);
  }
  return clean;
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
        <a href="/blog/qa/">Ask the Salesman</a>
        <a href="/trade">What's my trade worth?</a>
        <a href="sms:${PHONE_DIGITS}">Text Jeremy</a>
      </nav>
      <div class="header-socials">
        <a href="https://www.facebook.com/TheNWACarGuy" target="_blank" rel="noopener">Facebook</a>
        <a href="https://www.instagram.com/nwacarguy/" target="_blank" rel="noopener">Instagram</a>
        <a href="https://www.youtube.com/@NwaCarGuy" target="_blank" rel="noopener">YouTube</a>
      </div>
      <a class="call-btn" href="tel:${PHONE_DIGITS}">${PHONE}</a>
      <a class="menu-btn" href="#" data-track-event="menu_open" aria-expanded="false">Menu</a>
    </div>
  </header>
  <nav class="mobile-menu" aria-label="Site menu">
    <a href="/#/inventory">Inventory</a>
    <a href="/#/reviews">Reviews</a>
    <a href="/blog/">Blog</a>
    <a href="/blog/qa/">Ask the Salesman</a>
    <a href="/trade">What's my trade worth?</a>
    <a href="/happy-customers/">Happy Customers</a>
    <a href="sms:${PHONE_DIGITS}">Text Jeremy</a>
    <a href="tel:${PHONE_DIGITS}">Call ${PHONE}</a>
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

/* Mobile menu toggle for the static pages (the SPA carries the same
   logic as a delegated listener in main.js): the Menu button toggles
   the panel under the header; tapping any link inside closes it. The
   button carries data-track-event="menu_open", which each page's
   tracking script records. */
function menuToggleScript() {
  return `<script>
  document.addEventListener('click', function (event) {
    try {
      var target = event.target;
      if (!target || !target.closest) return;
      var btn = target.closest('.menu-btn');
      if (btn) {
        event.preventDefault();
        var menu = document.querySelector('.mobile-menu');
        if (menu) {
          var open = menu.classList.toggle('open');
          btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        return;
      }
      if (target.closest('.mobile-menu a')) {
        var openMenu = document.querySelector('.mobile-menu');
        if (openMenu) openMenu.classList.remove('open');
        var openBtn = document.querySelector('.menu-btn');
        if (openBtn) openBtn.setAttribute('aria-expanded', 'false');
      }
    } catch (e) { /* Menu behavior must never break the tap itself. */ }
  });
  </script>`;
}

/* Inline analytics, mirroring public/trade.html: anonymous session
   id in sessionStorage, fire-and-forget POST to site_events. This
   vehicle's fields are baked in; the page value is its static path.
   Fires one vehicle_view on load (the SPA does the same when its
   detail page renders) plus call_click / text_click for tel:/sms:
   taps, and any anchor carrying data-track-event fires that event
   type instead (the window-sticker link fires sticker_view).
   Best-effort only — every failure is swallowed. */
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
    document.addEventListener('nwa-tour-start', function () { trackEvent('tour_start'); });
    document.addEventListener('click', function (event) {
      try {
        var target = event.target;
        if (!target || !target.closest) return;
        var tagged = target.closest('a[data-track-event]');
        if (tagged) { trackEvent(tagged.getAttribute('data-track-event')); return; }
        var anchor = target.closest('a[href^="tel:"], a[href^="sms:"]');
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
  const sticker = stickerUrl(v);
  const rows = specRows(v);
  const feats = featureList(v);
  const similar = similarVehicles(v, all);
  const metaBits = [
    (v.condition || '').toUpperCase(),
    v.mileage ? milesFmt(v.mileage) : '',
    v.stock_number ? `Stock #${v.stock_number}` : '',
    v.store || ''
  ].filter(Boolean).join(' &bull; ');
  const stockTag = `stock ${v.stock_number || key}`;
  const smsBody = encodeURIComponent(`Hi Jeremy, I'm looking at the ${title} (${stockTag}) on nwacarguy.com`);
  const availBody = encodeURIComponent(`Hi Jeremy, is the ${title} (${stockTag}) still available?`);
  const walkBody = encodeURIComponent(`Hi Jeremy, could you shoot a quick walkaround video of the ${title} (${stockTag}) and text it to me?`);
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
    ...(v.stock_number ? { sku: decodeEntities(v.stock_number) } : {}),
    ...((v.body_style || derivedBodyLabel(v)) ? { bodyType: decodeEntities(v.body_style || derivedBodyLabel(v)) } : {}),
    ...(v.vin ? { vehicleIdentificationNumber: v.vin } : {}),
    ...(v.mileage != null && v.mileage !== '' ? { mileageFromOdometer: { '@type': 'QuantitativeValue', value: Number(v.mileage), unitCode: 'SMI' } } : {}),
    ...(v.exterior_color ? { color: decodeEntities(v.exterior_color) } : {}),
    ...(v.interior_color ? { vehicleInteriorColor: decodeEntities(v.interior_color) } : {}),
    ...(v.transmission ? { vehicleTransmission: decodeEntities(v.transmission) } : {}),
    ...(v.drivetrain ? { driveWheelConfiguration: decodeEntities(v.drivetrain) } : {}),
    ...(photos.length ? { image: photos } : {}),
    offers: offer
  };

  /* Payment estimator block (vehicle pages only, client-side only —
     no input is sent or stored anywhere). The APR comes from the
     visitor's credit range via the Experian average table above;
     the site never supplies its own rate. Framed as an estimate in
     every label, per Jeremy's condition. */
  const estIsUsed = bucket === 'used';
  const estRealBody = encodeURIComponent(`Hi Jeremy, I ran the payment estimator on the ${title} (${stockTag}) — can you give me the real number on it?`);
  const estTierOptions = ESTIMATOR_TIERS.map(t => {
    const apr = estIsUsed ? t.usedApr : t.newApr;
    return `<option value="${t.id}" data-apr="${apr}"${t.id === 'average' ? ' selected' : ''}>${t.label} (${t.range})</option>`;
  }).join('');
  const estDefaultTier = ESTIMATOR_TIERS.find(t => t.id === 'average');
  const estDefaultApr = estIsUsed ? estDefaultTier.usedApr : estDefaultTier.newApr;
  const estimator = `
    <section class="estimator" id="estimator">
      <h2>Estimate your payment</h2>
      <p class="est-intro">Run your own numbers on this vehicle. Everything you type stays on this page — nothing is sent or saved anywhere.</p>
      <div class="est-grid">
        <label class="est-field">Vehicle price
          <input id="est-price" type="number" inputmode="decimal" min="0" step="any" value="${price != null ? price : ''}" placeholder="Enter price" />
        </label>
        <label class="est-field">Cash down
          <input id="est-down" type="number" inputmode="decimal" min="0" step="any" value="0" />
        </label>
        <label class="est-field">Trade-in value
          <input id="est-trade" type="number" inputmode="decimal" min="0" step="any" value="0" />
        </label>
        <label class="est-field">Payoff on your trade (what you still owe)
          <input id="est-payoff" type="number" inputmode="decimal" min="0" step="any" value="0" />
        </label>
        <label class="est-field">Your credit range
          <select id="est-tier">${estTierOptions}</select>
        </label>
        <div class="est-field est-ratebox">Average rate for this range
          <div class="est-rate"><b id="est-rate-val">${estDefaultApr.toFixed(2)}%</b> APR</div>
        </div>
        <label class="est-field">Your own rate (if your bank or credit union pre-approved you)
          <input id="est-apr" type="number" inputmode="decimal" min="0" max="30" step="0.01" placeholder="APR % — overrides the range" />
        </label>
        <label class="est-field">Loan term
          <select id="est-term">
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
        <div class="est-amount" id="est-amount">$&mdash;</div>
        <div class="est-financed" id="est-financed"></div>
        <div class="est-totals" id="est-totals"></div>
      </div>
      <p class="est-disclaimer">This is an estimate built from the numbers you put in — not a quote and not an offer. Your real payment depends on credit approval, taxes and fees, and what your trade is actually worth. I don't mark up interest rates, and I'll give you the real number in writing before you ever come in.</p>
      <a class="btn-amber" href="sms:${PHONE_DIGITS}?body=${estRealBody}">Text Jeremy for the real number</a>
      <p class="est-source">Rates are national averages by credit range for ${estIsUsed ? 'used' : 'new'}-car loans — ${ESTIMATOR_SOURCE}. Averages are not an offer of credit; your actual rate comes from the lender.</p>
    </section>
    <script>
    (function () {
      var priceEl = document.getElementById('est-price');
      if (!priceEl) return;
      var downEl = document.getElementById('est-down');
      var tradeEl = document.getElementById('est-trade');
      var payoffEl = document.getElementById('est-payoff');
      var tierEl = document.getElementById('est-tier');
      var termEl = document.getElementById('est-term');
      var aprEl = document.getElementById('est-apr');
      var rateVal = document.getElementById('est-rate-val');
      var amtEl = document.getElementById('est-amount');
      var finEl = document.getElementById('est-financed');
      var totEl = document.getElementById('est-totals');
      function num(el) { var v = parseFloat(el.value); return (isFinite(v) && v > 0) ? v : 0; }
      function fmt(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
      function calc() {
        var opt = tierEl.options[tierEl.selectedIndex];
        var customApr = parseFloat(aprEl.value);
        var hasCustom = isFinite(customApr) && customApr >= 0 && aprEl.value.trim() !== '';
        var apr = hasCustom ? customApr : (parseFloat(opt.getAttribute('data-apr')) || 0);
        rateVal.textContent = apr.toFixed(2) + '%';
        var price = num(priceEl);
        var financed = price - num(downEl) - (num(tradeEl) - num(payoffEl));
        var n = parseInt(termEl.value, 10) || 60;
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
        var r = apr / 100 / 12;
        var m = r > 0 ? financed * r / (1 - Math.pow(1 + r, -n)) : financed / n;
        var total = m * n;
        var interest = Math.max(0, total - financed);
        amtEl.textContent = fmt(m) + '/mo';
        finEl.textContent = 'Estimated amount financed: ' + fmt(financed) + ' over ' + n + ' months at ' + apr.toFixed(2) + '% APR' + (hasCustom ? ' (the rate you entered).' : ' (the average for this credit range).');
        totEl.textContent = 'Total interest ' + fmt(interest) + ' — total repaid ' + fmt(total) + ' over the ' + n + '-month term.';
      }
      [priceEl, downEl, tradeEl, payoffEl, tierEl, termEl, aprEl].forEach(function (el) {
        el.addEventListener('input', calc);
        el.addEventListener('change', calc);
      });
      calc();
    })();
    </script>`;

  /* Virtual Walkaround (UX preview, 2026-12-22): a step-through
     player over the vehicle's EXISTING gallery photos — same URLs,
     no new assets. Ordering is rule-based only: the gallery's own
     feed sequence, untouched. Captions are conservative — the first
     photo is the feed's front 3/4 hero shot and the second is
     another exterior angle on this feed, so those two get stage
     labels; every other photo gets a neutral "Photo i of N" rather
     than a guessed label. Galleries under 6 photos get NO tour
     block (the static gallery already shows everything; a 3-photo
     "tour" would be a slideshow of the same thumbs). Vanilla JS,
     client-side only. */
  const WA_MIN_PHOTOS = 6;
  const walkaround = photos.length >= WA_MIN_PHOTOS ? `
    <section class="walkaround" id="walkaround">
      <h2>Virtual Walkaround</h2>
      <p class="wa-intro">Take the tour — every photo of this vehicle, in the order the gallery runs. Press play and let it walk you around, or tap the photo: right side for the next one, left side to go back.</p>
      <div class="wa-stage" id="wa-stage" tabindex="0" role="button" aria-label="Virtual walkaround viewer. Activate the Next and Back buttons, tap the photo, or use the arrow keys to move through the photos.">
        <img id="wa-img" src="${esc(photos[0])}" alt="${esc(title)} — walkaround photo 1 of ${photos.length}" />
        <div class="wa-caption" id="wa-caption"></div>
        <div class="wa-progress"><span id="wa-bar"></span></div>
      </div>
      <div class="wa-controls">
        <button type="button" class="btn-ghost" id="wa-prev">&larr; Back</button>
        <button type="button" class="btn-amber" id="wa-play">Play</button>
        <button type="button" class="btn-ghost" id="wa-next">Next &rarr;</button>
      </div>
    </section>
    <script>
    (function () {
      var stage = document.getElementById('wa-stage');
      if (!stage) return;
      var PHOTOS = ${JSON.stringify(photos)};
      var LABELS = ${JSON.stringify(photos.map((_, i) => i === 0 ? 'Front 3/4 view' : i === 1 ? 'Exterior view' : ''))};
      var img = document.getElementById('wa-img');
      var cap = document.getElementById('wa-caption');
      var bar = document.getElementById('wa-bar');
      var playBtn = document.getElementById('wa-play');
      var idx = 0, timer = null, started = false;
      var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      function caption(i) {
        var base = 'Photo ' + (i + 1) + ' of ' + PHOTOS.length;
        return LABELS[i] ? LABELS[i] + ' · ' + base : base;
      }
      function show(i, animate) {
        idx = (i + PHOTOS.length) % PHOTOS.length;
        img.style.opacity = '0';
        setTimeout(function () {
          img.src = PHOTOS[idx];
          img.alt = ${JSON.stringify(`${title} — walkaround photo `)} + (idx + 1) + ' of ' + PHOTOS.length;
          img.classList.remove('wa-kb-a', 'wa-kb-b');
          if (animate && !reduceMotion) {
            void img.offsetWidth;
            img.classList.add(idx % 2 ? 'wa-kb-b' : 'wa-kb-a');
          }
          img.style.opacity = '1';
        }, animate ? 160 : 0);
        cap.textContent = caption(idx);
        bar.style.width = ((idx + 1) / PHOTOS.length * 100) + '%';
        var next = new Image();
        next.src = PHOTOS[(idx + 1) % PHOTOS.length];
      }
      function start() {
        if (timer) return;
        timer = setInterval(function () { show(idx + 1, true); }, 3500);
        playBtn.textContent = 'Pause';
        if (!started) {
          started = true;
          try { document.dispatchEvent(new Event('nwa-tour-start')); } catch (e) {}
        }
      }
      function stop() {
        if (timer) { clearInterval(timer); timer = null; }
        playBtn.textContent = 'Play';
      }
      playBtn.addEventListener('click', function () { timer ? stop() : start(); });
      document.getElementById('wa-next').addEventListener('click', function () { stop(); show(idx + 1, true); });
      document.getElementById('wa-prev').addEventListener('click', function () { stop(); show(idx - 1, true); });
      stage.addEventListener('click', function (event) {
        var rect = stage.getBoundingClientRect();
        var x = (event.clientX - rect.left) / rect.width;
        stop();
        show(idx + (x < 0.5 ? -1 : 1), true);
      });
      stage.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowRight') { stop(); show(idx + 1, true); }
        if (event.key === 'ArrowLeft') { stop(); show(idx - 1, true); }
      });
      document.addEventListener('visibilitychange', function () { if (document.hidden) stop(); });
      show(0, false);
      if (!reduceMotion && 'IntersectionObserver' in window) {
        var seen = false;
        var io = new IntersectionObserver(function (entries) {
          if (!seen && entries[0].isIntersecting) { seen = true; start(); io.disconnect(); }
        }, { threshold: 0.35 });
        io.observe(stage);
      }
    })();
    </script>` : '';

  /* Out-the-door text capture (2026-12-25): ONE mobile-number field
     and nothing else — no name, no email. The Worker route records
     a lead and texts JEREMY; he texts the shopper personally, so
     the shopper gets no automated text. Same block lives in the SPA
     vehicle view (site/src/main.js) — keep the copy in sync. */
  const captureBlock = `
    <section class="otd">
      <h2>Want the out-the-door number in writing?</h2>
      <form class="otd-form" novalidate>
        <label class="otd-label">Your mobile number
          <input class="otd-phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(479) 555-0123" required />
        </label>
        <button class="btn-amber" type="submit">Text it to me</button>
      </form>
      <p class="otd-disclosure">I'll text you the number for this vehicle myself. No lists, no robocalls — a text from me.</p>
      <p class="otd-msg" role="status"></p>
    </section>
    <script>
    (function () {
      var form = document.querySelector('.otd-form');
      if (!form) return;
      var input = form.querySelector('.otd-phone');
      var msg = document.querySelector('.otd-msg');
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var digits = (input.value || '').replace(/\\D/g, '');
        if (digits.length === 11 && digits.charAt(0) === '1') digits = digits.slice(1);
        if (digits.length !== 10) { msg.textContent = "That number doesn't look complete — check it and try again."; return; }
        var btn = form.querySelector('button');
        btn.disabled = true;
        msg.textContent = 'Sending...';
        fetch('https://nwa-inventory-importer.jeremyphillips31.workers.dev/text-me-the-number', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ phone: digits, stock_or_key: ${JSON.stringify(key)}, page: location.href })
        }).then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; });
        }).then(function (res) {
          if (res.ok && res.j && res.j.ok) {
            form.style.display = 'none';
            msg.textContent = "Got it — I'll text you the number myself. — Jeremy";
          } else {
            btn.disabled = false;
            msg.textContent = (res.j && res.j.error) ? res.j.error : 'Something went wrong — text me at ${PHONE} and I will send it myself.';
          }
        }).catch(function () {
          btn.disabled = false;
          msg.textContent = 'Something went wrong — text me at ${PHONE} and I will send it myself.';
        });
      });
    })();
    </script>`;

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
      .intent-row .btn-ghost { text-decoration: none; }
      /* Payment estimator (vehicle pages only): a quiet card under the
         vehicle section — same border/radius language as the rest of
         the page. All math runs in the inline script; nothing leaves
         the page. */
      .estimator { margin-top: 28px; border: 1px solid var(--line); border-radius: var(--radius, 12px); padding: 22px; background: var(--bg-soft); }
      .estimator h2 { margin: 0 0 6px; font-size: 22px; }
      .est-intro { margin: 0 0 16px; color: var(--muted); font-size: 14.5px; line-height: 1.5; }
      .est-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; }
      .est-field { display: flex; flex-direction: column; gap: 6px; font-size: 13.5px; font-weight: 700; color: var(--ink-soft); }
      .est-field input, .est-field select { font: inherit; font-weight: 600; padding: 11px 12px; border: 1px solid var(--line); border-radius: 9px; background: #fff; color: var(--ink); width: 100%; }
      .est-rate { font-size: 19px; font-weight: 800; color: var(--ink); padding: 8px 0 2px; }
      .est-out { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 14px; }
      .est-out-label { font-size: 13px; font-weight: 700; letter-spacing: .4px; text-transform: uppercase; color: var(--muted); }
      .est-amount { font-size: 34px; font-weight: 800; line-height: 1.15; }
      .est-financed { color: var(--muted); font-size: 14px; margin-top: 2px; }
      .est-totals { color: var(--muted); font-size: 14px; margin-top: 4px; }
      /* Out-the-door text capture: compact card, one field. */
      .otd { margin-top: 28px; border: 1px solid var(--line); border-radius: var(--radius, 12px); padding: 22px; background: var(--bg-soft); }
      .otd h2 { margin: 0 0 12px; font-size: 22px; }
      .otd-form { display: flex; gap: 12px; align-items: end; flex-wrap: wrap; }
      .otd-label { display: flex; flex-direction: column; gap: 6px; font-size: 13.5px; font-weight: 700; color: var(--ink-soft); flex: 1; min-width: 220px; }
      .otd-phone { font: inherit; font-weight: 600; padding: 11px 12px; border: 1px solid var(--line); border-radius: 9px; background: #fff; color: var(--ink); width: 100%; }
      .otd-disclosure { margin: 12px 0 0; color: var(--muted); font-size: 14px; line-height: 1.5; }
      .otd-msg { margin: 10px 0 0; font-size: 14.5px; font-weight: 700; }
      .est-disclaimer { font-size: 14.5px; line-height: 1.55; margin: 16px 0 14px; }
      .est-source { font-size: 12px; color: var(--muted); line-height: 1.5; margin: 14px 0 0; }
      @media (max-width: 640px) { .est-grid { grid-template-columns: 1fr; } }
      /* Virtual Walkaround player: 4:3 stage (matches the gallery's
         framing), Ken Burns drift on the photo while it sits, a
         caption chip and a thin progress bar. Motion is disabled
         for visitors who prefer reduced motion (CSS + the script
         also skips autoplay there). */
      .walkaround { margin-top: 28px; }
      .walkaround h2 { margin: 0 0 6px; font-size: 22px; }
      .wa-intro { margin: 0 0 14px; color: var(--muted); font-size: 14.5px; line-height: 1.5; }
      .wa-stage { position: relative; aspect-ratio: 4 / 3; overflow: hidden; border-radius: var(--radius, 14px); background: var(--bg-soft); cursor: pointer; }
      .wa-stage:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }
      .wa-stage img { width: 100%; height: 100%; object-fit: cover; display: block; transition: opacity .16s ease; }
      .wa-stage img.wa-kb-a { animation: wa-kb-a 6s ease-out forwards; }
      .wa-stage img.wa-kb-b { animation: wa-kb-b 6s ease-out forwards; }
      @keyframes wa-kb-a { from { transform: scale(1) translate(0, 0); } to { transform: scale(1.12) translate(-1.5%, -1.5%); } }
      @keyframes wa-kb-b { from { transform: scale(1.12) translate(1.5%, 1%); } to { transform: scale(1) translate(0, 0); } }
      @media (prefers-reduced-motion: reduce) { .wa-stage img { animation: none !important; } }
      .wa-caption { position: absolute; left: 12px; bottom: 14px; background: rgba(20, 22, 26, .82); color: #fff; font-size: 13px; font-weight: 700; padding: 6px 12px; border-radius: 999px; pointer-events: none; }
      .wa-progress { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(255, 255, 255, .25); }
      .wa-progress span { display: block; height: 100%; width: 0; background: var(--gold); transition: width .3s ease; }
      .wa-controls { display: flex; gap: 10px; margin-top: 12px; flex-wrap: wrap; }
      .wa-controls .btn-amber, .wa-controls .btn-ghost { flex: 1; text-align: center; }
      /* Sticky mobile action bar (UX preview, 2026-12-22): fixed to the
         bottom of the screen on phones only — desktop keeps the header
         call button and the intent row, so the bar is display:none
         above 860px. Both buttons are plain sms: links, so the page's
         existing delegated click tracker records them as text_click
         with this vehicle's fields, same as every other CTA. */
      .sticky-cta { display: none; }
      @media (max-width: 860px) {
        .sticky-cta { display: flex; position: fixed; left: 0; right: 0; bottom: 0; z-index: 60; gap: 10px; padding: 10px 12px calc(10px + env(safe-area-inset-bottom)); background: rgba(20, 22, 26, .97); box-shadow: 0 -2px 14px rgba(0, 0, 0, .25); }
        .sticky-btn { flex: 1; text-align: center; padding: 13px 8px; border-radius: 999px; font-weight: 700; font-size: 15px; text-decoration: none; }
        .sticky-text { background: var(--gold); color: #fff; }
        .sticky-avail { background: #fff; color: var(--ink); }
        body { padding-bottom: 78px; }
      }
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
        <div class="detail-ctas intent-row">
          <a class="btn-amber" href="sms:${PHONE_DIGITS}?body=${availBody}">Check Availability</a>
          <a class="btn-dark" href="sms:${PHONE_DIGITS}?body=${walkBody}">Request a Walkaround Video</a>
          <a class="btn-dark" href="/trade">Value My Trade</a>
          ${sticker ? `<a class="btn-dark" href="${sticker}" target="_blank" rel="noopener" data-track-event="sticker_view">View window sticker</a>` : ''}
          <a class="btn-dark" href="https://m.me/jeremy.phillips.750" target="_blank" rel="noopener" data-track-event="messenger_click">Message me on Facebook</a>
          <a class="btn-ghost" href="tel:${PHONE_DIGITS}">Call ${PHONE}</a>
        </div>
        ${rows.length ? `<div class="spec-grid">${rows.map(([label, val]) => `<div class="spec"><b>${esc(label)}</b><span>${esc(val)}</span></div>`).join('')}</div>` : ''}
        <p class="static-note">Shopping on the live site? <a href="/#/vehicle/${encodeURIComponent(appKey(v) || key)}">Open this vehicle in the full NWA Car Guy inventory</a> — or <a href="/#/inventory">browse everything on the ground</a>.</p>
      </div>
    </section>
    ${captureBlock}
    ${walkaround}
    ${estimator}
    ${feats.length ? `
    <section class="features-block">
      <h2>Features &amp; equipment</h2>
      <ul class="features-list">
        ${feats.map(ft => `<li>${esc(decodeEntities(ft))}</li>`).join('')}
      </ul>
    </section>` : ''}
    ${similar.length ? `
    <h2 class="section">${similarHeading(v, similar)}</h2>
    <section class="grid">${similarCards}</section>` : ''}
  </div>
  ${footerHTML()}
  <div class="sticky-cta">
    <a class="sticky-btn sticky-text" href="sms:${PHONE_DIGITS}?body=${smsBody}">Text Jeremy</a>
    <a class="sticky-btn sticky-avail" href="sms:${PHONE_DIGITS}?body=${availBody}">Check Availability</a>
  </div>
  ${trackingScript(v, pagePath, supabaseUrl, anonKey)}
  ${menuToggleScript()}
  <script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "${BEACON_TOKEN}"}'></script>
  </body>
</html>
`;
}

/* ------------------------------------------------- section indexes */
/* Section index pages (added 2026-12-20): one listing page per
   bucket at the bucket root — /ford/, /cdjr/, /used/ — generated in
   the same run as the vehicle pages from the same fetch, so the
   6-hourly rebuild keeps them in sync with inventory. Each card
   mirrors the vehicle pages' "similar vehicles" card markup and
   links to the vehicle's own static page. NOTE: these pages carry
   NO dealer name or street address — nwacarguy is Jeremy's personal
   brand; contact is phone + the site itself only. (The vehicle
   pages' SELLER_JSONLD block is deliberately NOT reused here.) */
const SECTION_DEFS = [
  {
    bucket: 'newford',
    path: '/ford/',
    heading: 'New Ford',
    title: 'New Ford Vehicles for Sale in Northwest Arkansas | NWA Car Guy',
    description: 'New Ford trucks and SUVs for sale in Northwest Arkansas — F-150, Super Duty, Bronco, Explorer and more, with the real online price wherever it is posted. Call or text Jeremy at 479-409-7545.',
    intro: 'Every new Ford on the ground at the Lewis stores I sell from, with the real online price wherever it\'s posted — and where it isn\'t, call or text me and I\'ll give it to you straight. Tap a vehicle for photos, specs and details — or call or text me and I\'ll have it pulled up and ready.'
  },
  {
    bucket: 'newcdjr',
    path: '/cdjr/',
    heading: 'New Chrysler, Dodge, Jeep & Ram',
    title: 'New Ram, Jeep, Dodge & Chrysler Vehicles for Sale in Northwest Arkansas | NWA Car Guy',
    description: 'New Ram trucks, Jeeps, Dodges and Chryslers for sale in Northwest Arkansas, with the real online price wherever it is posted. Call or text Jeremy at 479-409-7545.',
    intro: 'Every new Ram, Jeep, Dodge and Chrysler on the ground at the Lewis stores I sell from, with the real online price wherever it\'s posted — and where it isn\'t, call or text me and I\'ll give it to you straight. Tap a vehicle for photos, specs and details — or call or text me and I\'ll have it pulled up and ready.'
  },
  {
    bucket: 'used',
    path: '/used/',
    heading: 'Used Vehicles',
    title: 'Used Cars, Trucks & SUVs for Sale in Northwest Arkansas | NWA Car Guy',
    description: 'Used cars, trucks and SUVs for sale in Northwest Arkansas, with the real online price and mileage wherever they are posted. Call or text Jeremy at 479-409-7545.',
    intro: 'Every used car, truck and SUV on the ground at the Lewis stores I sell from, with the real online price and the mileage wherever they\'re posted — and where they aren\'t, call or text me and I\'ll give it to you straight. Tap a vehicle for photos, specs and details — or call or text me and I\'ll have it pulled up and ready.'
  }
];

/* Click tracking for section pages: same site_events shape as the
   vehicle pages, but no vehicle_view (nothing to view yet) and null
   vehicle fields — call/text taps record the section path only. */
function sectionTrackingScript(pagePath, supabaseUrl, anonKey) {
  return `<script>
  (function () {
    var SUPABASE_URL = ${JSON.stringify(supabaseUrl)};
    var SUPABASE_ANON_KEY = ${JSON.stringify(anonKey)};
    var PAGE = ${JSON.stringify(pagePath)};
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
            stock_number: null,
            vin: null,
            vehicle_title: null,
            page: PAGE,
            referrer: document.referrer || null,
            session_id: analyticsSessionId()
          }),
          keepalive: true
        }).catch(function () {});
      } catch (e) { /* Tracking is best-effort only. */ }
    }
    document.addEventListener('click', function (event) {
      try {
        var target = event.target;
        if (!target || !target.closest) return;
        var tagged = target.closest('a[data-track-event]');
        if (tagged) { trackEvent(tagged.getAttribute('data-track-event')); return; }
        var anchor = target.closest('a[href^="tel:"], a[href^="sms:"]');
        if (!anchor) return;
        var href = anchor.getAttribute('href') || '';
        trackEvent(href.indexOf('tel:') === 0 ? 'call_click' : 'text_click');
      } catch (e) { /* A tracking failure must never interfere with the tap itself. */ }
    });
  })();
  </script>`;
}

/* "Best first" — the section pages' default order (2026-12-24
   audit fix: price-ascending opened /used/ with a 2005 Freestyle
   and 284,000-mile trucks). Vehicles with photos first, then
   newer model years, then lower mileage, then lower price.
   Missing values always sort last within their key. The filter
   bar's "Best first" option restores exactly this order. */
function bestFirstCompare(a, b) {
  const pa = usablePhotos(a).length ? 0 : 1;
  const pb = usablePhotos(b).length ? 0 : 1;
  if (pa !== pb) return pa - pb;
  const ya = Number(a.year || 0);
  const yb = Number(b.year || 0);
  if (yb !== ya) return yb - ya;
  const ma = a.mileage == null ? Infinity : Number(a.mileage);
  const mb = b.mileage == null ? Infinity : Number(b.mileage);
  if (ma !== mb) return ma - mb;
  const pra = effPrice(a);
  const prb = effPrice(b);
  return (pra == null ? Infinity : pra) - (prb == null ? Infinity : prb);
}

function sectionCard(v) {
  const title = vehicleTitle(v);
  const photos = usablePhotos(v);
  const href = staticPath(v);
  const meta = [
    (v.condition || '').toUpperCase(),
    v.mileage ? milesFmt(v.mileage) : '',
    v.stock_number ? `Stock #${v.stock_number}` : ''
  ].filter(Boolean).join(' &bull; ');
  const price = effPrice(v);
  /* data-* attributes power the section filter bar (see
     sectionFilterScript): the bar filters and sorts the rendered
     cards in place. Every card stays in the HTML regardless — SEO
     and no-JS visitors see the full list. */
  return `
    <article class="card" data-price="${price == null ? '' : price}" data-miles="${v.mileage == null ? '' : Number(v.mileage)}" data-year="${v.year == null ? '' : Number(v.year)}" data-body="${bodyStyle(v) || ''}" data-make="${esc((v.make || '').toLowerCase())}" data-text="${esc(`${title} ${v.stock_number || ''}${isSuperDuty(v) ? ' super duty superduty' : ''}`.toLowerCase())}">
      <a class="card-photo" href="${href}">${photos.length ? `<img src="${esc(photos[0])}" alt="${esc(title)}" loading="lazy" />` : photoFallbackHTML('card-fallback')}</a>
      <div class="body">
        <h3><a class="card-title" href="${href}">${esc(title)}</a></h3>
        <div class="meta">${meta}</div>
        <div class="price">${priceLabel(v)}</div>
        <p class="guarantee">${guarantee(v)}</p>
        <a class="details-link" href="${href}">See photos &amp; details</a>
      </div>
    </article>`;
}

/* Section filter bar (2026-12-24 audit fix: the static section
   pages had NO search, filter or sort at all). Vanilla JS over the
   cards' data-* attributes: text search, body style, max price,
   max mileage, five sorts, a live match count, and batch reveal
   (60 at a time, "Show more" for the rest; filtering resets the
   batch). Progressive enhancement only — with no JS, every card
   simply shows, exactly as before. */
function sectionFilterScript(total) {
  return `<script>
  (function () {
    var grid = document.getElementById('sf-grid');
    if (!grid) return;
    var cards = Array.prototype.slice.call(grid.querySelectorAll('article.card'));
    if (!cards.length) return;
    var q = document.getElementById('sf-q');
    var bodySel = document.getElementById('sf-body');
    var maxPriceSel = document.getElementById('sf-maxprice');
    var maxMilesSel = document.getElementById('sf-maxmiles');
    var sortSel = document.getElementById('sf-sort');
    var match = document.getElementById('sf-match');
    var more = document.getElementById('sf-more');
    var toggle = document.getElementById('sf-toggle');
    var region = document.getElementById('sf-region');
    var toggleCount = document.getElementById('sf-count');
    if (toggle && region) {
      toggle.addEventListener('click', function () {
        var open = region.classList.toggle('open');
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
    var BATCH = 60;
    var shown = BATCH;
    cards.forEach(function (c, i) { c.setAttribute('data-idx', String(i)); });
    function num(c, k) { var v = c.getAttribute('data-' + k); return (v === '' || v == null) ? null : Number(v); }
    function passes(c) {
      var query = (q.value || '').trim().toLowerCase();
      if (query && (c.getAttribute('data-text') || '').indexOf(query) === -1) return false;
      if (bodySel.value && c.getAttribute('data-body') !== bodySel.value) return false;
      if (maxPriceSel.value) { var p = num(c, 'price'); if (p == null || p > Number(maxPriceSel.value)) return false; }
      if (maxMilesSel.value) { var m = num(c, 'miles'); if (m == null || m > Number(maxMilesSel.value)) return false; }
      return true;
    }
    function compare(a, b) {
      var s = sortSel.value;
      if (s === 'best') return Number(a.getAttribute('data-idx')) - Number(b.getAttribute('data-idx'));
      var key = s === 'miles-asc' ? 'miles' : s === 'year-desc' ? 'year' : 'price';
      var ka = num(a, key);
      var kb = num(b, key);
      if (ka == null && kb == null) return Number(a.getAttribute('data-idx')) - Number(b.getAttribute('data-idx'));
      if (ka == null) return 1;
      if (kb == null) return -1;
      var d = (s === 'price-desc' || s === 'year-desc') ? kb - ka : ka - kb;
      return d || (Number(a.getAttribute('data-idx')) - Number(b.getAttribute('data-idx')));
    }
    function apply(reset) {
      if (reset) shown = BATCH;
      var vis = cards.filter(passes);
      var rest = cards.filter(function (c) { return vis.indexOf(c) === -1; });
      vis.sort(compare);
      vis.concat(rest).forEach(function (c) { grid.appendChild(c); });
      cards.forEach(function (c) { c.style.display = 'none'; });
      vis.slice(0, shown).forEach(function (c) { c.style.display = ''; });
      var filtering = vis.length !== ${total};
      match.hidden = !filtering;
      if (filtering) match.textContent = vis.length + ' of ${total} vehicles match';
      var remaining = vis.length - shown;
      more.hidden = remaining <= 0;
      if (remaining > 0) more.textContent = 'Show more vehicles (' + remaining + ' more)';
      if (toggleCount) {
        var active = 0;
        if ((q.value || '').trim()) active++;
        if (bodySel.value) active++;
        if (maxPriceSel.value) active++;
        if (maxMilesSel.value) active++;
        if (sortSel.value !== 'best') active++;
        toggleCount.textContent = active ? ' (' + active + ' on)' : '';
      }
    }
    q.addEventListener('input', function () { apply(true); });
    [bodySel, maxPriceSel, maxMilesSel, sortSel].forEach(function (el) { el.addEventListener('change', function () { apply(true); }); });
    more.addEventListener('click', function () { shown += BATCH; apply(false); });
    apply(true);
  })();
  </script>`;
}

function renderSectionPage(def, list, cssHref, supabaseUrl, anonKey, updatedLabel) {
  const canonical = `${ORIGIN}${def.path}`;
  const cards = list.length
    ? list.map(sectionCard).join('')
    : '<p class="empty">Nothing on the ground in this section right now — call or text me and I\'ll tell you what\'s coming in.</p>';
  const filterBar = list.length ? `
    <button class="sf-toggle" id="sf-toggle" type="button" aria-expanded="false" aria-controls="sf-region">Filters<span class="sf-count" id="sf-count"></span></button>
    <div class="sf-region" id="sf-region">
    <div class="sf-bar">
      <input id="sf-q" type="text" placeholder="Search these vehicles — &quot;F-150&quot;, &quot;Lariat&quot;, stock #..." aria-label="Search these vehicles" />
      <select id="sf-body" aria-label="Body style">
        <option value="">All body styles</option>
        <option value="truck">Trucks</option>
        <option value="suv">SUVs</option>
        <option value="car">Cars</option>
      </select>
      <select id="sf-maxprice" aria-label="Maximum price">
        <option value="">Any price</option>
        <option value="15000">Under $15,000</option>
        <option value="20000">Under $20,000</option>
        <option value="30000">Under $30,000</option>
        <option value="40000">Under $40,000</option>
        <option value="50000">Under $50,000</option>
        <option value="75000">Under $75,000</option>
        <option value="100000">Under $100,000</option>
      </select>
      <select id="sf-maxmiles" aria-label="Maximum mileage">
        <option value="">Any mileage</option>
        <option value="25000">Under 25,000 miles</option>
        <option value="50000">Under 50,000 miles</option>
        <option value="75000">Under 75,000 miles</option>
        <option value="100000">Under 100,000 miles</option>
        <option value="150000">Under 150,000 miles</option>
      </select>
      <select id="sf-sort" aria-label="Sort by">
        <option value="best">Best first</option>
        <option value="price-asc">Price: low to high</option>
        <option value="price-desc">Price: high to low</option>
        <option value="miles-asc">Mileage: low to high</option>
        <option value="year-desc">Year: newest first</option>
      </select>
    </div>
    <p class="sf-match" id="sf-match" hidden></p>
    </div>` : '';
  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: def.heading,
    url: canonical,
    numberOfItems: list.length,
    itemListElement: list.map((v, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      url: `${ORIGIN}${staticPath(v)}`,
      name: vehicleTitle(v)
    }))
  };
  const otherSections = SECTION_DEFS
    .filter(d => d.bucket !== def.bucket)
    .map(d => `<a href="${d.path}">${esc(d.heading)}</a>`)
    .join(' &middot; ');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${esc(def.title)}</title>
    <meta name="description" content="${esc(def.description)}" />
    <link rel="canonical" href="${canonical}" />
    <meta property="og:title" content="${esc(def.title)}" />
    <meta property="og:description" content="${esc(def.description)}" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${canonical}" />
    <script type="application/ld+json">
${JSON.stringify(jsonld, null, 2)}
    </script>
    <link rel="icon" type="image/svg+xml" href="/logo.svg" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Barlow:ital,wght@0,600;0,700;0,800;1,800&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="${cssHref}" />
    <style>
      .section-intro { max-width: 1080px; margin: 10px auto 0; padding: 0 20px; color: var(--muted); font-size: 15.5px; line-height: 1.55; }
      .section-cross { max-width: 1080px; margin: 14px auto 0; padding: 0 20px; font-size: 14.5px; color: var(--muted); }
      .section-cross a { color: var(--gold); font-weight: 700; text-decoration: none; }
      .section-cross a:hover { color: var(--gold-dark); text-decoration: underline; }
      /* Section filter bar: same control language as the live
         inventory page — a wrapping row of pill-shaped inputs. */
      .sf-bar { max-width: 1080px; margin: 18px auto 0; padding: 0 20px; display: flex; flex-wrap: wrap; gap: 10px; }
      .sf-bar input, .sf-bar select { font: inherit; font-size: 14.5px; font-weight: 600; color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 999px; padding: 10px 14px; }
      .sf-bar input { flex: 1 1 240px; }
      .sf-bar select { flex: 0 1 auto; }
      .sf-match { max-width: 1080px; margin: 12px auto 0; padding: 0 20px; font-size: 14.5px; font-weight: 700; color: var(--ink-soft); }
      .sf-more { display: block; margin: 22px auto 6px; font: inherit; font-size: 15px; font-weight: 700; color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 999px; padding: 12px 26px; cursor: pointer; }
      .sf-more:hover { border-color: var(--gold); color: var(--gold-dark); }
      /* The display:block above would otherwise override the hidden
         attribute (author CSS beats the UA's [hidden] rule), leaving
         the button visible with a stale count after filtering —
         found in live tap-testing 2026-12-24. */
      .sf-more[hidden] { display: none; }
      .inv-updated { max-width: 1080px; margin: 4px auto 0; padding: 0 20px; font-size: 13px; color: var(--muted); }
      /* Mobile filter collapse (round-2 audit: at phone width the
         filter bar pushed the first vehicle card below the fold).
         The toggle only exists at <=700px; on desktop the region is
         always open and the button never renders. */
      .sf-toggle { display: none; }
      @media (max-width: 700px) {
        .sf-toggle { display: block; max-width: none; width: calc(100% - 40px); margin: 16px 20px 0; font: inherit; font-size: 15px; font-weight: 700; color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 999px; padding: 11px 18px; cursor: pointer; text-align: left; }
        .sf-toggle .sf-count { color: var(--gold-dark); font-weight: 700; }
        .sf-region { display: none; }
        .sf-region.open { display: block; }
        .sf-bar { margin-top: 12px; }
      }
    </style>
  </head>
  <body>
  ${headerHTML()}
  <main>
    <h2 class="section">${esc(def.heading)}</h2>
    <p class="count-line">${list.length} vehicle${list.length === 1 ? '' : 's'} on the ground</p>
    ${updatedLabel ? `<p class="inv-updated">Inventory updated ${esc(updatedLabel)}</p>` : ''}
    <p class="section-intro">${esc(def.intro)}</p>
    ${filterBar}
    <section class="grid" id="sf-grid">${cards}
    </section>
    ${list.length ? '<button class="sf-more" id="sf-more" type="button" hidden>Show more vehicles</button>' : ''}
    <p class="section-cross">More to browse: ${otherSections} &middot; <a href="/#/inventory?bucket=${def.bucket}">Search the full live inventory</a> &middot; <a href="/trade">What\'s my trade worth?</a></p>
  </main>
  ${footerHTML()}
  ${sectionTrackingScript(def.path, supabaseUrl, anonKey)}
  ${menuToggleScript()}
  ${list.length ? sectionFilterScript(list.length) : ''}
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
  '/happy-customers/',
  '/blog/',
  '/blog/how-dealers-make-money/',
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
  /* Section index pages (/ford/, /cdjr/, /used/) — generated in the
     same run as the vehicle pages, listed the same way as BLOG_PATHS. */
  for (const def of SECTION_DEFS) {
    lines.push('  <url>', `    <loc>${ORIGIN}${def.path}</loc>`, '  </url>');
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

  // Data correction layer (see normalizeVehicle above): one pass
  // over the fetched rows before anything renders.
  let flips = 0;
  for (const v of vehicles) {
    const feedCond = (v.condition || '').toLowerCase();
    normalizeVehicle(v);
    if (feedCond === 'new' && v.condition === 'used') flips++;
  }
  if (flips) console.log(`[gen-vehicle-pages] Correction layer: ${flips} feed-"new" vehicles display as used (model year <= 2024 or mileage > 5,000).`);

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

  // Section index pages — one per bucket at the bucket root
  // (dist/<prefix>/index.html → /ford/, /cdjr/, /used/). Only
  // vehicles that got their own page are listed, so every card link
  // resolves. Written after the per-bucket rm above, in this run.
  const keyed = vehicles.filter(v => vehicleKey(v));
  // "Inventory updated" stamp: the freshest updated_at across the
  // whole fetched fleet, formatted for shoppers ("Dec 24, 2026").
  const freshest = vehicles.reduce((m, v) => (v.updated_at && String(v.updated_at) > m ? String(v.updated_at) : m), '');
  const updatedLabel = formatUpdatedLabel(freshest);
  for (const def of SECTION_DEFS) {
    const list = keyed.filter(v => bucketOf(v) === def.bucket).sort(bestFirstCompare);
    const dir = path.join(DIST, BUCKET_PREFIX[def.bucket]);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.html'), renderSectionPage(def, list, cssHref, supabaseUrl, anonKey, updatedLabel));
    console.log(`[gen-vehicle-pages] Section ${def.path}: ${list.length} vehicles listed.`);
  }
  if (dedupedTitleKeys.size) console.log(`[gen-vehicle-pages] Title dedupe: ${dedupedTitleKeys.size} vehicle titles had a repeated word collapsed.`);

  await fs.writeFile(path.join(DIST, 'sitemap.xml'), sitemapXML(entries));
  console.log(`[gen-vehicle-pages] Wrote ${written} vehicle pages and a sitemap with ${entries.length + 4 + BLOG_PATHS.length + SECTION_DEFS.length} URLs.`);
}

main().catch(e => {
  // Last-resort fail-soft: even an unexpected generator bug must not
  // fail the deploy. (The sitemap may be stale for one build; the
  // site itself still ships.)
  console.error(`[gen-vehicle-pages] ERROR: unexpected failure (${e && e.stack || e}) — deploy continues without regenerated pages.`);
  process.exit(0);
});
