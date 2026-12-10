/* Node logic test for the shared collector core (../collector.js).
   Feeds parseCards a synthetic Dealer.com-shaped SRP page — a
   schema.org CollectionPage JSON-LD block with three vehicles — and
   asserts the mapped rows match worker parseCards semantics:
   VIN/stock/price/photo/seller extraction, entity decoding, the
   "Please Call" residue-price rule, and store attribution.
   A second suite covers the v2 DDC data-service mode:
   normalizeDdcItem against synthetic DDC items (June-worker-shaped),
   buildDdcBody against the springdale constants, and
   discoverDdcConfig against a fake SRP snippet.

   Run:  node collector/test/parse.test.js
*/
'use strict';
const assert = require('node:assert');
const { parseCards, sanePrice, storeFor, normalizeDdcItem, buildDdcBody, discoverDdcConfig, DDC_SITE_CONFIGS, toPushRow, isBlockedPhotoUrl, isUsablePhotoUrl, extractDdcPhotos, applySharedPhotoGuard, extractVdpPhotos, planGalleryTargets, mergeGalleryPhotos, buildPhotoUpdateRow, shouldAutoRun, runGalleryPass, storedPhotoCount, RUN_LOCK_KEY, RUN_LOCK_STALE_MS, isRunLockFresh, acquireRunLock, refreshRunLock, releaseRunLock } = require('../collector.js');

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

/* =====================================================================
   v2 — DDC data-service mode (normalizeDdcItem / buildDdcBody).
   Fixtures are synthetic DDC inventory items modeled on the June
   worker's normalizeDdcVehicle inputs: trackingPricing, an attributes
   array, account fields, equipment lists, image arrays.
   ===================================================================== */
const ddcSourceNew = { site: 'www.springdale-ford.com', condition: 'new', feed: 'shared' };
const ddcSourceCdjr = { site: 'www.lewischryslerdodge.com', condition: 'new', feed: 'cdjr' };

// --- Item A: full vehicle. Specs live ONLY in the attributes array;
// primary_image + images carry thumb_ URLs; equipment mixes strings
// and {label}/{value} objects; accountId is a Fayetteville account on
// the shared Springdale feed. ---
const itemA = {
  vin: '1FTFW1E84TFA10001',
  stockNumber: 'TFA10001',
  condition: 'New',
  year: 2026,
  make: 'Ford',
  model: 'F-150',
  trim: 'Lariat&reg;',
  trackingPricing: { internetPrice: 65495, msrp: 71000 },
  accountId: 'lewisfordfd',
  link: 'https://www.springdale-ford.com/new/Ford/2026-Ford-F-150-fayetteville-1FTFW1E84TFA10001.htm',
  primary_image: 'https://pictures.dealer.com/l/lewisfordfd/111/thumb_main.jpg',
  images: [
    'https://pictures.dealer.com/l/lewisfordfd/111/thumb_main.jpg',
    'https://pictures.dealer.com/l/lewisfordfd/111/side.jpg',
    { url: 'https://pictures.dealer.com/l/lewisfordfd/111/rear.jpg' }
  ],
  equipment: ['Heated Seats', { label: 'Navigation System' }, { value: 'Tow Package' }, 'Heated Seats'],
  attributes: [
    { name: 'engine', value: '3.5L V6 EcoBoost' },
    { name: 'transmission', value: '10-Speed Automatic' },
    { name: 'driveLine', value: '4WD' },
    { name: 'bodyStyle', value: 'Crew Cab Pickup' },
    { name: 'exteriorColor', value: 'Carbonized Gray' },
    { name: 'interiorColor', value: 'Black Onyx' }
  ]
};
const rowA = normalizeDdcItem(itemA, ddcSourceNew);
assert.strictEqual(rowA.vin, '1FTFW1E84TFA10001');
assert.strictEqual(rowA.stock_number, 'TFA10001');
assert.strictEqual(rowA.condition, 'new');
assert.strictEqual(rowA.year, 2026);
assert.strictEqual(rowA.make, 'Ford');
assert.strictEqual(rowA.model, 'F-150');
assert.strictEqual(rowA.trim, 'Lariat®', '&reg; decoded in DDC trim');
assert.strictEqual(rowA.title, '2026 Ford F-150 Lariat®');
assert.strictEqual(rowA.price, 65495);
assert.strictEqual(rowA.mileage, 0, 'new DDC vehicle without mileage defaults to 0');
assert.strictEqual(rowA.store, 'Lewis Ford Fayetteville', 'store from accountId map');
assert.strictEqual(rowA.engine, '3.5L V6 EcoBoost', 'engine from attributes array');
assert.strictEqual(rowA.transmission, '10-Speed Automatic');
assert.strictEqual(rowA.drivetrain, '4WD');
assert.strictEqual(rowA.body_style, 'Crew Cab Pickup');
assert.strictEqual(rowA.exterior_color, 'Carbonized Gray');
assert.strictEqual(rowA.interior_color, 'Black Onyx');
assert.deepStrictEqual(rowA.features, ['Heated Seats', 'Navigation System', 'Tow Package'], 'features unwrapped + deduped');
assert.strictEqual(rowA.photo_url, 'https://pictures.dealer.com/l/lewisfordfd/111/main.jpg', 'thumb_ stripped from lead photo');
assert.deepStrictEqual(rowA.photos, [
  'https://pictures.dealer.com/l/lewisfordfd/111/main.jpg',
  'https://pictures.dealer.com/l/lewisfordfd/111/side.jpg',
  'https://pictures.dealer.com/l/lewisfordfd/111/rear.jpg'
], 'photos: lead first, thumb_ stripped, {url} entries unwrapped');
assert.strictEqual(rowA.vehicle_url, 'https://www.springdale-ford.com/new/Ford/2026-Ford-F-150-fayetteville-1FTFW1E84TFA10001.htm');
assert.strictEqual(rowA.is_active, true);
assert.ok(!('msrp' in rowA), 'msrp is never emitted (PostgREST would reject it)');
assert.ok(!('rawDdcId' in rowA), 'rawDdcId is never emitted');
// The /push shape: internal attribution fields stripped by toPushRow.
const pushedA = toPushRow(rowA);
assert.ok(!('account_id' in pushedA), 'account_id stripped before push');
assert.ok(!('account_name' in pushedA), 'account_name stripped before push');
assert.strictEqual(pushedA.store, 'Lewis Ford Fayetteville', 'store survives the strip');
assert.strictEqual(pushedA.price, 65495);

