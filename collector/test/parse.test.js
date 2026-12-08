/* Node logic test for the shared collector core (../collector.js).
   Feeds parseCards a synthetic Dealer.com-shaped SRP page — a
   schema.org CollectionPage JSON-LD block with three vehicles — and
   asserts the mapped rows match worker parseCards semantics:
   VIN/stock/price/photo/seller extraction, entity decoding, the
   "Please Call" residue-price rule, and store attribution.

   Run:  node collector/test/parse.test.js
*/
'use strict';
const assert = require('node:assert');
const { parseCards, sanePrice, storeFor } = require('../collector.js');

const fixtureVehicles = [
  {
    // 1 — ordinary new Ford at Springdale; &reg; entity in the name;
    // photo URL carries thumb_; no mileage (new -> 0).
    '@type': 'Car',
    name: 'New 2026 Ford F-150 Lariat&reg;',
    vehicleIdentificationNumber: '1FTFW1E84NFA00001',
    sku: 'NFA00001',
    itemCondition: 'New',
    vehicleModelDate: '2026',
    brand: { '@type': 'Brand', name: 'Ford' },
    model: 'F-150',
    image: 'https://pictures.dealer.com/s/springdalefordfd/1234/thumb_photo1.jpg',
    offers: {
      '@type': 'Offer',
      price: 65495,
      seller: { '@id': 'https://www.springdale-ford.com/#springdalefordfd' }
    },
    url: 'https://www.springdale-ford.com/new/Ford/2026-Ford-F-150-springdale-1FTFW1E84NFA00001.htm'
  },
  {
    // 2 — used Jeep with a "Please Call" residue price ($129 = the
    // Ford stores' Service & Handling fee standing alone) -> null.
    '@type': 'Car',
    name: 'Used 2021 Jeep Wrangler Unlimited Sahara',
    vehicleIdentificationNumber: '1C4HJXEN5MW000002',
    sku: 'MW000002',
    itemCondition: 'Used',
    vehicleModelDate: '2021',
    brand: { '@type': 'Brand', name: 'Jeep' },
    model: 'Wrangler',
    image: 'https://pictures.dealer.com/l/lewisfordfd/5678/photo2.jpg',
    mileageFromOdometer: { '@type': 'QuantitativeValue', value: 45210 },
    offers: {
      '@type': 'Offer',
      price: 129,
      seller: { '@id': 'https://www.lewischryslerdodge.com/#lewischryslerdodgecllc' }
    },
    url: 'https://www.springdale-ford.com/used/Jeep/2021-Jeep-Wrangler-fayetteville-1C4HJXEN5MW000002.htm'
  },
  {
    // 3 — no seller id at all: store must come from the URL slug
    // (fayetteville + Ford make -> Lewis Ford Fayetteville).
    '@type': 'Car',
    name: 'New 2026 Ford Mustang GT&trade;',
    vehicleIdentificationNumber: '1FA6P8CF0N5000003',
    sku: 'N5000003',
    itemCondition: 'New',
    vehicleModelDate: '2026',
    brand: { '@type': 'Brand', name: 'Ford' },
    model: 'Mustang',
    image: 'https://pictures.dealer.com/l/lewisfordfd/9012/thumb_photo3.jpg',
    mileageFromOdometer: { '@type': 'QuantitativeValue', value: 12 },
    offers: { '@type': 'Offer', price: 47190 },
    // Group-site VDP URL: no seller id, and the host must not contain
    // another store's city — storeFor checks the WHOLE url string for
    // 'springdale' before 'fayetteville' (same precedence as the
    // worker), so a springdale-ford.com URL would win Springdale.
    url: 'https://www.lewiscars.com/new/Ford/2026-Ford-Mustang-fayetteville-1FA6P8CF0N5000003.htm'
  }
];

