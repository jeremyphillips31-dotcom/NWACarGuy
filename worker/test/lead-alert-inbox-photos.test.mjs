import assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import worker from '../src/index.js';

/* POST /lead-alert + Inbox photo download/delete.
   Fetch is mocked throughout: Supabase lives at db.test (REST +
   storage scripted per case), Twilio calls are recorded, and no
   real text can ever be sent. */

const LEAD_ID = '11111111-2222-3333-4444-555555555555';
const INBOX_KEY = 'test-inbox-key';
const JPEG = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 0xFF, 0xD9]);

let twilioCalls = [];
let storageDeletes = [];
let leadPatches = [];
let leadsById = new Map();   // id -> lead row (REST id=eq. lookups + list)
let inboxLeads = [];         // rows for the /inbox list query
let storageObjects = new Set([`${LEAD_ID}/front.jpg`, `${LEAD_ID}/odometer.jpg`]);

function photoMessage(folder, extra = '') {
  return `Trade photos for 2019 Ford F-150, 85,000 miles. Submitted from the guided photo flow. Number promised: by the end of today.\nFront: uploaded to trade-photos/${folder}/front.jpg\nOdometer: uploaded to trade-photos/${folder}/odometer.jpg${extra}`;
}

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const method = opts.method || 'GET';
  if (u.hostname === 'api.twilio.com') {
    twilioCalls.push({ url: String(url), body: String(opts.body || '') });
    return new Response(JSON.stringify({ sid: 'SMtest' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }
  assert.equal(u.hostname, 'db.test', `unexpected host ${u.hostname}`);
  const path = u.pathname;
  if (path === '/rest/v1/leads' && method === 'GET') {
    const idEq = u.searchParams.get('id');
    if (idEq && idEq.startsWith('eq.')) {
      const row = leadsById.get(idEq.slice(3));
      return Response.json(row ? [row] : []);
    }
    return Response.json(inboxLeads);
  }
  if (path === '/rest/v1/leads' && method === 'PATCH') {
    const idEq = u.searchParams.get('id');
    const body = JSON.parse(opts.body);
    leadPatches.push({ id: idEq && idEq.slice(3), body });
    const row = leadsById.get(idEq.slice(3));
    if (row) row.message = body.message;
    return Response.json(row ? [row] : []);
  }
  if (path === '/storage/v1/object/list/trade-photos' && method === 'POST') {
    const { prefix } = JSON.parse(opts.body);
    if (prefix === '') {
      return Response.json([{ name: LEAD_ID, id: null, metadata: null }]);
    }
    if (prefix === LEAD_ID) {
      return Response.json([...storageObjects]
        .filter(p => p.startsWith(LEAD_ID + '/'))
        .map(p => ({ name: p.split('/').pop(), metadata: { mimetype: 'image/jpeg', size: JPEG.length } })));
    }
    return Response.json([]);
  }
  if (path === '/storage/v1/object/sign/trade-photos' && method === 'POST') {
    const { paths } = JSON.parse(opts.body);
    return Response.json(paths.map(p => ({ path: p, signedURL: `/object/sign/trade-photos/${p}?token=x` })));
  }
  if (path === '/storage/v1/object/trade-photos' && method === 'DELETE') {
    const body = JSON.parse(opts.body);
    storageDeletes.push(body.prefixes);
    for (const p of body.prefixes) storageObjects.delete(p);
    return Response.json([]);
  }
  if (path.startsWith('/storage/v1/object/trade-photos/') && method === 'GET') {
    return new Response(JPEG, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
  }
  throw new Error(`unmocked fetch: ${method} ${url}`);
};

const env = {
  SUPABASE_URL: 'https://db.test',
  SUPABASE_SERVICE_ROLE_KEY: 'svc-test',
  INBOX_KEY,
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'tok-test',
  TWILIO_MESSAGING_SERVICE_SID: 'MGtest'
};

const post = (path, body, headers = {}) => worker.fetch(
  new Request(`https://worker.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  }), env, {});

/* ---------------- /lead-alert gating ---------------- */

// 1. Non-UUID lead_id → 400, no Twilio call.
twilioCalls = [];
let res = await post('/lead-alert', { lead_id: 'not-a-uuid' });
assert.equal(res.status, 400);
assert.equal(twilioCalls.length, 0);

// 2. Unknown lead id → 403, no Twilio call.
res = await post('/lead-alert', { lead_id: LEAD_ID });
assert.equal(res.status, 403);
assert.equal(twilioCalls.length, 0);

// 3. Lead exists but wrong source → 403.
leadsById.set(LEAD_ID, {
  id: LEAD_ID, source: 'trade-widget', created_at: new Date().toISOString(),
  name: 'Form Fred', message: 'trade form lead'
});
res = await post('/lead-alert', { lead_id: LEAD_ID });
assert.equal(res.status, 403);
assert.equal(twilioCalls.length, 0);

// 4. Trade-photos lead but stale (>10 min) → 403.
leadsById.set(LEAD_ID, {
  id: LEAD_ID, source: 'trade-photos', created_at: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
  name: 'Stale Sue', message: photoMessage(LEAD_ID)
});
res = await post('/lead-alert', { lead_id: LEAD_ID });
assert.equal(res.status, 403);
assert.equal(twilioCalls.length, 0);

// 5. Fresh trade-photos lead → 200, exactly one text, to Jeremy,
//    built from the lead row (name, vehicle, photo count).
leadsById.set(LEAD_ID, {
  id: LEAD_ID, source: 'trade-photos', created_at: new Date().toISOString(),
  name: 'Fresh Fran', phone: '4795550100', message: photoMessage(LEAD_ID)
});
res = await post('/lead-alert', { lead_id: LEAD_ID, name: 'BODY NAME SHOULD NOT WIN', vehicle: 'Wrong Vehicle' });
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { sent: true, sid: 'SMtest' });
assert.equal(twilioCalls.length, 1);
const form = new URLSearchParams(twilioCalls[0].body);
assert.equal(form.get('To'), '+14794097545');
assert.equal(form.get('MessagingServiceSid'), 'MGtest');
assert.equal(form.get('Body'), 'New trade lead from the photo tool: Fresh Fran — 2019 Ford F-150, 85,000 miles. 2 photos in the Trade Inbox.');

/* ---------------- /inbox/photos.zip ---------------- */

// 6. No key / wrong key → 401.
res = await worker.fetch(new Request('https://worker.test/inbox/photos.zip?lead=' + LEAD_ID), env, {});
assert.equal(res.status, 401);
res = await worker.fetch(new Request('https://worker.test/inbox/photos.zip?key=wrong&lead=' + LEAD_ID), env, {});
assert.equal(res.status, 401);

// 7. With key → a real zip of the lead's two photos + download noted.
leadPatches = [];
res = await worker.fetch(new Request(`https://worker.test/inbox/photos.zip?key=${INBOX_KEY}&lead=${LEAD_ID}`), env, {});
assert.equal(res.status, 200);
assert.equal(res.headers.get('Content-Type'), 'application/zip');
assert.match(res.headers.get('Content-Disposition'), /trade-photos-fresh-fran\.zip/);
const zipBytes = new Uint8Array(await res.arrayBuffer());
assert.deepEqual([...zipBytes.slice(0, 4)], [0x50, 0x4B, 0x03, 0x04]); // PK\x03\x04
writeFileSync('/tmp/lead-alert-test.zip', zipBytes);
assert.equal(leadPatches.length, 1);
assert.match(leadPatches[0].body.message, /\[Photos downloaded from the Inbox/);

// 8. Unknown lead → 404.
res = await worker.fetch(new Request(`https://worker.test/inbox/photos.zip?key=${INBOX_KEY}&lead=99999999-8888-7777-6666-555555555555`), env, {});
assert.equal(res.status, 404);

/* ---------------- /inbox/delete-photos ---------------- */

// 9. No key → 401, nothing deleted.
storageDeletes = [];
res = await post('/inbox/delete-photos', { lead: LEAD_ID });
assert.equal(res.status, 401);
assert.equal(storageDeletes.length, 0);

// 10. With key → only that lead's objects deleted + note appended.
leadPatches = [];
res = await post(`/inbox/delete-photos?key=${INBOX_KEY}`, { lead: LEAD_ID });
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { deleted: 2 });
assert.deepEqual(storageDeletes, [[`${LEAD_ID}/front.jpg`, `${LEAD_ID}/odometer.jpg`]]);
assert.equal(leadPatches.length, 1);
assert.match(leadPatches[0].body.message, /\[Photos deleted from the Inbox/);

/* ---------------- renderInbox states ---------------- */

const photoLead = {
  id: LEAD_ID, source: 'trade-photos', created_at: new Date().toISOString(),
  name: 'Fresh Fran', phone: '4795550100', email: null, intent: null,
  text_consent: true, vehicle_vin: null, stock_number: null, status: 'new',
  message: photoMessage(LEAD_ID)
};

// 11. Normal lead with photos → download link + delete button render.
inboxLeads = [photoLead];
res = await worker.fetch(new Request(`https://worker.test/inbox?key=${INBOX_KEY}`), env, {});
assert.equal(res.status, 200);
let html = await res.text();
assert.match(html, /\/inbox\/photos\.zip\?key=/);
assert.match(html, /data-del-photos="11111111-2222-3333-4444-555555555555"/);
assert.match(html, /Download all photos \(.zip\)/);

// 12. Deleted-note lead → deleted state, no photo actions, no thumbs.
inboxLeads = [{ ...photoLead, message: photoMessage(LEAD_ID, '\n[Photos deleted from the Inbox — Tue, Dec 22, 9:41 PM CT]') }];
res = await worker.fetch(new Request(`https://worker.test/inbox?key=${INBOX_KEY}`), env, {});
assert.equal(res.status, 200);
html = await res.text();
assert.match(html, /Photos downloaded &amp; deleted from storage/);
assert.doesNotMatch(html, /data-del-photos="/); // no delete BUTTON (the page script mentions the attribute name)
assert.doesNotMatch(html, /class="thumb"/);
assert.doesNotMatch(html, /not tied to a lead/); // emptied folder must not resurface as orphans

console.log('lead-alert + inbox-photos tests: ALL PASS');
