import assert from 'node:assert';
import worker from '../src/index.js';

/* Feed freshness monitor + seen-clock fix (2026-12-22).
   Fetch is mocked throughout: Supabase lives at db.test (vehicle
   counts and site_events rows scripted per case), Twilio calls are
   recorded, dealer hosts 403 so the import part no-ops exactly like
   a blocked live run. No real text can ever be sent. */

let twilioCalls = [];
let eventInserts = [];
let totalCount = 0;
let freshCount = 0;
let alertRows = [];
let vehicleGetRows = null; // when set, GET /vehicles returns these (backfill case)
let vehiclePatches = [];
let upsertBodies = [];

const hoursAgo = h => new Date(Date.now() - h * 3600 * 1000).toISOString();

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const method = opts.method || 'GET';
  if (u.hostname === 'api.twilio.com') {
    twilioCalls.push({ url: String(url), body: String(opts.body || '') });
    return new Response(JSON.stringify({ sid: 'SMtest' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }
  assert.equal(u.hostname, 'db.test', `unexpected host ${u.hostname}`);
  if (u.pathname === '/rest/v1/vehicles' && method === 'HEAD') {
    const n = u.search.includes('updated_at') ? freshCount : totalCount;
    return new Response(null, { status: 200, headers: { 'content-range': `*/${n}` } });
  }
  if (u.pathname === '/rest/v1/vehicles' && method === 'GET') {
    return Response.json(vehicleGetRows || []);
  }
  if (u.pathname === '/rest/v1/vehicles' && method === 'PATCH') {
    vehiclePatches.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response(null, { status: 204 });
  }
  if (u.pathname === '/rest/v1/vehicles' && method === 'POST') {
    upsertBodies.push(JSON.parse(opts.body));
    return new Response('[]', { status: 201, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.pathname === '/rest/v1/site_events' && method === 'GET') {
    return Response.json(alertRows);
  }
  if (u.pathname === '/rest/v1/site_events' && method === 'POST') {
    const row = JSON.parse(opts.body);
    eventInserts.push(row);
    return Response.json([{ id: 'evt-test', created_at: new Date().toISOString(), ...row }]);
  }
  throw new Error(`unmocked fetch: ${method} ${url}`);
};

const env = {
  IMPORT_SECRET: 'test-secret',
  SUPABASE_URL: 'https://db.test',
  SUPABASE_SERVICE_ROLE_KEY: 'svc-test',
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'tok-test',
  TWILIO_MESSAGING_SERVICE_SID: 'MGtest'
};

async function runScheduled() {
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  await worker.scheduled({ cron: '15 */6 * * *' }, env, ctx);
  await Promise.all(waits);
}

function reset() {
  twilioCalls = []; eventInserts = []; vehiclePatches = []; upsertBodies = [];
  alertRows = []; vehicleGetRows = null;
}

// 1. Healthy feed (98% fresh) → no alert, no state row.
reset(); totalCount = 1000; freshCount = 980;
await runScheduled();
assert.equal(twilioCalls.length, 0, 'healthy feed must not text');
assert.equal(eventInserts.length, 0);

// 2. Stale feed, never alerted → exactly one alert text + one state row.
reset(); totalCount = 1000; freshCount = 10; alertRows = [];
await runScheduled();
assert.equal(twilioCalls.length, 1, 'stale feed must text once');
const body = new URLSearchParams(twilioCalls[0].body);
assert.equal(body.get('To'), '+14794097545');
assert.match(body.get('Body'), /no full inventory update has landed in the last 24 hours/);
assert.equal(eventInserts.length, 1);
assert.equal(eventInserts[0].event_type, 'feed_stale_alert');

// 3. Still stale on the next cycle, alert sent 2h ago → no repeat.
reset(); totalCount = 1000; freshCount = 5;
alertRows = [{ created_at: hoursAgo(2) }];
await runScheduled();
assert.equal(twilioCalls.length, 0, 'second alert inside 24h must be held');
assert.equal(eventInserts.length, 0);

// 4. Still stale, but the last alert is 30h old → a new alert is due.
reset(); totalCount = 1000; freshCount = 5;
alertRows = [{ created_at: hoursAgo(30) }];
await runScheduled();
assert.equal(twilioCalls.length, 1, 'stale past the 24h hold must alert again');
assert.equal(eventInserts.length, 1);

// 5. Recovery: feed healthy again → silent (no all-clear text).
reset(); totalCount = 1000; freshCount = 990;
alertRows = [{ created_at: hoursAgo(30) }];
await runScheduled();
assert.equal(twilioCalls.length, 0, 'recovery must not text');
assert.equal(eventInserts.length, 0);

// 6. Empty inventory → nothing to judge, no alert.
reset(); totalCount = 0; freshCount = 0;
await runScheduled();
assert.equal(twilioCalls.length, 0);

// 7. Clock fix: a /push upsert stamps last_seen_at and last_scanned_at
//    with the same timestamp as updated_at.
reset();
{
  const res = await worker.fetch(new Request('https://worker.test/push', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-import-secret': 'test-secret' },
    body: JSON.stringify([{ vin: '1FTFW1E84NFA00001', stock_number: 'TEST1', title: 'Test Truck', is_active: true }])
  }), env, {});
  assert.equal(res.status, 200);
  assert.equal(upsertBodies.length, 1);
  const row = upsertBodies[0][0];
  assert.ok(row.updated_at, 'updated_at stamped');
  assert.equal(row.last_seen_at, row.updated_at, 'last_seen_at matches updated_at');
  assert.equal(row.last_scanned_at, row.updated_at, 'last_scanned_at matches updated_at');
}

// 8. Backfill endpoint: secret gate holds.
reset();
{
  const res = await worker.fetch(new Request('https://worker.test/backfill-seen', { method: 'POST' }), env, {});
  assert.equal(res.status, 401);
}

// 9. Backfill: mismatched rows get PATCHed to their own updated_at;
//    already-truthful rows are left alone.
reset();
{
  const t1 = '2026-12-20T10:00:00.000Z';
  const t2 = '2026-12-21T11:00:00.000Z';
  vehicleGetRows = [
    { vin: 'VINAAA', updated_at: t1, last_seen_at: '2026-12-04T00:00:00.000Z', last_scanned_at: '2026-12-04T00:00:00.000Z' },
    { vin: 'VINBBB', updated_at: t2, last_seen_at: t2, last_scanned_at: t2 }
  ];
  const res = await worker.fetch(new Request('https://worker.test/backfill-seen', {
    method: 'POST',
    headers: { 'x-import-secret': 'test-secret' }
  }), env, {});
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.patched, 1);
  assert.equal(out.remaining, 0);
  assert.equal(vehiclePatches.length, 1);
  assert.deepEqual(vehiclePatches[0].body, { last_seen_at: t1, last_scanned_at: t1 });
}

console.log('feed-freshness.test.mjs — ALL ASSERTIONS PASSED');