// --- Item B: "Please Call" residue price in trackingPricing, used,
// CDJR account. The $129 residue must NOT survive sanePrice. ---
const itemB = {
  vin: '1C4HJXEN5TW200002',
  stockNumber: 'TW200002',
  type: 'Used',
  year: 2021,
  make: 'Jeep',
  model: 'Wrangler',
  trackingPricing: { internetPrice: 129 },
  accountId: 'lewischryslerdodgecllc',
  mileage: 45210
};
const rowB = normalizeDdcItem(itemB, ddcSourceCdjr);
assert.strictEqual(rowB.condition, 'used', 'condition from item.type');
assert.strictEqual(rowB.price, null, 'residue internetPrice $129 on a used vehicle becomes null');
assert.strictEqual(rowB.store, 'Lewis Chrysler Dodge Jeep Ram', 'store from CDJR accountId');
assert.strictEqual(rowB.mileage, 45210);

// --- Item B2: the residue must not shadow a real price further down
// June's candidate chain either. ---
const itemB2 = {
  vin: '1C4HJXEN5TW200099',
  stockNumber: 'TW200099',
  type: 'Used',
  year: 2022,
  make: 'Jeep',
  model: 'Gladiator',
  trackingPricing: { internetPrice: 129 },
  askingPrice: 38995,
  accountId: 'lewischryslerdodgecllc'
};
assert.strictEqual(normalizeDdcItem(itemB2, ddcSourceCdjr).price, 38995, 'real askingPrice wins over residue internetPrice');

// --- Item C: identity lives only in attributes / trackingAttributes;
// no accountId — the store must come from the patterned accountName. ---
const itemC = {
  attributes: [
    { name: 'vin', value: '1FA6P8CF0T5300003' },
    { name: 'stockNumber', value: 'T5300003' },
    { name: 'year', value: '2026' },
    { name: 'accountName', value: 'Lewis Ford of Fayetteville' }
  ],
  trackingAttributes: [
    { name: 'make', value: 'Ford' },
    { name: 'model', value: 'Mustang' }
  ]
};
const rowC = normalizeDdcItem(itemC, ddcSourceNew);
assert.strictEqual(rowC.vin, '1FA6P8CF0T5300003', 'vin from attributes');
assert.strictEqual(rowC.stock_number, 'T5300003', 'stock from attributes');
assert.strictEqual(rowC.year, 2026, 'year from attributes');
assert.strictEqual(rowC.make, 'Ford', 'make from trackingAttributes');
assert.strictEqual(rowC.model, 'Mustang');
assert.strictEqual(rowC.account_id, null);
assert.strictEqual(rowC.store, 'Lewis Ford Fayetteville', 'store from patterned accountName (lewis ford + fayetteville)');
assert.strictEqual(rowC.condition, 'new', 'unknown condition falls back to the source condition');
assert.strictEqual(rowC.mileage, 0);

// --- No VIN -> no row. ---
assert.strictEqual(normalizeDdcItem({ make: 'Ford', model: 'F-150' }, ddcSourceNew), null, 'item without a VIN maps to null');

// --- Item D: used mileage arrives only as an attribute display
// string with a thousands separator; it must be emitted as an int. ---
const ddcSourceUsed = { site: 'www.springdale-ford.com', condition: 'used', feed: 'shared' };
const itemD = {
  vin: '1FTFW1E84MFA40004',
  stockNumber: 'MFA40004',
  type: 'Used',
  year: 2021,
  make: 'Ford',
  model: 'F-150',
  attributes: [
    { name: 'mileage', displayValue: '12,345' }
  ]
};
const rowD = normalizeDdcItem(itemD, ddcSourceUsed);
assert.strictEqual(rowD.condition, 'used');
assert.strictEqual(rowD.mileage, 12345, 'formatted attribute mileage is emitted as an integer');

// --- Item E: an unparseable used mileage must become null, never the
// raw string (which would poison the integer column on upsert). ---
const itemE = {
  vin: '1FTFW1E84MFA50005',
  stockNumber: 'MFA50005',
  type: 'Used',
  year: 2020,
  make: 'Ford',
  model: 'F-150',
  attributes: [
    { name: 'mileage', displayValue: 'Unknown' }
  ]
};
const rowE = normalizeDdcItem(itemE, ddcSourceUsed);
assert.strictEqual(rowE.mileage, null, 'unparseable used mileage is emitted as null');

