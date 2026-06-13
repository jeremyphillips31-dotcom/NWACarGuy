# NWA Car Guy Inventory Site

Cloudflare Pages + GitHub + Supabase starter build for an inventory site that imports Springdale Ford inventory and displays it on a mobile-friendly public website.

## What this includes

- Vite frontend for Cloudflare Pages
- Supabase vehicle and lead tables
- Public inventory cards with search/filter
- Lewis Guarantee copy logic
- Cloudflare Worker importer with a scheduled cron trigger
- Manual importer endpoint protected by a secret header

## 1. Create Supabase project

1. Create a new project at Supabase.
2. Go to SQL Editor.
3. Paste and run `supabase/schema.sql`.
4. Go to Project Settings > API.
5. Copy:
   - Project URL
   - anon public key
   - service_role key

Never put the service_role key in the frontend. It only goes in the Cloudflare Worker secrets.

## 2. Create GitHub repo

Push this folder to a new GitHub repo, for example `nwa-car-guy`.

## 3. Deploy frontend to Cloudflare Pages

1. Cloudflare Dashboard > Workers & Pages > Create > Pages.
2. Connect your GitHub repo.
3. Build command: `npm run build`
4. Build output directory: `dist`
5. Add environment variables:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
6. Deploy.
7. Add your custom domain, such as `nwacarguy.com`.

## 4. Deploy importer Worker

From the `worker` folder:

```bash
npm install
npx wrangler login
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler secret put IMPORT_SECRET
npm run deploy
```

The worker runs every 6 hours by default via this cron:

```toml
[triggers]
crons = ["15 */6 * * *"]
```

## 5. Run a manual import

After deployment, call:

```bash
curl -H "x-import-secret: YOUR_SECRET" https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/run-import
```

Then reload the website.

## Important notes

Scraping dealer websites can break when the platform changes page markup. The stronger long-term answer is an official AutoBase/CSV/XML feed. This importer is intentionally structured so the parser can be swapped out later without rebuilding the frontend.

Replace the phone number in `src/main.js` before going live.