const ld = {
  '@context': 'https://schema.org',
  '@type': 'CollectionPage',
  description: 'Search our inventory of 3 vehicles at Lewis Automotive Group',
  about: { '@type': 'ItemList', offers: { '@type': 'AggregateOffer', itemOffered: fixtureVehicles } }
};
const html = '<!doctype html><html><head><title>SRP</title>' +
  '<script type="application/ld+json">' + JSON.stringify(ld) + '</script>' +
  '</head><body>cards…</body></html>';

const source = { site: 'www.springdale-ford.com', condition: 'new', feed: 'shared' };
const { vehicles, total } = parseCards(html, source);

assert.strictEqual(total, 3, 'total parsed from description');
assert.strictEqual(vehicles.length, 3, 'three vehicles mapped');

const [v1, v2, v3] = vehicles;

// --- vehicle 1 ---
assert.strictEqual(v1.vin, '1FTFW1E84NFA00001');
assert.strictEqual(v1.stock_number, 'NFA00001');
assert.strictEqual(v1.condition, 'new');
assert.strictEqual(v1.year, 2026);
assert.strictEqual(v1.make, 'Ford');
assert.strictEqual(v1.model, 'F-150');
assert.strictEqual(v1.trim, 'Lariat®', '&reg; decoded in trim');
assert.strictEqual(v1.title, '2026 Ford F-150 Lariat®');
assert.strictEqual(v1.price, 65495);
assert.strictEqual(v1.mileage, 0, 'new vehicle without mileage defaults to 0');
assert.strictEqual(v1.photo_url, 'https://pictures.dealer.com/s/springdalefordfd/1234/photo1.jpg', 'thumb_ stripped');
assert.strictEqual(v1.seller_id, 'springdalefordfd', 'seller @id fragment extracted');
assert.strictEqual(v1.store, 'Springdale Ford', 'store from seller map');
assert.strictEqual(v1.is_active, true);

// --- vehicle 2 ---
assert.strictEqual(v2.vin, '1C4HJXEN5MW000002');
assert.strictEqual(v2.condition, 'used');
assert.strictEqual(v2.trim, 'Unlimited Sahara');
assert.strictEqual(v2.price, null, 'residue price $129 on a used vehicle becomes null (Please Call rule)');
assert.strictEqual(v2.mileage, 45210);
assert.strictEqual(v2.seller_id, 'lewischryslerdodgecllc');
assert.strictEqual(v2.store, 'Lewis Chrysler Dodge Jeep Ram', 'seller map wins over slug');

// --- vehicle 3 ---
assert.strictEqual(v3.seller_id, null);
assert.strictEqual(v3.trim, 'GT™', '&trade; decoded in trim');
assert.strictEqual(v3.mileage, 12, 'new vehicle keeps listed mileage');
assert.strictEqual(v3.store, 'Lewis Ford Fayetteville', 'store from fayetteville slug + non-CDJR make');

// --- sanePrice spot checks (same thresholds as the worker) ---
assert.strictEqual(sanePrice(379, 'new'), null, 'new under $5,000 -> null');
assert.strictEqual(sanePrice(499, 'used'), null, 'used under $500 -> null');
assert.strictEqual(sanePrice(500, 'used'), 500);
assert.strictEqual(sanePrice(0, 'new'), null);
assert.strictEqual(sanePrice(null, 'new'), null);

// --- storeFor slug fallback: fayetteville + CDJR make ---
assert.strictEqual(
  storeFor({ make: 'Ram', vehicle_url: 'https://x/new/Ram/2026-Ram-1500-fayetteville-abc.htm' }, 'shared'),
  'Lewis Chrysler Dodge Jeep Ram'
);

console.log('parse.test.js — ALL ASSERTIONS PASSED');
console.log('  vehicle 1:', v1.title, '| $' + v1.price, '|', v1.store);
console.log('  vehicle 2:', v2.title, '| price', v2.price, '|', v2.store);
console.log('  vehicle 3:', v3.title, '| $' + v3.price, '|', v3.store);
