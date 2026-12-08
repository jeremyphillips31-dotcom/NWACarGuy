# NWA Car Guy — Inventory Collector: Install & Run Guide

The dealer websites block automated server fetching, so the inventory
for nwacarguy.com gets collected from inside a real Chrome browser —
the way it was done originally. There are three ways to run it,
easiest first. All three use the same collector (`collector.js`), so
they all produce identical results.

**How it collects (v2):** the collector's first choice is to ask each
site's own inventory data service — the same behind-the-scenes feed
the site's inventory pages use, and the same approach as the original
June 2026 setup. That service only answers requests coming from a
real browser, which is why the collector runs in Chrome. It returns
everything at once: VINs, prices, mileage, photos, **and** the
detail-page extras (engine, transmission, colors, equipment, full
photo galleries), so one run refreshes the listings and the vehicle
detail pages together. If a store's data service ever refuses, the
collector automatically falls back to reading the inventory pages the
v1 way for that store, and the run summary says so — see "inventory
via" below.

**What a successful run looks like:** a small black panel (or results
page) counts up page by page — "page 3/17 — 72 vehicles so far" — then
shows each push batch landing, and ends with a green
**DONE — collected N, pushed N vehicles to nwacarguy.com ✓**.
Each store also gets an **"inventory via:"** line. Read it like this:

- `ddc` — the data service answered. The number after it is the
  store's own vehicle count from the service itself. This is the
  normal, healthy result.
- `srp-fallback` — the data service refused, so the collector read
  the pages the v1 way instead. The data is still good; it's a
  heads-up, not an error.
- `config-missing` — the collector couldn't find that site's data
  service settings at all and used the v1 page method. **Watch for
  this on Farmington especially** (see the table note).
- `ddc-failed` — the service answered, then stopped partway; the
  vehicles collected up to that point were still pushed.
- The line may also name **UNKNOWN accounts** — a store label the
  collector didn't recognize, where it had to guess the store from
  other clues. If you ever see that, mention it; it's a one-line fix.

Roughly what to expect per source:

| Source | Vehicles | Status |
|---|---|---|
| Springdale Ford site — new | 399 | **live-verified** (the service's own count, Dec 7) |
| Springdale Ford site — used | ~339 | to be confirmed on the first v2 run |
| Lewis Chrysler Dodge Jeep Ram — new | ~148 | to be confirmed on the first v2 run |
| Lewis Farmington — new | 0 | **0 via the data service is success** — that store has no new-inventory feed of its own; its stock arrives through the other stores' feeds |

Two Farmington notes: if its line says `ddc` with 0 vehicles, that's
a clean result. If it says `config-missing`, the collection still
worked (v1 page method), but tell us — Farmington is the one store
whose data-service settings can't be looked up in advance, only
discovered from its pages at run time.

If any number is wildly off (like 0 where ~400 belongs), something
changed on that site — that's the signal to speak up, not a number to
ignore.

---

## Route 1 — Chrome extension (one click, all stores)

Best for manual runs: one click collects everything.

1. Get this `collector` folder onto your Mac (the whole folder,
   including the `extension` subfolder).
2. In Chrome, go to `chrome://extensions`.
3. Turn on **Developer mode** (switch at the top right).
4. Click **Load unpacked** and choose the `extension` folder inside
   `collector`.
5. The **NWA Car Guy Inventory Collector** appears in your extensions.
   Pin it to the toolbar if you like (puzzle-piece icon → pin).
6. To run: click the toolbar button from any tab. A results page
   opens and the collection runs — leave that tab alone until it says
   DONE (a few minutes), then close it.

## Route 2 — Bookmarklet (no install, one store at a time)

> **One-time setup still pending:** this route loads the collector
> from `https://nwacarguy.pages.dev/collector.js`. That file goes
> live when `collector.js` is copied to `site/public/collector.js` in
> a follow-up website deploy. Until then, use Route 1 or Route 3.

1. Show the bookmarks bar if it's hidden: **View → Always Show
   Bookmarks Bar** (or press ⌘⇧B).
2. Open `bookmarklet.txt` (in this folder), select the single line,
   and copy it.
3. Right-click the bookmarks bar → **Add Page…** Name it
   **Collect Inventory**. Paste the copied line as the URL and save.
   (In some Chrome versions you create any bookmark, right-click it →
   Edit, and replace the URL with the pasted line.)
4. To run: go to a dealer site (for example
   springdale-ford.com), click the **Collect Inventory** bookmark, and
   watch the black panel in the top-right corner.
5. Repeat on each site you want to collect:
   springdale-ford.com (does new + used), lewischryslerdodge.com
   (new), lewisfarmington.com (new — expect 0).
6. If the bookmark ever seems to do nothing, the site may be blocking
   outside scripts — use Route 1 instead; it doesn't have that limit.

## Route 3 — Mac nightly runner (hands-off, like the original)

Runs by itself every night at 2:30 AM and keeps a log. One-time setup:

1. Put this whole `collector` folder on your Mac at
   `~/nwacarguy/collector` (that exact spot — the schedule file
   points there; if you use a different spot, edit the three paths in
   `mac-runner/com.nwacarguy.collector.plist` to match).
2. Make sure Node is installed: open **Terminal** and run
   `node --version`. If it errors or says "command not found", install
   the LTS version from <https://nodejs.org>, then check again.
3. In Terminal:
   ```
   cd ~/nwacarguy/collector/mac-runner
   npm install
   ```
4. **Test it by hand once:**
   ```
   node runner.mjs
   ```
   It opens Chrome behind the scenes, walks the three dealer sites,
   and prints a summary per store. Expect totals close to the table
   above. (If it says the Google Chrome channel failed and the
   fallback also fails, run `npx playwright install chromium` once,
   then try again.)
5. Turn on the nightly schedule:
   ```
   cp com.nwacarguy.collector.plist ~/Library/LaunchAgents/
   launchctl load ~/Library/LaunchAgents/com.nwacarguy.collector.plist
   ```
   Done. It runs at 2:30 AM nightly; if the Mac is asleep then, it
   runs when the Mac next wakes — a run is late, never skipped.
6. **The log** is `collector.log` in the `mac-runner` folder — one
   block per night, with the per-store counts and each store's
   "inventory via" mode. To stop the nightly runs:
   `launchctl unload ~/Library/LaunchAgents/com.nwacarguy.collector.plist`.

---

### Files in this folder

- `collector.js` — the collector itself; the single source of truth.
- `extension/` — the Chrome extension (bundles a copy of the core).
- `bookmarklet.txt` — the one-line bookmarklet for Route 2.
- `mac-runner/` — the nightly runner for Route 3.
- `test/parse.test.js` — a self-check for the data mapping
  (`node test/parse.test.js`).