// --- buildDdcBody: June's shape, springdale constants. ---
const springdaleCfg = DDC_SITE_CONFIGS['www.springdale-ford.com'];
const bodyNew = buildDdcBody(springdaleCfg, 'new', 0);
assert.strictEqual(bodyNew.siteId, 'springdalefordfd');
assert.strictEqual(bodyNew.pageId, 'springdalefordfd_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_NEW_V1_1');
assert.strictEqual(bodyNew.pageAlias, 'INVENTORY_LISTING_DEFAULT_AUTO_NEW');
assert.strictEqual(bodyNew.preferences['listing.config.id'], 'auto-new');
assert.deepStrictEqual(bodyNew.inventoryParameters.start, ['0']);
assert.strictEqual(bodyNew.preferences.facetInstanceId, 'INVENTORY_LISTING_DEFAULT_AUTO_NEW:inventory-listing1_1409943706');
const bodyUsed = buildDdcBody(springdaleCfg, 'used', 24);
assert.strictEqual(bodyUsed.pageId, 'springdalefordfd_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_USED_V1_1');
assert.strictEqual(bodyUsed.pageAlias, 'INVENTORY_LISTING_DEFAULT_AUTO_USED');
assert.strictEqual(bodyUsed.preferences['listing.config.id'], 'auto-used');
assert.deepStrictEqual(bodyUsed.inventoryParameters.start, ['24']);

// --- discoverDdcConfig: pageIds + facet suffix out of page HTML. ---
const fakeSrp = '<html><script>var cfg = { pageId: "lewischryslerdodgecllc_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_NEW_V1_1", facet: "INVENTORY_LISTING_DEFAULT_AUTO_NEW:inventory-listing1_999" };</script></html>';
const discovered = discoverDdcConfig(fakeSrp);
assert.strictEqual(discovered.siteId, 'lewischryslerdodgecllc');
assert.strictEqual(discovered.pageIdNew, 'lewischryslerdodgecllc_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_NEW_V1_1');
assert.strictEqual(discovered.pageIdUsed, 'lewischryslerdodgecllc_SITEBUILDER_INVENTORY_SEARCH_RESULTS_AUTO_USED_V1_1', 'missing pageId derived by pattern');
assert.strictEqual(discovered.facetSuffix, '999');
assert.strictEqual(discoverDdcConfig('<html>no widget here</html>'), null);

/* =====================================================================
   Photo fix (2026-12-08). Fixtures are shaped on the REAL DDC items
   preserved in the vehicles table's raw_data: photo entries are
   {id, alt, title, uri, provider} objects — the URL lives in `uri`.
   ===================================================================== */
const TRADE_BUTTON = 'https://pictures.dealer.com/l/lewisfordfd/1630/d845a129e6e99b98b46f206731eabcfbx.jpg';
const GUARANTEE = 'https://pictures.dealer.com/l/lewischryslerdodgecllc/1148/f45e0082a3a9fab741bc4de6ee065067x.jpg';
const AUTOCHECK = 'https://www.springdale-ford.com/static/v8/global/images/franchise/white/logo-certified-autocheck.png';

// --- Blocklist units: known graphics blocked (hash match survives a
// CDN path change); a real vehicle photo passes. ---
assert.strictEqual(isBlockedPhotoUrl(TRADE_BUTTON), true, 'Trade Value button blocked');
assert.strictEqual(isBlockedPhotoUrl(GUARANTEE), true, 'Lewis Guarantee graphic blocked');
assert.strictEqual(isBlockedPhotoUrl('https://pictures.dealer.com/some/other/path/f45e0082a3a9fab741bc4de6ee065067x.jpg'), true, 'guarantee hash blocked under a different CDN path');
assert.strictEqual(isBlockedPhotoUrl(AUTOCHECK), true, 'AutoCheck logo blocked');
assert.strictEqual(isUsablePhotoUrl('https://pictures.dealer.com/l/lewisfordfd/0489/01a2c0f50a1dbf7ffdc4cd9e11ed9f55x.jpg'), true, 'real photo usable');
assert.strictEqual(isUsablePhotoUrl(TRADE_BUTTON), false, 'button is not a usable photo');

