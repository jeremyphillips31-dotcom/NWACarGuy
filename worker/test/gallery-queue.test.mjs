import assert from 'node:assert';
import worker from '../src/index.js';

let rows = [];
const clone = x => JSON.parse(JSON.stringify(x));
global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  assert.equal(u.hostname, 'db.test');
  if (!opts.method || opts.method === 'GET') return Response.json(clone(rows));
  assert.equal(opts.method, 'PATCH');
  const patch = JSON.parse(opts.body);
  const vinFilter = u.searchParams.get('vin') || '';
  const vins = vinFilter.startsWith('in.(') ? vinFilter.slice(4, -1).split(',') : [];
  const owner = (u.searchParams.get('gallery_claimed_by') || '').replace(/^eq\./, '');
  const or = u.searchParams.get('or') || '';
  const cutoff = or.match(/lte\.([^)]+)\)$/)?.[1];
  const changed = [];
  for (const row of rows) {
    if (vins.length && !vins.includes(row.vin)) continue;
    if (owner && row.gallery_claimed_by !== owner) continue;
    // Mirror the conditional Postgres update used for atomic claims.
    if (cutoff && row.gallery_claim_expires_at && Date.parse(row.gallery_claim_expires_at) > Date.parse(cutoff)) continue;
    Object.assign(row, patch); changed.push(clone(row));
  }
  return Response.json(changed);
};
const env = { IMPORT_SECRET: 'test', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'x' };
async function post(path, body) {
  const res = await worker.fetch(new Request('https://worker.test' + path, {
    method: 'POST', headers: { 'x-import-secret': 'test', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }), env, {});
  assert.equal(res.status, 200, path);
  return res.json();
}
const photo = n => `https://pictures.dealer.com/x/${n}.jpg`;
const row = (vin, extra = {}) => ({ vin, stock_number: vin, store: 'Springdale Ford',
  vehicle_url: `https://dealer.test/${vin}.htm`, photo_url: photo(vin), photos: [photo(vin)],
  gallery_claimed_by: null, gallery_claim_expires_at: null, gallery_attempted_at: null, ...extra });
const future = () => new Date(Date.now() + 600000).toISOString();
const past = () => new Date(Date.now() - 600000).toISOString();

// Scanning: full, recent, URL-less and live-claimed rows are skipped;
// dealer graphics do not make a one-real-photo vehicle look full.
rows = [row('A1', { photos: [photo('A1'), 'https://pictures.dealer.com/x/bc218c58c463c342aa3f20ab50d001b5.jpg'] }),
  row('A2', { photos: [photo(1), photo(2)] }),
  row('A3', { gallery_attempted_at: new Date().toISOString() }),
  row('A4', { vehicle_url: null }),
  row('A5', { gallery_claimed_by: 'other', gallery_claim_expires_at: future() }),
  row('A6', { gallery_claimed_by: 'crashed', gallery_claim_expires_at: past() })];
let claim = await post('/gallery/claim', { worker_id: 'w1', chunk_size: 25 });
assert.deepEqual(claim.vehicles.map(v => v.vin), ['A1', 'A6']);
assert.equal(claim.vehicles[0].photos.length, 1);
assert.equal(claim.thin_total, 3); // A1, live A5, expired A6

// Completion stamps attempted work, releases unfinished work, heartbeat extends owned leases.
let done = await post('/gallery/complete', { worker_id: 'w1', attempted_vins: ['A1'], release_vins: ['A1', 'A6'] });
assert.deepEqual(done, { attempted: 1, released: 1 });
assert.ok(rows.find(r => r.vin === 'A1').gallery_attempted_at);
claim = await post('/gallery/claim', { worker_id: 'w2' });
assert.deepEqual(claim.vehicles.map(v => v.vin), ['A6']);
assert.equal((await post('/gallery/heartbeat', { worker_id: 'w2', vins: ['A6'] })).extended, 1);

// Simultaneous claims: conditional updates give each VIN to one worker,
// and the loser advances to unclaimed candidates.
rows = Array.from({ length: 60 }, (_, i) => row('V' + String(i).padStart(3, '0')));
const [c1, c2, c3] = await Promise.all([
  post('/gallery/claim', { worker_id: 'one', chunk_size: 25 }),
  post('/gallery/claim', { worker_id: 'two', chunk_size: 25 }),
  post('/gallery/claim', { worker_id: 'three', chunk_size: 25 })
]);
const all = [...c1.vehicles, ...c2.vehicles, ...c3.vehicles].map(v => v.vin);
assert.equal(all.length, 60);
assert.equal(new Set(all).size, 60, 'no duplicate VINs across concurrent workers');

// A fourth distinct worker is refused while three leases are live.
rows.push(row('V999'));
claim = await post('/gallery/claim', { worker_id: 'four' });
assert.equal(claim.reason, 'workers_full');
assert.equal(claim.vehicles.length, 0);

console.log('gallery-queue.test.mjs — ALL ASSERTIONS PASSED');
