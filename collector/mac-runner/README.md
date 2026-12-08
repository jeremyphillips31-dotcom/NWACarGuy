# Mac nightly runner — design notes

- **One core, three drivers.** `runner.mjs` reads `../collector.js`
  from disk at run time and evaluates it inside each dealer page, so
  the runner always uses the exact same collector implementation as
  the bookmarklet. Nothing is copied here. (The Chrome extension is
  the one place a copy exists, because extensions must bundle their
  files — see `../extension/README.md`.)
- **Pushes happen in the page context.** The collector core fetches
  the SRPs same-origin, parses, and POSTs to the importer `/push`
  endpoint itself (CORS is enabled there). The runner only launches
  the browser, walks the three domains, calls
  `NWACollector.runForCurrentHost()`, and logs the returned summary.
  One code path means a fix to the collector fixes every route.
- **Browser choice.** Playwright launches the installed Google Chrome
  (`channel: "chrome"`) first; if that fails it falls back to the
  Playwright-bundled Chromium (`npx playwright install chromium`).
- **Schedule.** `com.nwacarguy.collector.plist` runs `run.sh` at
  02:30 local. launchd fires missed jobs at next wake, so a sleeping
  Mac catches up when it wakes. Output lands in `collector.log` in
  this folder (via the plist's StandardOutPath/StandardErrorPath).

Setup and manual-test steps: see `../INSTALL.md`, "Mac nightly
runner" section.
