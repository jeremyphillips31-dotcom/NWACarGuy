# NWA Car Guy Inventory Site

Cloudflare Pages + Supabase site that displays the full Lewis Automotive
Group inventory (new and used, all four stores) on nwacarguy.com, with a
call/text CTA to Jeremy Phillips (479-409-7545) on every vehicle.

## Layout

- `site/` — Vite frontend (Cloudflare Pages). Root directory `site`,
  build command `npm run build`, output `dist`. Env vars:
  `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.
- `supabase/schema.sql` — the starter schema from the June 2026 build.
  NOTE: the live Supabase project (iiqavkzkfshellimwpmj) evolved past
  this file — check the live table definitions before migrating.
- `worker/` — Cloudflare Worker importer (cron every 6 hours). Scrapes
  the Dealer.com inventory pages for the shared Ford/CDJR feed,
  CDJR new, and Farmington; upserts into Supabase by VIN; deactivates
  vehicles that disappear. Manual trigger: `POST /import` with the
  `x-import-secret` header. Fallback: `POST /push` accepts the same
  vehicle data as JSON when the dealer sites block server-side fetches.
- `DEPLOY.md` — the account-by-account deployment steps.

## Notes

- Prices shown are the dealer sites' live online prices. No
  below-invoice claims anywhere (Arkansas law).
- Scraping can break when the dealer platform changes markup; the
  parser in `worker/src/index.js` is written defensively and the
  `/push` fallback keeps the site fed regardless.