// --- Item F: the diagnosed failure. The wrong/graphic field
// (item.image, plus a button structure) points at the Trade Value
// button; the real photos are June-shaped {uri} entries in images.
// The resolver must land on the real photos, button nowhere. ---
const itemF = {
  vin: '1FTFW1E84TFA60006',
  stockNumber: 'TFA60006',
  condition: 'New',
  year: 2026,
  make: 'Ford',
  model: 'F-150',
  accountId: 'lewisfordfd',
  image: TRADE_BUTTON,
  inventoryButtons: [{ btnLabel: 'tradepending-trade', image: TRADE_BUTTON }],
  images: [
    { id: '0', alt: '2026 Ford F-150', title: '2026 Ford F-150', uri: 'https://pictures.dealer.com/l/lewisfordfd/0489/aaaa1111bbbb2222cccc3333dddd4444x.jpg', provider: 'ACTUAL_PHOTO' },
    { id: '1', alt: '2026 Ford F-150', title: '2026 Ford F-150', uri: 'https://pictures.dealer.com/l/lewisfordfd/0489/eeee5555ffff6666aaaa7777bbbb8888x.jpg', provider: 'ACTUAL_PHOTO' }
  ]
};
const rowF = normalizeDdcItem(itemF, ddcSourceNew);
assert.strictEqual(rowF.photo_url, 'https://pictures.dealer.com/l/lewisfordfd/0489/aaaa1111bbbb2222cccc3333dddd4444x.jpg', '{uri} entries resolve; lead photo is the first real photo');
assert.deepStrictEqual(rowF.photos, [
  'https://pictures.dealer.com/l/lewisfordfd/0489/aaaa1111bbbb2222cccc3333dddd4444x.jpg',
  'https://pictures.dealer.com/l/lewisfordfd/0489/eeee5555ffff6666aaaa7777bbbb8888x.jpg'
], 'photos come from the images array, in payload order');
assert.ok(!JSON.stringify(rowF).includes('d845a129'), 'Trade Value button appears nowhere in the row');

// --- Item G: the Lewis Guarantee graphic is the ONLY candidate
// (new CDJR). Jeremy's rule: no photo at all beats the graphic. ---
const itemG = {
  vin: '1C4HJXEN5TW700007',
  stockNumber: 'TW700007',
  condition: 'New',
  year: 2026,
  make: 'Jeep',
  model: 'Wrangler',
  accountId: 'lewischryslerdodgecllc',
  images: [{ id: '0', uri: GUARANTEE, provider: 'DEALER' }]
};
const rowG = normalizeDdcItem(itemG, ddcSourceCdjr);
assert.strictEqual(rowG.photo_url, null, 'guarantee-only vehicle gets photo_url null');
assert.strictEqual(rowG.photos, null, 'guarantee-only vehicle gets photos null (clears any stored graphic)');

// --- Item H: the AutoCheck logo as the only candidate (thumbnail,
// /static/ asset) -> no photo. ---
const itemH = {
  vin: '1FTFW1E84TFA80008',
  stockNumber: 'TFA80008',
  condition: 'New',
  year: 2026,
  make: 'Ford',
  model: 'F-150',
  accountId: 'springdalefordfd',
  thumbnail: AUTOCHECK
};
const rowH = normalizeDdcItem(itemH, ddcSourceNew);
assert.strictEqual(rowH.photo_url, null, 'AutoCheck-logo-only vehicle gets no photo');
assert.strictEqual(rowH.photos, null);

// --- Item I: real photos filed under a differently-named array
// (media / a nested galleryImages) with NO images field — the deep
// harvest must still find them (appraisal photos may live outside
// the merchandising slot). ---
const itemI = {
  vin: '1FTFW1E84TFA90009',
  stockNumber: 'TFA90009',
  type: 'Used',
  year: 2023,
  make: 'Ford',
  model: 'F-150',
  accountId: 'lewisfordfd',
  media: [{ uri: 'https://pictures.dealer.com/l/lewisfordfd/0512/11112222333344445555666677778888x.jpg', provider: 'ACTUAL_PHOTO' }],
  details: { galleryImages: [{ uri: 'https://pictures.dealer.com/l/lewisfordfd/0512/99990000aaaabbbbccccddddeeeeffffx.jpg' }] }
};
const rowI = normalizeDdcItem(itemI, ddcSourceUsed);
assert.deepStrictEqual(rowI.photos, [
  'https://pictures.dealer.com/l/lewisfordfd/0512/11112222333344445555666677778888x.jpg',
  'https://pictures.dealer.com/l/lewisfordfd/0512/99990000aaaabbbbccccddddeeeeffffx.jpg'
], 'photos harvested from media + nested gallery arrays');
assert.strictEqual(extractDdcPhotos(itemI, 'https://www.springdale-ford.com').length, 2, 'extractDdcPhotos agrees');

// --- Shared-photo guard: a URL on 6+ VINs is a graphic and is
// dropped from every row; a URL on exactly 5 VINs stays; a row
// mixing a shared URL with a unique photo re-leads to the unique. ---
function guardRow(vin, urls) {
  return normalizeDdcItem({
    vin: vin, stockNumber: vin.slice(-6), condition: 'New', year: 2026, make: 'Ford', model: 'F-150',
    accountId: 'lewisfordfd',
    images: urls.map((u, i) => ({ id: String(i), uri: u, provider: 'ACTUAL_PHOTO' }))
  }, ddcSourceNew);
}
const SHARED6 = 'https://pictures.dealer.com/l/lewisfordfd/0777/shared0000shared0000shared0000x.jpg';
const SHARED5 = 'https://pictures.dealer.com/l/lewisfordfd/0777/five00000five00000five00000x.jpg';
const UNIQUE1 = 'https://pictures.dealer.com/l/lewisfordfd/0777/unique1111unique1111unique1111x.jpg';
const guardRows = [];
for (let n = 0; n < 6; n++) guardRows.push(guardRow('1FTFW1E84TGB1000' + n, [SHARED6]));
guardRows.push(guardRow('1FTFW1E84TGB10006', [SHARED6, UNIQUE1])); // 7th VIN on SHARED6 + a unique photo
for (let n = 0; n < 5; n++) guardRows.push(guardRow('1FTFW1E84TGB2000' + n, [SHARED5]));
const guardResult = applySharedPhotoGuard(guardRows);
assert.strictEqual(guardResult.droppedUrls, 1, 'exactly the 6+ VIN URL is dropped');
assert.strictEqual(guardResult.affectedVehicles, 7, 'all 7 rows carrying the shared URL are touched');
for (let n = 0; n < 6; n++) {
  assert.strictEqual(guardRows[n].photo_url, null, 'shared-only row ' + n + ' loses its "photo"');
  assert.strictEqual(guardRows[n].photos, null);
}
assert.deepStrictEqual(guardRows[6].photos, [UNIQUE1], 'mixed row keeps its unique photo');
assert.strictEqual(guardRows[6].photo_url, UNIQUE1, 'mixed row re-leads to the unique photo');
for (let n = 7; n < 12; n++) {
  assert.strictEqual(guardRows[n].photo_url, SHARED5, 'URL on exactly 5 VINs is kept (row ' + n + ')');
}

