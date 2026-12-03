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
    const text = `${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''} ${v.stock || ''}`.toLowerCase();
    const priceOk = !maxPrice || (Number(v.price || 0) > 0 && Number(v.price) <= Number(maxPrice));
    const conditionOk = condition === 'all' || (v.condition || '').toLowerCase() === condition;
    const bodyOk = body === 'all' || (v.body_style || '').toLowerCase().includes(body);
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
      .eq('active', true)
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
      <nav class="nav wrap"><strong>NWA Car Guy</strong><a href="#inventory">Inventory</a><a href="${smsHref}">Text Jeremy</a></nav>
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
    <footer class="wrap footer">Pricing, availability, equipment, and mileage should be verified before purchase. Inventory is shared across Lewis Automotive Group stores. This site is operated by Jeremy Phillips as an inventory and lead tool.</footer>
  `;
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
      <img src="${v.image_url || '/placeholder.svg'}" alt="${v.year || ''} ${v.make || ''} ${v.model || ''}" loading="lazy" />
      <div class="card-body">
        <p class="tag">${v.condition || 'Inventory'} ${v.stock ? `• Stock ${v.stock}` : ''}</p>
        <h2>${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}</h2>
        <p class="price">${money(v.price)}</p>
        <p>${miles(v.mileage)} ${v.drivetrain ? `• ${v.drivetrain}` : ''}</p>
        ${v.store ? `<p class="store">At ${v.store}</p>` : ''}
        <p class="guarantee">${guarantee(v)}</p>
        <div class="actions">
          <a class="button small" href="${smsHref}?body=${encodeURIComponent(`Can you send me details on stock ${v.stock || ''} ${v.year || ''} ${v.make || ''} ${v.model || ''}?`)}">Text Jeremy</a>
          ${v.source_url ? `<a class="button secondary small" target="_blank" rel="noopener" href="${v.source_url}">View Details</a>` : ''}
        </div>
      </div>
    </article>
  `).join('') || '<p>No vehicles match those filters.</p>';
}

loadVehicles();
