# Extension notes

`collector.js` in this folder is a **copy** of `../collector.js` — the
single source of truth for the collector logic. Chrome extensions must
bundle every file they load, so the copy is unavoidable; if
`../collector.js` ever changes, re-copy it here:

    cp ../collector.js ./collector.js

Everything else in this folder is extension-only plumbing:

- `manifest.json` — Manifest V3; host permissions for the three dealer
  domains plus the importer endpoint, a toolbar button, and (v1.2.0)
  the storage/alarms/scripting permissions the self-run mode and the
  gallery pass need.
- `background.js` — the button opens `collector.html` in a new tab.
  It also runs the v1.2.0 self-run scheduler: an alarm every ~3 hours
  plus a startup catch-up check open the collector page flagged
  `?autorun=1` when (and only when) the auto-run toggle is on.
  v1.2.2: the scheduler also checks the cross-run overlap lock
  (`nwaRunLock` in storage) and opens nothing while a run is live.
- `collector.html` / `collector-page.js` — the results page. It loads
  the core with auto-run disabled and runs ALL sources at once,
  showing progress on the page. Running from an extension page is what
  lets the fetches cross origins: the host permissions cover them.
  v1.2.0 adds the "Harvest photos" button (the core's gallery pass,
  driven through background tabs) and the auto-run status panel; a
  page the background worker opened in auto-run mode closes its own
  tab when the run finishes — a manually opened page never does.
  v1.2.2: every run start acquires the core's overlap lock and
  heartbeats it while working; a start that finds a live run is
  refused with an on-page explanation instead of duplicating it.

The dedicated-laptop setup pack (plain-language checklist, Task
Scheduler keep-alive) lives in `../windows-setup/`.

Install steps live in `../INSTALL.md`.