/* ---- v1.2.0: gallery pass (VDP extraction, merge safety, targets) ---- */
const VDP_VIN = '1FTFW1E84VDP00001';
const GX1 = 'https://pictures.dealer.com/l/lewisfordfd/1111/aaaa1111aaaa1111aaaa1111x.jpg';
const GX2 = 'https://pictures.dealer.com/l/lewisfordfd/1111/bbbb2222bbbb2222bbbb2222x.jpg';
const GX3 = 'https://pictures.dealer.com/l/lewisfordfd/1111/cccc3333cccc3333cccc3333x.jpg';
const GX_CAROUSEL1 = 'https://pictures.dealer.com/l/lewisfordfd/2222/zzzz9999zzzz9999zzzz9999x.jpg';
const GX_TRADE_BUTTON = 'https://pictures.dealer.com/l/lewisfordfd/1630/d845a129e6e99b98b46f206731eabcfbx.jpg';
const GX_GUARANTEE = 'https://pictures.dealer.com/l/lewischryslerdodgecllc/1148/f45e0082a3a9fab741bc4de6ee065067x.jpg';
const vdpHtml = '<html><head><script type="application/ld+json">' + JSON.stringify({
  '@context': 'https://schema.org', '@type': 'Car',
  vehicleIdentificationNumber: VDP_VIN,
  image: ['https://pictures.dealer.com/l/lewisfordfd/1111/thumb_aaaa1111aaaa1111aaaa1111x.jpg', GX2, { '@type': 'ImageObject', url: GX3 }]
}) + '</script></head><body>'
  + '<img src="' + GX_CAROUSEL1 + '"><img src="' + GX_TRADE_BUTTON + '"><img src="' + GX_GUARANTEE + '">'
  + '</body></html>';
const galPhotos = extractVdpPhotos(vdpHtml, { vin: VDP_VIN });
assert.deepStrictEqual(galPhotos, [GX1, GX2, GX3], 'structured gallery wins: JSON-LD photos only, thumb_ stripped, ImageObject unwrapped');
assert.ok(!galPhotos.includes(GX_CAROUSEL1), 'similar-vehicle carousel photo is NOT swept in when structured data has the gallery');
assert.ok(!galPhotos.includes(GX_TRADE_BUTTON) && !galPhotos.includes(GX_GUARANTEE), 'blocklist graphics excluded from the harvest');

// Fallback: no JSON-LD -> June sweep, cleaned (query stripped,
// duplicates out, logo + guarantee + thumbnail paths dropped).
const sweepHtml = '<html><body>'
  + '<img src="' + GX1 + '?v=2"><img src="' + GX1 + '"><img src="' + GX2 + '">'
  + '<img src="' + GX_GUARANTEE + '"><img src="https://pictures.dealer.com/l/lewisfordfd/1111/logo-store.png">'
  + '<img src="https://pictures.dealer.com/l/lewisfordfd/1111/thumbnail_tiny.jpg">'
  + '</body></html>';
assert.deepStrictEqual(extractVdpPhotos(sweepHtml, { vin: VDP_VIN }), [GX1, GX2], 'fallback sweep: cleaned, deduped, blocklisted');

// Merge safety: a worse harvest never replaces a better stored set.
const storedOne = [GX1];
const mergedUp = mergeGalleryPhotos(storedOne, [GX1, GX2, GX3]);
assert.strictEqual(mergedUp.improved, true, 'larger harvest improves');
assert.deepStrictEqual(mergedUp.photos, [GX1, GX2, GX3]);
const storedFive = [GX1, GX2, GX3, GX_CAROUSEL1, 'https://pictures.dealer.com/l/lewisfordfd/1111/dddd4444dddd4444dddd4444x.jpg'];
const mergedDown = mergeGalleryPhotos(storedFive, [GX2]);
assert.strictEqual(mergedDown.improved, false, 'smaller harvest does NOT replace a bigger stored set');
assert.deepStrictEqual(mergedDown.photos, storedFive, 'stored set kept verbatim');
const mergedLead = mergeGalleryPhotos([GX3], [GX1, GX2]);
assert.strictEqual(mergedLead.photos[0], GX3, 'stored lead photo preserved at the front when the harvest lacks it');

