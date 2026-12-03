# Deploying nwacarguy.com — the account steps

The code is finished. These are the steps that need Jeremy's own accounts
(GitHub / Supabase / Cloudflare / GoDaddy). Muse can drive the browser for
all of them; Jeremy just signs in when asked. About 20 minutes total.

## 1. Supabase (the inventory database)
1. Sign in at supabase.com (a project may already exist from June 2026 —
   check first; if one named for NWA Car Guy exists, use it).
2. If creating: New Project, any name, note the database password.
3. SQL Editor → paste and run `supabase/schema.sql` from this repo.
4. Project Settings → API → copy the Project URL, the `anon public` key,
   and the `service_role` key. The service_role key is a secret — it only
   ever goes into the Cloudflare Worker secrets, never the website code.

## 2. GitHub (the code)
- The repo already exists: github.com/jeremyphillips31-dotcom/NWACarGuy
- Muse pushes the finished code once Jeremy is signed in to GitHub in the
  browser (or provides access another way).

## 3. Cloudflare Pages (the website)
1. Cloudflare Dashboard → Workers & Pages → Create → Pages → connect the
   NWACarGuy repo.
2. Build command: `npm run build` — Root directory: `site` —
   Build output: `dist`.
3. Environment variables: `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`
   from step 1.
4. Deploy. The site goes live on a *.pages.dev address first.

## 4. Cloudflare Worker (the importer)
From the `worker/` folder (Muse can run this once Jeremy does
`npx wrangler login` in a browser):
```
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler secret put IMPORT_SECRET   (any long random string)
npx wrangler deploy
```
The Worker imports on a cron every 6 hours.

KNOWN RISK: the dealer sites sit behind Akamai bot protection. If the
Worker's fetches get blocked (403), the importer has a `/push` endpoint:
Muse collects the inventory through a real browser instead and pushes
the same data in. The website and database don't change either way.

## 5. Domain (GoDaddy)
1. In Cloudflare Pages → Custom domains → add `nwacarguy.com`.
2. Cloudflare gives DNS records; add them in GoDaddy → nwacarguy.com →
   DNS (or transfer DNS to Cloudflare — optional, later).
3. Wait for the certificate; the site is live at nwacarguy.com.

## After launch
- First import: trigger POST /import with the secret header, confirm the
  vehicle count on the site (~900+ expected across the group).
- Spot-check 5 vehicles against the dealer sites (price, miles, store).
