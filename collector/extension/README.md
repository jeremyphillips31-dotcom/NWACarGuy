# Extension notes

`collector.js` in this folder is a **copy** of `../collector.js` — the
single source of truth for the collector logic. Chrome extensions must
bundle every file they load, so the copy is unavoidable; if
`../collector.js` ever changes, re-copy it here:

    cp ../collector.js ./collector.js

Everything else in this folder is extension-only plumbing:

- `manifest.json` — Manifest V3; host permissions for the three dealer
  domains plus the importer endpoint, and a toolbar button.
- `background.js` — the button opens `collector.html` in a new tab.
- `collector.html` / `collector-page.js` — the results page. It loads
  the core with auto-run disabled and runs ALL sources at once,
  showing progress on the page. Running from an extension page is what
  lets the fetches cross origins: the host permissions cover them.

Install steps live in `../INSTALL.md`.