// Targets + update rows.
const targetRows = [
  { vin: 'V1', vehicle_url: 'https://x/1.htm', photo_url: GX1, photos: [GX1] },
  { vin: 'V2', vehicle_url: 'https://x/2.htm', photo_url: GX1, photos: storedFive },
  { vin: 'V3', vehicle_url: null, photo_url: null, photos: null },
  { vin: 'V4', vehicle_url: 'https://x/4.htm', photo_url: null, photos: null }
];
assert.deepStrictEqual(planGalleryTargets(targetRows).map(r => r.vin), ['V1', 'V4'], 'targets: thin + has URL only');
const updRow = buildPhotoUpdateRow({ vin: 'V1', store: 'Springdale Ford', price: 999 }, [GX1, GX2]);
assert.deepStrictEqual(Object.keys(updRow).sort(), ['is_active', 'photo_url', 'photos', 'store', 'vin'], 'photo update row touches photo fields only');
assert.strictEqual(updRow.photo_url, GX1);
assert.strictEqual(storedPhotoCount({ photos: [GX1, GX2] }), 2);
assert.strictEqual(storedPhotoCount({ photo_url: GX1 }), 1);
assert.strictEqual(storedPhotoCount({}), 0);

/* ---- v1.2.0: auto-run catch-up decision ---- */
const H = 60 * 60 * 1000;
const NOW = 10 * 24 * H;
assert.deepStrictEqual(shouldAutoRun({ enabled: false, lastSuccessAt: null, now: NOW }), { run: false, reason: 'disabled' });
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: null, now: NOW }), { run: true, reason: 'never-ran' }, 'never ran -> run');
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: NOW - 23 * H, now: NOW }), { run: true, reason: 'stale' }, 'stale (>22h) -> run');
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: NOW - 21 * H, now: NOW }), { run: false, reason: 'fresh' }, '21h old with a 22h bar -> skip (fresh)');
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: NOW - 1 * H, now: NOW }), { run: false, reason: 'recent' }, 'inside the minimum interval -> skip (recent)');
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: NOW - 21 * H, now: NOW, staleAfterMs: 20.5 * H }), { run: true, reason: 'stale' }, 'explicit bar: 21h old under a 20.5h bar -> run');

/* ---- v1.2.2: cross-run overlap lock ---- */
assert.strictEqual(RUN_LOCK_KEY, 'nwaRunLock', 'lock lives under the shared storage key');
assert.strictEqual(RUN_LOCK_STALE_MS, 3 * 60 * 1000, 'staleness window is 3 minutes');
assert.strictEqual(isRunLockFresh(null, NOW), false, 'no stamp -> not locked');
assert.strictEqual(isRunLockFresh({ heartbeatAt: 'soon' }, NOW), false, 'malformed stamp -> not locked');

// First start on an empty lock succeeds and stamps token/kind/times.
const firstAcquire = acquireRunLock(null, { token: 'tok-a', kind: 'harvest', now: NOW });
assert.strictEqual(firstAcquire.acquired, true, 'first acquire succeeds on an empty lock');
assert.strictEqual(firstAcquire.tookOver, false, 'empty lock is not a takeover');
assert.deepStrictEqual(firstAcquire.lock, { token: 'tok-a', kind: 'harvest', startedAt: NOW, heartbeatAt: NOW });

// A second start is refused while the heartbeat is fresh.
const refused = acquireRunLock(firstAcquire.lock, { token: 'tok-b', kind: 'collect', now: NOW + 60 * 1000 });
assert.strictEqual(refused.acquired, false, 'second start refused while a run is live');
assert.strictEqual(refused.reason, 'locked');
assert.strictEqual(refused.heldBy.token, 'tok-a', 'refusal names the current holder');

// The owner re-stamping (collect chained into a harvest) keeps
// the original start time and just refreshes the beat.
const restamp = acquireRunLock(firstAcquire.lock, { token: 'tok-a', kind: 'harvest', now: NOW + 5000 });
assert.strictEqual(restamp.acquired, true, 'owner may re-stamp its own lock');
assert.strictEqual(restamp.lock.startedAt, NOW, 're-stamp preserves startedAt');
assert.strictEqual(restamp.lock.heartbeatAt, NOW + 5000);

// Heartbeats keep a long run alive: beat every 30s for 30 minutes
// and a rival start stays refused the whole time.
let liveLock = firstAcquire.lock;
for (let t = NOW + 30000; t <= NOW + 30 * 60 * 1000; t += 30000) {
  const beat = refreshRunLock(liveLock, 'tok-a', t);
  assert.ok(beat, 'owner heartbeat accepted at +' + ((t - NOW) / 60000) + 'min');
  assert.strictEqual(beat.startedAt, NOW, 'heartbeat preserves the start time');
  assert.strictEqual(beat.heartbeatAt, t);
  liveLock = beat;
  assert.strictEqual(isRunLockFresh(liveLock, t), true, 'lock still fresh right after a beat');
  assert.strictEqual(acquireRunLock(liveLock, { token: 'tok-b', now: t }).acquired, false, 'rival still refused mid-run at +' + ((t - NOW) / 60000) + 'min');
}
assert.strictEqual(refreshRunLock(liveLock, 'tok-b', NOW), null, 'a non-owner heartbeat is ignored');

