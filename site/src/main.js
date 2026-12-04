import { createClient } from '@supabase/supabase-js';
import './styles.css';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseAnonKey);

const app = document.querySelector('#app');
const phone = '479-409-7545';
const smsHref = `sms:${phone.replace(/[^0-9]/g, '')}`;
const telHref = `tel:${phone.replace(/[^0-9]/g, '')}`;

const STORES = [
  'Springdale Ford',
  'Lewis Ford Fayetteville',
  'Lewis Chrysler Dodge Jeep Ram',
  'Lewis Automotive Farmington'
];

const state = {
  vehicles: [],
  filtered: [],
  filters: { q: '', condition: 'all', maxPrice: '', body: 'all', store: 'all' }
};

function money(value) {
  if (!value || Number(value) <= 0) return 'Call for price';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
}

function miles(value) {
  if (!value && value !== 0) return '';
  return `${Number(value).toLocaleString()} miles`;
}

// The live vehicles table has no body_style column, so derive a coarse
// body style from the model name. Returns 'truck' | 'suv' | 'car' | null.
const TRUCK_MODELS = ['f-150', 'f-250', 'f-350', 'f-450', 'super duty', 'ranger', 'maverick', 'silverado', 'sierra', 'colorado', 'canyon', 'tacoma', 'tundra', 'frontier', 'titan', 'gladiator', 'ram 1500', 'ram 2500', 'ram 3500', 'ridgeline'];
const SUV_MODELS = ['bronco', 'explorer', 'expedition', 'escape', 'edge', 'ecosport', 'mach-e', 'wrangler', 'grand cherokee', 'cherokee', 'compass', 'renegade', 'wagoneer', 'durango', 'equinox', 'traverse', 'tahoe', 'suburban', 'trailblazer', 'blazer', 'acadia', 'terrain', 'yukon', 'envision', 'encore', 'enclave', 'aviator', 'nautilus', 'corsair', 'navigator', 'xt4', 'xt5', 'xt6', 'escalade', 'pilot', 'passport', 'cr-v', 'hr-v', 'rav4', 'highlander', '4runner', 'sequoia', 'pathfinder', 'armada', 'rogue', 'murano', 'kicks', 'santa fe', 'tucson', 'palisade', 'kona', 'sorento', 'telluride', 'sportage', 'seltos', 'outback', 'forester', 'ascent', 'crosstrek', 'atlas', 'tiguan', 'taos', 'cx-5', 'cx-50', 'cx-90'];

function bodyStyle(vehicle) {
  const model = (vehicle.model || '').toLowerCase();
  const title = (vehicle.title || '').toLowerCase();
  const hay = `${model} ${title}`;
  if (TRUCK_MODELS.some(m => hay.includes(m))) return 'truck';
  if (SUV_MODELS.some(m => hay.includes(m))) return 'suv';
  if (model) return 'car';
  return null;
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

function applyFilters() {
  const { q, condition, maxPrice, body, store } = state.filters;
  const query = q.trim().toLowerCase();
  state.filtered = state.vehicles.filter(v => {
    const text = `${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''} ${v.stock_number || ''}`.toLowerCase();
    const priceOk = !maxPrice || (Number(v.price || 0) > 0 && Number(v.price) <= Number(maxPrice));
    const conditionOk = condition === 'all' || (v.condition || '').toLowerCase() === condition;
    const bodyOk = body === 'all' || bodyStyle(v) === body;
    const storeOk = store === 'all' || (v.store || '') === store;
    return (!query || text.includes(query)) && priceOk && conditionOk && bodyOk && storeOk;
  });
  renderInventory();
}

async function loadVehicles() {
  // Page through the whole table (group inventory is ~1,000 vehicles).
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
    if (error) {
      app.innerHTML = `<main class="wrap"><h1>Inventory unavailable</h1><p>${error.message}</p></main>`;
      return;
    }
    all.push(...(data || []));
    if (!data || data.length < pageSize) break;
    from += pageSize;
  }
  state.vehicles = all;
  state.filtered = state.vehicles;
  render();
}

