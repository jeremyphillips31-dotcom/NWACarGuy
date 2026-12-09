/* ------------------------------------------------------------------
   Photo blocklist — the site-side mirror of the collector's photo
   exclusions (repo/collector/collector.js, isBlockedPhotoUrl).
   KEEP THE TWO IN SYNC: same markers, same patterns.

   Why this exists (2026-12-08): a collector bug stored marketing
   graphics as vehicle photos — a red "Trade Value" button on 745
   vehicles, a "Lewis Guarantee" promo on 47 more, an AutoCheck logo
   on a few. The collector is fixed, but rows already in the database
   still carry those URLs until the next collector run replaces
   them — and no graphic on this list may EVER render as a vehicle
   photo, old row or new. Jeremy's rule: the Lewis Guarantee graphic
   never appears — his site sends traffic to him, not to the Lewis
   website.

   usablePhotos(vehicle) is the single gate every render goes
   through: it returns the vehicle's stored photos with every
   blocklisted URL removed (photo_url folded in, deduped). An empty
   result means the caller renders the honest "Photos coming —
   call / text Jeremy • 479-409-7545" fallback panel instead of an
   image.
   ------------------------------------------------------------------ */

const BLOCKED_PHOTO_MARKERS = [
  'd845a129e6e99b98b46f206731eabcfbx', // red "Trade Value" button — Ford-account page furniture
  'f45e0082a3a9fab741bc4de6ee065067',  // "Lewis Guarantee" promo graphic — never, on any vehicle
  'logo-certified-autocheck'           // AutoCheck logo (site furniture)
];

export function isBlockedPhoto(url) {
  if (!url) return true;
  const u = String(url).toLowerCase();
  for (const marker of BLOCKED_PHOTO_MARKERS) {
    if (u.includes(marker)) return true;
  }
  if (u.includes('/static/')) return true; // dealer-site furniture assets, not vehicle photos
  if (u.includes('guarantee') || u.includes('warranty')) return true; // promo graphics, incl. any future Lewis Guarantee variant
  const file = u.split('?')[0].split('/').pop() || '';
  if (file.includes('logo') || file.includes('button')) return true;
  return false;
}

export function usablePhotos(vehicle) {
  const raw = [];
  if (vehicle && Array.isArray(vehicle.photos)) raw.push(...vehicle.photos);
  if (vehicle && vehicle.photo_url) raw.push(vehicle.photo_url);
  const seen = new Set();
  const out = [];
  for (const u of raw) {
    if (typeof u !== 'string' || !u) continue;
    if (isBlockedPhoto(u) || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
  }
  return out;
}
