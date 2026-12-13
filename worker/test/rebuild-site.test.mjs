import assert from 'node:assert';
import worker from '../src/index.js';

/* POST /rebuild-site + the scheduled Pages-rebuild check.
   Fetch is mocked throughout: dealer hosts 403 (import parts fetch
   nothing and no-op, exactly like a blocked live run), the Supabase
   HEAD count is scripted per case, and the deploy-hook POST is
   recorded. The hook URL used here is a fake test value. */

const HOOK = 'https://hooks.test/deploy/TESTONLY';
let hookCalls = [];
let freshCount = 0;

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.hostname === 'hooks.test') {
    hookCalls.push({ url, method: opts.method || 'GET' });
    return new Response('{}', { status: 200 });
  }
  if (u.hostname === 'db.test') {
    assert.equal(opts.method, 'HEAD');
    return new Response(null, { status: 200, headers: { 'content-range': `*/${freshCount}` } });
  }
  // Dealer sites: blocked, like the live Akamai wall.
  return new Response('blocked', { status: 403 });
};

const baseEnv = { IMPORT_SECRET: 'test', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'x' };

async function postRebuild(env, secret) {
  const headers = { 'content-type': 'application/json' };
  if (secret) headers['x-import-secret'] = secret;
  return worker.fetch(new Request('https://worker.test/rebuild-site', { method: 'POST', headers }), env, {});
}

// 1. No secret → 401.
let res = await postRebuild({ ...baseEnv, PAGES_DEPLOY_HOOK_URL: HOOK }, null);
assert.equal(res.status, 401);

// 2. Wrong secret → 401.
res = await postRebuild({ ...baseEnv, PAGES_DEPLOY_HOOK_URL: HOOK }, 'nope');
assert.equal(res.status, 401);

// 3. Secret but no hook configured → 503 with the exact error, no call.
hookCalls = [];
res = await postRebuild(baseEnv, 'test');
assert.equal(res.status, 503);
assert.deepEqual(await res.json(), { error: 'deploy hook not configured' });
assert.equal(hookCalls.length, 0);

// 4. Secret + hook → hook POSTed once, 200 with the hook's status.
hookCalls = [];
res = await postRebuild({ ...baseEnv, PAGES_DEPLOY_HOOK_URL: HOOK }, 'test');
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { triggered: true, pages_status: 200 });
assert.equal(hookCalls.length, 1);
assert.equal(hookCalls[0].method, 'POST');

// 5. Scheduled '15 */6 * * *' with recent vehicle updates → one hook POST.
hookCalls = [];
freshCount = 12;
{
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  await worker.scheduled({ cron: '15 */6 * * *' }, { ...baseEnv, PAGES_DEPLOY_HOOK_URL: HOOK }, ctx);
  await Promise.all(waits);
  assert.equal(hookCalls.length, 1, 'rebuild check should fire the hook when vehicles updated recently');
}

// 6. Same cron, no recent updates → no hook POST.
hookCalls = [];
freshCount = 0;
{
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  await worker.scheduled({ cron: '15 */6 * * *' }, { ...baseEnv, PAGES_DEPLOY_HOOK_URL: HOOK }, ctx);
  await Promise.all(waits);
  assert.equal(hookCalls.length, 0);
}

// 7. A different cron part never runs the rebuild check.
hookCalls = [];
freshCount = 12;
{
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  await worker.scheduled({ cron: '27 */6 * * *' }, { ...baseEnv, PAGES_DEPLOY_HOOK_URL: HOOK }, ctx);
  await Promise.all(waits);
  assert.equal(hookCalls.length, 0);
}

// 8. Scheduled check with the hook unconfigured → silent no-op.
hookCalls = [];
{
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  await worker.scheduled({ cron: '15 */6 * * *' }, baseEnv, ctx);
  await Promise.all(waits);
  assert.equal(hookCalls.length, 0);
}

console.log('rebuild-site.test.mjs — ALL ASSERTIONS PASSED');