// Once the beats stop, the stamp goes stale and the next start
// takes over — a dead run can never deadlock the collector.
const afterDeath = NOW + 30 * 60 * 1000 + RUN_LOCK_STALE_MS + 1000;
assert.strictEqual(isRunLockFresh(liveLock, afterDeath), false, 'silent stamp is stale after the window');
const takeover = acquireRunLock(liveLock, { token: 'tok-b', kind: 'collect', now: afterDeath });
assert.strictEqual(takeover.acquired, true, 'start allowed after the stamp goes stale');
assert.strictEqual(takeover.tookOver, true, 'replacing a dead stamp is reported as a takeover');
assert.strictEqual(takeover.lock.startedAt, afterDeath, 'takeover starts a fresh stamp');

// Release: only the owner may clear the lock, and a cleared lock
// frees the next start immediately.
assert.strictEqual(releaseRunLock(takeover.lock, 'tok-a'), false, 'non-owner cannot release');
assert.strictEqual(releaseRunLock(takeover.lock, 'tok-b'), true, 'owner release is recognized');
assert.strictEqual(releaseRunLock(null, 'tok-b'), false, 'nothing to release on an empty lock');
assert.strictEqual(acquireRunLock(null, { token: 'tok-c', now: afterDeath }).acquired, true, 'cleared lock -> next start proceeds');

// The scheduler path honors the lock too: shouldAutoRun refuses
// while a stamp is fresh (even when a run is otherwise due) and
// ignores a stale one.
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: null, now: NOW + 1000, runLock: firstAcquire.lock }), { run: false, reason: 'locked' }, 'auto-run blocked while a run is live');
assert.deepStrictEqual(shouldAutoRun({ enabled: true, lastSuccessAt: null, now: afterDeath, runLock: liveLock }), { run: true, reason: 'never-ran' }, 'stale lock does not block auto-run');
assert.deepStrictEqual(shouldAutoRun({ enabled: false, lastSuccessAt: null, now: NOW, runLock: firstAcquire.lock }), { run: false, reason: 'disabled' }, 'disabled still wins over the lock');

