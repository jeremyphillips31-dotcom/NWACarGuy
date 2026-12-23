import assert from 'node:assert';
import worker from '../src/index.js';

/* POST /card-save — the digital business card's save alert.
   Fetch is mocked throughout: Supabase lives at db.test (site_events
   rows scripted per case), Twilio calls are recorded, and no real
   text can ever be sent. */

let twilioCalls = [];
let eventRows = [];

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const method = opts.method || 'GET';
  if (u.hostname === 'api.twilio.com') {
    twilioCalls.push({ url: String(url), body: String(opts.body || '') });
    return new Response(JSON.stringify({ sid: 'SMtest' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }
  assert.equal(u.hostname, 'db.test', `unexpected host ${u.hostname}`);
  if (u.pathname === '/rest/v1/site_events' && method === 'GET') {
    return Response.json(eventRows);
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

const minsAgo = m => new Date(Date.now() - m * 60 * 1000).toISOString();
const save = (session_id, created_at) => ({ session_id, created_at });

// 1. Missing session_id → 400, no Twilio call.
twilioCalls = []; eventRows = [];
let res = await post('/card-save', {});
assert.equal(res.status, 400);
assert.equal(twilioCalls.length, 0);

// 2. No events at all → 403, no Twilio call.
res = await post('/card-save', { session_id: 'sess-none' });
assert.equal(res.status, 403);
assert.equal(twilioCalls.length, 0);

// 3. Only a stale save (an hour old) for this session → 403.
eventRows = [save('sess-stale', minsAgo(60))];
res = await post('/card-save', { session_id: 'sess-stale' });
assert.equal(res.status, 403);
assert.equal(twilioCalls.length, 0);

// 4. Fresh save → 200 alerted, exactly one text to Jeremy with the
//    card-save wording.
eventRows = [save('sess-fresh', minsAgo(1))];
res = await post('/card-save', { session_id: 'sess-fresh' });
assert.equal(res.status, 200);
assert.equal((await res.json()).alerted, true);
assert.equal(twilioCalls.length, 1);
const form = new URLSearchParams(twilioCalls[0].body);
assert.equal(form.get('To'), '+14794097545');
assert.equal(form.get('MessagingServiceSid'), 'MGtest');
assert.equal(form.get('Body'), 'New card save: someone just saved your contact info from your digital business card (nwacarguy.com/card).');

// 5. Same session already saved earlier today (outside the fresh
//    window) → 200 but no second alert.
twilioCalls = [];
eventRows = [save('sess-repeat', minsAgo(120)), save('sess-repeat', minsAgo(1))];
res = await post('/card-save', { session_id: 'sess-repeat' });
assert.equal(res.status, 200);
assert.equal((await res.json()).alerted, false);
assert.equal(twilioCalls.length, 0);

// 6. Burst from one session (4 saves inside the fresh window) →
//    no alert.
eventRows = [0, 1, 2, 3].map(i => save('sess-burst', minsAgo(i)));
res = await post('/card-save', { session_id: 'sess-burst' });
assert.equal(res.status, 200);
assert.equal((await res.json()).alerted, false);
assert.equal(twilioCalls.length, 0);

// 7. Flood cap: 11 other sessions saved within the last hour →
//    alerting pauses even for a genuine fresh save.
eventRows = [save('sess-mine', minsAgo(1))];
for (let i = 0; i < 11; i++) eventRows.push(save('sess-other-' + i, minsAgo(30)));
res = await post('/card-save', { session_id: 'sess-mine' });
assert.equal(res.status, 200);
assert.equal((await res.json()).alerted, false);
assert.equal(twilioCalls.length, 0);

// 8. Another session's fresh save does not unlock my alert.
eventRows = [save('sess-someone-else', minsAgo(1))];
res = await post('/card-save', { session_id: 'sess-mine' });
assert.equal(res.status, 403);
assert.equal(twilioCalls.length, 0);

// 9. CORS preflight answers like the other cross-origin endpoints.
res = await worker.fetch(new Request('https://worker.test/card-save', { method: 'OPTIONS' }), env, {});
assert.equal(res.status, 204);
assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');

console.log('card-save tests: ALL PASSED');
