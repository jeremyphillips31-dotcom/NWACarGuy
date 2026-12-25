import assert from 'node:assert';
import worker, { tradeTimingPromise } from '../src/index.js';

/* POST /text-me-the-number — the vehicle pages' "Want the
   out-the-door number in writing?" block. Fetch is mocked
   throughout: Supabase lives at db.test (vehicle + lead rows
   scripted per case), Twilio calls are recorded, and no real text
   can ever be sent. The endpoint must NEVER text the customer —
   the only Twilio call allowed is the alert to Jeremy. */

let twilioCalls = [];
let vehicleRows = [];
let leadRows = [];
let leadInserts = [];

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const method = opts.method || 'GET';
  if (u.hostname === 'api.twilio.com') {
    twilioCalls.push({ url: String(url), body: String(opts.body || '') });
    return new Response(JSON.stringify({ sid: 'SMtest' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }
  assert.equal(u.hostname, 'db.test', `unexpected host ${u.hostname}`);
  if (u.pathname === '/rest/v1/vehicles' && method === 'GET') return Response.json(vehicleRows);
  if (u.pathname === '/rest/v1/leads' && method === 'GET') return Response.json(leadRows);
  if (u.pathname === '/rest/v1/leads' && method === 'POST') {
    leadInserts.push(JSON.parse(opts.body));
    return Response.json([{ id: 'lead-test' }]);
  }
  throw new Error(`unmocked fetch: ${method} ${url}`);
};

const env = {
  SUPABASE_URL: 'https://db.test',
  SUPABASE_SERVICE_ROLE_KEY: 'svc-test',
  INBOX_KEY: 'test-inbox-key',
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'tok-test',
  TWILIO_MESSAGING_SERVICE_SID: 'MGtest'
};

const post = (path, body) => worker.fetch(
  new Request(`https://worker.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }), env, {});

const reset = () => { twilioCalls = []; vehicleRows = []; leadRows = []; leadInserts = []; };
const minsAgo = m => new Date(Date.now() - m * 60 * 1000).toISOString();
const MAVERICK = { stock_number: 'TRA07778', vin: '3FTTW8J99SRATEST1', year: 2026, make: 'Ford', model: 'Maverick', trim: 'XL', price: 30265 };
const STOCKLESS = { stock_number: null, vin: '1FTFW1E84NFA12345', year: 2022, make: 'Ford', model: 'F-150', trim: 'Lariat', price: 41900 };

// 1. Un-normalizable phone → 400, no Twilio call, no lead insert.
reset();
let res = await post('/text-me-the-number', { phone: '12345', stock_or_key: 'TRA07778' });
assert.equal(res.status, 400);
assert.equal(twilioCalls.length, 0);
assert.equal(leadInserts.length, 0);

// 2. Missing / malformed stock_or_key → 400, no Twilio call.
reset(); vehicleRows = [MAVERICK];
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'x' });
assert.equal(res.status, 400);
assert.equal(twilioCalls.length, 0);

// 3. Vehicle not found (or inactive — the query filters is_active) →
//    404, no Twilio call, no lead insert.
reset(); vehicleRows = [];
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'NOPE9999' });
assert.equal(res.status, 404);
assert.equal(twilioCalls.length, 0);
assert.equal(leadInserts.length, 0);

// 3b. A row that comes back but does not actually match the key →
//     still 404 (the handler re-checks the match itself).
reset(); vehicleRows = [MAVERICK];
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'ZZZZ9999' });
assert.equal(res.status, 404);
assert.equal(twilioCalls.length, 0);

// 4. Happy path by stock number → 200 { ok: true }, one lead insert
//    with source 'text-the-number', exactly ONE Twilio call and it
//    goes to Jeremy (never the customer), naming vehicle + number.
reset(); vehicleRows = [MAVERICK]; leadRows = [];
res = await post('/text-me-the-number', { phone: '(479) 555-0134', stock_or_key: 'TRA07778', page: 'https://nwacarguy.com/vehicle/tra07778/' });
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { ok: true });
assert.equal(leadInserts.length, 1);
assert.equal(leadInserts[0].source, 'text-the-number');
assert.equal(leadInserts[0].phone, '+14795550134');
assert.equal(leadInserts[0].stock_number, 'TRA07778');
assert.equal(leadInserts[0].vehicle_vin, MAVERICK.vin);
assert.equal(twilioCalls.length, 1);
let form = new URLSearchParams(twilioCalls[0].body);
assert.equal(form.get('To'), '+14794097545');
assert.ok(form.get('Body').includes('2026 Ford Maverick XL'), 'alert names the vehicle');
assert.ok(form.get('Body').includes('(479) 555-0134'), 'alert names the requester number');

// 5. Stockless vehicle found by VIN last-8 → 200, lead carries the
//    VIN and a null stock number.
reset(); vehicleRows = [STOCKLESS]; leadRows = [];
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'NFA12345' });
assert.equal(res.status, 200);
assert.equal(leadInserts.length, 1);
assert.equal(leadInserts[0].vehicle_vin, STOCKLESS.vin);
assert.equal(leadInserts[0].stock_number, null);
assert.equal(twilioCalls.length, 1);

// 6. Same phone already asked for this vehicle today → 429, no
//    Twilio call, no second insert.
reset(); vehicleRows = [MAVERICK];
leadRows = [{ phone: '+14795550134', vehicle_vin: MAVERICK.vin, stock_number: 'TRA07778', created_at: minsAgo(60) }];
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'TRA07778' });
assert.equal(res.status, 429);
assert.equal(twilioCalls.length, 0);
assert.equal(leadInserts.length, 0);

// 7. Same phone already made 3 requests today (other vehicles) →
//    429, no Twilio call.
reset(); vehicleRows = [MAVERICK];
leadRows = [0, 1, 2].map(i => ({ phone: '4795550134', vehicle_vin: 'VIN' + i, stock_number: 'STK' + i, created_at: minsAgo(30 + i) }));
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'TRA07778' });
assert.equal(res.status, 429);
assert.equal(twilioCalls.length, 0);
assert.equal(leadInserts.length, 0);

// 8. Global burst cap: 20 requests from other phones in the last
//    hour → 429 even for a first-time requester, no Twilio call.
reset(); vehicleRows = [MAVERICK];
leadRows = Array.from({ length: 20 }, (_, i) => ({ phone: `47955501${String(i).padStart(2, '0')}`, vehicle_vin: 'V' + i, stock_number: 'S' + i, created_at: minsAgo(10) }));
res = await post('/text-me-the-number', { phone: '4795559999', stock_or_key: 'TRA07778' });
assert.equal(res.status, 429);
assert.equal(twilioCalls.length, 0);
assert.equal(leadInserts.length, 0);

// 9. Yesterday's request for the same vehicle does not block a new
//    one (rows older than 24h are outside the query window; the mock
//    returns none, matching the filtered query).
reset(); vehicleRows = [MAVERICK]; leadRows = [];
res = await post('/text-me-the-number', { phone: '4795550134', stock_or_key: 'TRA07778' });
assert.equal(res.status, 200);
assert.equal(twilioCalls.length, 1);

// 10. CORS preflight answers like the other cross-origin endpoints.
res = await worker.fetch(new Request('https://worker.test/text-me-the-number', { method: 'OPTIONS' }), env, {});
assert.equal(res.status, 204);
assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');

console.log('text-me-the-number tests: ALL PASSED');

/* -------------------------------------- holiday-aware trade promise
   tradeTimingPromise takes a Date; instants below are UTC, Chicago
   is UTC-6 (CST) / UTC-5 (CDT). */
const promise = iso => tradeTimingPromise(new Date(iso));

// Christmas Day (Thu Dec 25, 2025) 10:00 AM CST → next working day is
// Friday, phrased as tomorrow.
assert.equal(promise('2025-12-25T16:00:00Z'), 'first thing tomorrow morning');
// Christmas Eve 7:00 PM CST → rolls past Christmas to Friday, named.
assert.equal(promise('2025-12-25T01:00:00Z'), 'first thing Friday morning');
// New Year's Day (Thu Jan 1, 2026) 10:00 AM CST → tomorrow (Fri).
assert.equal(promise('2026-01-01T16:00:00Z'), 'first thing tomorrow morning');
// Independence Day 2026 falls on a Saturday — a working day made a
// holiday: Sat 10:00 AM CDT rolls past Sunday to Monday.
assert.equal(promise('2026-07-04T15:00:00Z'), 'first thing Monday morning');
// Friday Jul 3, 2026 7:00 PM CDT → Sat is the holiday, Sun closed →
// Monday.
assert.equal(promise('2026-07-04T00:00:00Z'), 'first thing Monday morning');
// Thanksgiving (Thu Nov 26, 2026) 10:00 AM CST → tomorrow (Fri).
assert.equal(promise('2026-11-26T16:00:00Z'), 'first thing tomorrow morning');
// Normal-day regressions: Wed morning / Wed evening / Sunday /
// Saturday morning (working) / Saturday evening.
assert.equal(promise('2025-12-17T16:00:00Z'), 'by the end of today');
assert.equal(promise('2025-12-18T01:00:00Z'), 'first thing tomorrow morning');
assert.equal(promise('2025-12-21T16:00:00Z'), 'first thing Monday morning');
assert.equal(promise('2025-12-20T16:00:00Z'), 'by the end of today');
assert.equal(promise('2025-12-21T01:00:00Z'), 'first thing Monday morning');

console.log('trade promise (holiday) tests: ALL PASSED');
