# NWA Car Guy — Inventory Collector: Install & Run Guide

The dealer websites block automated server fetching, so the inventory
for nwacarguy.com gets collected from inside a real Chrome browser —
the way it was done originally. The collector reads each store's
inventory pages, gathers every vehicle, and pushes them to the
website's database. There are three ways to run it, easiest first.
All three use the same collector (`collector.js`), so they all produce
identical results.

**What a successful run looks like:** a small black panel (or results
page) counts up page by page — "page 3/17 — 72 vehicles so far" — then
shows each push batch landing, and ends with a green
**DONE — collected N, pushed N vehicles to nwacarguy.com ✓**.
Roughly what to expect per source (December 2026 numbers — they'll
drift as inventory changes):

| Source | Vehicles (approx.) |
|---|---|
| Springdale Ford site — new | ~399 |
| Springdale Ford site — used | ~339 |
| Lewis Chrysler Dodge Jeep Ram — new | ~148 |
| Lewis Farmington — new | 0 (normal — that store's stock comes through the other feeds) |

If a number is wildly off (like 0 where ~400 belongs), something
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
   block per night, with the per-store counts. To stop the nightly
   runs: `launchctl unload ~/Library/LaunchAgents/com.nwacarguy.collector.plist`.

---

### Files in this folder

- `collector.js` — the collector itself; the single source of truth.
- `extension/` — the Chrome extension (bundles a copy of the core).
- `bookmarklet.txt` — the one-line bookmarklet for Route 2.
- `mac-runner/` — the nightly runner for Route 3.
- `test/parse.test.js` — a self-check for the data mapping
  (`node test/parse.test.js`).