function render() {
  const storeOptions = STORES.map(s => `<option value="${s}">${s}</option>`).join('');
  app.innerHTML = `
    <header class="hero">
      <nav class="nav wrap"><strong>NWA Car Guy</strong><span class="nav-links"><a href="#inventory">Inventory</a><a href="#trade">What's my trade worth?</a><a href="${smsHref}">Text Jeremy</a></span></nav>
      <section class="wrap hero-inner">
        <p class="eyebrow">Lewis Automotive Group • Northwest Arkansas</p>
        <h1>Every vehicle in the group. One guy to call.</h1>
        <p>Browse new and used inventory from Springdale Ford, Lewis Ford Fayetteville, Lewis Chrysler Dodge Jeep Ram, and Lewis Automotive Farmington. See something you like, text me and I will pull it up front. Trades accepted. Financing available.</p>
        <a class="button" href="#inventory">View Inventory</a>
        <a class="button secondary" href="${telHref}">Call/Text ${phone}</a>
      </section>
    </header>
    <main class="wrap" id="inventory">
      <section class="filters">
        <input id="q" placeholder="Search F-150, Bronco, stock #..." />
        <select id="condition"><option value="all">New & Used</option><option value="new">New</option><option value="used">Used</option></select>
        <select id="body"><option value="all">All body styles</option><option value="truck">Trucks</option><option value="suv">SUVs</option><option value="car">Cars</option></select>
        <select id="store"><option value="all">All stores</option>${storeOptions}</select>
        <input id="maxPrice" type="number" placeholder="Max price" />
      </section>
      <div class="count"></div>
      <section class="grid"></section>
    </main>
    <section class="wrap trade" id="trade">
      <h2>What's my trade worth?</h2>
      <p class="trade-sub">No computer-generated range. A real manager appraises every trade, and I'll text you an actual number we can write a check for. I'll buy yours even if you don't buy mine.</p>
      <form id="trade-form" class="trade-form">
        <input name="year" inputmode="numeric" placeholder="Year" required />
        <input name="make" placeholder="Make" required />
        <input name="model" placeholder="Model" required />
        <input name="mileage" inputmode="numeric" placeholder="Mileage" required />
        <select name="condition" required>
          <option value="">Condition</option>
          <option>Excellent</option>
          <option>Good</option>
          <option>Fair</option>
        </select>
        <select name="accidents" required>
          <option value="">Any accidents?</option>
          <option>No</option>
          <option>Yes</option>
        </select>
        <input name="name" placeholder="Your name" required />
        <input name="phone" type="tel" placeholder="Your phone number" required />
        <input name="email" type="email" placeholder="Your email (optional)" />
        <select name="intent" required>
          <option value="">Buying or selling?</option>
          <option>Trading toward another truck</option>
          <option>Just selling mine</option>
        </select>
        <label class="consent"><input type="checkbox" name="text_consent" required /> Text me about my trade.</label>
        <button class="button" type="submit">Get my trade value</button>
        <p class="trade-msg" id="trade-msg" role="status"></p>
      </form>
    </section>
    <footer class="wrap footer">Pricing, availability, equipment, and mileage should be verified before purchase. Inventory is shared across Lewis Automotive Group stores. This site is operated by Jeremy Phillips as an inventory and lead tool.</footer>
  `;
  document.querySelector('#trade-form').addEventListener('submit', submitTrade);
  document.querySelector('#q').addEventListener('input', e => { state.filters.q = e.target.value; applyFilters(); });
  document.querySelector('#condition').addEventListener('change', e => { state.filters.condition = e.target.value; applyFilters(); });
  document.querySelector('#body').addEventListener('change', e => { state.filters.body = e.target.value; applyFilters(); });
  document.querySelector('#store').addEventListener('change', e => { state.filters.store = e.target.value; applyFilters(); });
  document.querySelector('#maxPrice').addEventListener('input', e => { state.filters.maxPrice = e.target.value; applyFilters(); });
  renderInventory();
}

function renderInventory() {
  const grid = document.querySelector('.grid');
  const count = document.querySelector('.count');
  if (!grid) return;
  count.textContent = `${state.filtered.length} vehicles found`;
  grid.innerHTML = state.filtered.map(v => `
    <article class="card">
      <img src="${v.photo_url || '/placeholder.svg'}" alt="${v.year || ''} ${v.make || ''} ${v.model || ''}" loading="lazy" />
      <div class="card-body">
        <p class="tag">${v.condition || 'Inventory'} ${v.stock_number ? `• Stock ${v.stock_number}` : ''}</p>
        <h2>${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}</h2>
        <p class="price">${money(v.price)}</p>
        <p>${miles(v.mileage)} ${v.drivetrain ? `• ${v.drivetrain}` : ''}</p>
        ${v.store ? `<p class="store">At ${v.store}</p>` : ''}
        <p class="guarantee">${guarantee(v)}</p>
        <div class="actions">
          <a class="button small" href="${smsHref}?body=${encodeURIComponent(`Can you send me details on stock ${v.stock_number || ''} ${v.year || ''} ${v.make || ''} ${v.model || ''}?`)}">Text Jeremy</a>
          ${v.vehicle_url ? `<a class="button secondary small" target="_blank" rel="noopener" href="${v.vehicle_url}">View Details</a>` : ''}
        </div>
      </div>
    </article>
  `).join('') || '<p>No vehicles match those filters.</p>';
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
  const summary = `Trade-in: ${year} ${make} ${model}${mileageFmt ? `, ${mileageFmt} miles` : ''}, condition ${fd.get('condition')}, accidents: ${fd.get('accidents')}. Intent: ${fd.get('intent')}.`;
  button.disabled = true;
  msg.textContent = 'Sending...';
  const { error } = await supabase.from('leads').insert({
    name: (fd.get('name') || '').toString().trim(),
    phone: (fd.get('phone') || '').toString().trim(),
    email: (fd.get('email') || '').toString().trim() || null,
    vehicle_vin: null,
    stock_number: null,
    message: summary,
    source: 'trade-widget',
    intent: (fd.get('intent') || '').toString(),
    text_consent: fd.get('text_consent') === 'on',
    status: 'new'
  });
  button.disabled = false;
  if (error) {
    msg.textContent = `Something went wrong sending that. Call or text me at ${phone} and I will take it from there.`;
    return;
  }
  form.reset();
  msg.textContent = `Got your trade info, thank you. A real manager appraises every trade, so I'll text you an actual number we can write a check for. If you need me before then, call or text me at ${phone}.`;
}

loadVehicles();