/* ---- v1.2.0: gallery pass end-to-end (fixture fetcher) ---- */
(async function () {
  const passVehicles = [
    { vin: 'PV1', stock_number: 'P1', vehicle_url: 'https://x/p1.htm', photo_url: GX1, photos: [GX1], store: 'Springdale Ford' },
    { vin: 'PV2', stock_number: 'P2', vehicle_url: 'https://x/p2.htm', photo_url: GX2, photos: [GX2], store: 'Springdale Ford' },
    { vin: 'PV3', stock_number: 'P3', vehicle_url: null, photo_url: null, photos: null, store: 'Springdale Ford' }
  ];
  const passHtml = '<html><head><script type="application/ld+json">' + JSON.stringify({
    '@type': 'Car', vehicleIdentificationNumber: 'PV1', image: [GX1, GX2, GX3]
  }) + '</script></head><body></body></html>';
  const g = await runGalleryPass(passVehicles, {
    push: false, sleep: async () => {},
    fetchVdpHtml: async (url) => {
      if (url.includes('p1')) return passHtml;
      throw new Error('HTTP 404');
    }
  });
  assert.strictEqual(g.targets, 2, 'two thin vehicles with URLs targeted');
  assert.strictEqual(g.visited, 1);
  assert.strictEqual(g.filled, 1, 'one gallery filled');
  assert.strictEqual(g.failures.length, 1, 'one failure recorded');
  assert.strictEqual(g.failures[0].stock_number, 'P2', 'failure listed by stock number');
  assert.strictEqual(g.skippedNoUrl, 1);
  assert.strictEqual(passVehicles[0].photos.length, 3, 'vehicle row updated in place with the gallery');
  assert.strictEqual(g.medianPhotosAfter, 1, 'median across [3,1,0] is 1');

  // Circuit breaker: five consecutive failures stop the pass.
  const failVehicles = [1, 2, 3, 4, 5, 6, 7].map(n => ({
    vin: 'FV' + n, stock_number: 'F' + n, vehicle_url: 'https://x/f' + n + '.htm', photo_url: GX1, photos: [GX1]
  }));
  const gb = await runGalleryPass(failVehicles, {
    push: false, sleep: async () => {},
    fetchVdpHtml: async () => { throw new Error('HTTP 503'); }
  });
  assert.strictEqual(gb.stoppedEarly, true, 'breaker stops the pass');
  assert.strictEqual(gb.failures.length, 5, 'breaker trips at 5 consecutive failures, remaining vehicles untouched');

  /* ---- v1.2.1: chunked gallery writes (banked flushes) ---- */
  // pushVehicles calls the global fetch; stub it to observe every
  // POST the pass makes. A flush is <= 25 rows — well under
  // pushVehicles' own 100-row batches — so one flush is exactly one
  // POST unless a retry intervenes.
  const realFetch = global.fetch;
  function stubFetch(handler) {
    const calls = [];
    global.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      return handler(calls.length, body);
    };
    return calls;
  }
  const okJson = (json) => ({ ok: true, status: 200, json: async () => json });
  function improvingFleet(prefix, count) {
    const vehicles = [];
    const htmlByUrl = {};
    for (let n = 1; n <= count; n++) {
      const vin = prefix + n;
      const url = 'https://x/vdp/' + vin + '.htm';
      vehicles.push({ vin: vin, stock_number: prefix + 'S' + n, vehicle_url: url, photo_url: GX1, photos: [GX1], store: 'Springdale Ford' });
      htmlByUrl[url] = '<html><head><script type="application/ld+json">' + JSON.stringify({
        '@type': 'Car', vehicleIdentificationNumber: vin, image: [GX1, GX2, GX3]
      }) + '</script></head><body></body></html>';
    }
    return { vehicles: vehicles, htmlByUrl: htmlByUrl };
  }

  // (a) 60 improving vehicles -> the push path is called per flush
  // with chunk sizes 25 / 25 / 10, and the flush progress events
  // report the running banked total.
  {
    const fleet = improvingFleet('C', 60);
    const calls = stubFetch(async () => okJson({}));
    const events = [];
    const gc = await runGalleryPass(fleet.vehicles, {
      sleep: async () => {},
      fetchVdpHtml: async (url) => fleet.htmlByUrl[url]
    }, (evt) => events.push(evt));
    assert.deepStrictEqual(calls.map(b => b.length), [25, 25, 10], 'push called per flush with chunk sizes 25 / 25 / 10');
    assert.strictEqual(gc.filled, 60);
    assert.strictEqual(gc.updates, 60, 'summary counts every generated update row');
    assert.strictEqual(gc.pushed, 60, 'summary pushed accumulates across flushes');
    const flushes = events.filter(e => e.type === 'gallery-flush');
    assert.deepStrictEqual(flushes.map(f => f.updates), [25, 25, 10], 'one flush event per flush');
    assert.deepStrictEqual(flushes.map(f => f.banked), [25, 50, 60], 'flush events report the running banked total');
  }

  // (b) The breaker stops the pass, but chunks banked before the
  // stop are already pushed and the remainder gathered so far is
  // flushed on the way out — nothing is held hostage to the end.
  {
    const fleet = improvingFleet('B', 30);
    const failers = [1, 2, 3, 4, 5, 6].map(n => ({
      vin: 'BF' + n, stock_number: 'BF' + n, vehicle_url: 'https://x/vdp/BF' + n + '.htm', photo_url: GX1, photos: [GX1]
    }));
    const calls = stubFetch(async () => okJson({}));
    const gbk = await runGalleryPass(fleet.vehicles.concat(failers), {
      sleep: async () => {},
      fetchVdpHtml: async (url) => {
        if (fleet.htmlByUrl[url]) return fleet.htmlByUrl[url];
        throw new Error('HTTP 503');
      }
    });
    assert.strictEqual(gbk.stoppedEarly, true, 'breaker still stops the pass');
    assert.strictEqual(gbk.failures.length, 5, 'breaker trips at 5 consecutive failures');
    assert.deepStrictEqual(calls.map(b => b.length), [25, 5], 'earlier chunk banked mid-run; remainder flushed on the early stop');
    assert.strictEqual(gbk.pushed, 30, 'all 30 filled galleries reached the site despite the early stop');
  }

  // (c) Pushed / rejected / failure totals accumulate across
  // flushes: flush 1 is partially rejected by the importer, flush 2
  // fails outright (both attempts), flush 3 is clean.
  {
    const fleet = improvingFleet('R', 60);
    const calls = stubFetch(async (callNo, body) => {
      if (callNo === 1) return okJson({ pushed: 24, failed: [{ vin: 'R7', error: 'row rejected by importer' }] });
      if (callNo === 2 || callNo === 3) return { ok: false, status: 500, json: async () => ({}) };
      return okJson({ pushed: body.length });
    });
    const gr = await runGalleryPass(fleet.vehicles, {
      sleep: async () => {},
      fetchVdpHtml: async (url) => fleet.htmlByUrl[url]
    });
    assert.strictEqual(calls.length, 4, 'three flushes, one retried: 4 POSTs total');
    assert.strictEqual(gr.pushed, 34, 'pushed accumulates: 24 + 0 (failed flush) + 10');
    assert.strictEqual(gr.pushRejected.length, 1, 'rejected rows accumulate across flushes');
    assert.strictEqual(gr.pushRejected[0].vin, 'R7');
    assert.strictEqual(gr.pushFailures.length, 1, 'failed flush recorded once');
    assert.strictEqual(gr.pushFailures[0].count, 25, 'failed flush carried its 25 rows');
    assert.strictEqual(gr.updates, 60, 'updates counts generated rows regardless of push outcome');
  }
  global.fetch = realFetch;

  console.log('parse.test.js — ALL ASSERTIONS PASSED');
})().catch(e => { console.error(e); process.exit(1); });
console.log('  vehicle 1:', v1.title, '| $' + v1.price, '|', v1.store);
console.log('  vehicle 2:', v2.title, '| price', v2.price, '|', v2.store);
console.log('  vehicle 3:', v3.title, '| $' + v3.price, '|', v3.store);
console.log('  DDC item A:', rowA.title, '| $' + rowA.price, '|', rowA.store, '| photos:', rowA.photos.length, '| features:', rowA.features.length);
console.log('  DDC item B:', rowB.title, '| price', rowB.price, '|', rowB.store);
console.log('  DDC item C:', rowC.title, '| store via accountName:', rowC.store);
console.log('  DDC item D mileage:', rowD.mileage, '| DDC item E mileage:', rowE.mileage);
