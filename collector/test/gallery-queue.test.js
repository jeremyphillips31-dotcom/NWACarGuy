'use strict';
const assert = require('node:assert');
const { runSharedGalleryQueue } = require('../collector.js');
const P = n => `https://pictures.dealer.com/x/${n}.jpg`;
const vehicle = vin => ({ vin, stock_number: vin, vehicle_url: `https://x/${vin}.htm`, photo_url: P(vin), photos: [P(vin)] });
const html = vin => `<script type="application/ld+json">${JSON.stringify({
  '@type': 'Car', vehicleIdentificationNumber: vin, image: [P(vin), P(vin + 'b'), P(vin + 'c')] })}</script>`;

(async () => {
  const chunks = [['A', 'B'], ['C'], []];
  const claims = [], completes = [], events = [];
  const summary = await runSharedGalleryQueue({
    workerId: 'test-worker', push: false, sleep: async () => {},
    claim: async body => {
      claims.push(body);
      const vins = chunks.shift();
      return { thin_total: 3, claimable: vins.length, active_workers: 1, max_workers: 3,
        reason: vins.length ? 'claimed' : 'empty', vehicles: vins.map(vehicle) };
    },
    complete: async body => { completes.push(body); return {}; },
    heartbeat: async () => ({}),
    fetchVdpHtml: async url => {
      const vin = url.match(/\/(\w+)\.htm/)[1];
      if (vin === 'B') throw new Error('HTTP 503');
      return html(vin);
    }
  }, e => events.push(e));

  assert.equal(summary.targets, 3);
  assert.equal(summary.claimed, 3);
  assert.equal(summary.filled, 2);
  assert.equal(summary.failures.length, 1);
  assert.deepEqual(claims[1].exclude_vins, ['A', 'B'], 'seen VINs cannot loop in one session');
  assert.deepEqual(completes[0].attempted_vins, ['A']);
  assert.deepEqual(completes[0].release_vins, ['A', 'B'], 'failed VIN is released without an attempt stamp');
  assert.ok(events.some(e => e.type === 'gallery-queue-scan'));
  assert.equal(events.filter(e => e.type === 'gallery-queue-claim').length, 2);
  assert.ok(events.some(e => e.type === 'gallery-queue-empty'));

  const full = await runSharedGalleryQueue({
    workerId: 'fourth', claim: async () => ({ thin_total: 9, claimable: 4, active_workers: 3,
      max_workers: 3, reason: 'workers_full', vehicles: [] }),
    complete: async () => { throw new Error('must not complete'); },
    heartbeat: async () => ({}), fetchVdpHtml: async () => { throw new Error('must not fetch'); }
  });
  assert.equal(full.workersFull, true);
  assert.equal(full.claimed, 0);
  console.log('gallery-queue.test.js — ALL ASSERTIONS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
