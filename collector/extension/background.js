// NWA Car Guy collector — background service worker.
//
// Two jobs:
//   1. The toolbar button opens the collector page (manual runs —
//      unchanged from v1).
//   2. SELF-RUN MODE (v1.2.0) for Jeremy's dedicated spare laptop:
//      an alarm fires every ~3 hours and Chrome's startup event
//      triggers a catch-up check. When — and only when — the
//      auto-run toggle is ON (chrome.storage: nwaAutoRunEnabled,
//      default OFF) and the shared catch-up rule
//      (NWACollector.shouldAutoRun, loaded from collector.js)
//      says a run is due, the worker opens the collector page in a
//      background tab flagged ?autorun=1. The PAGE does the actual
//      work (collect + gallery top-up) and closes its own tab when
//      finished; the worker never collects anything itself.
//
// The toggle lives on the collector page. Jeremy's everyday Mac
// keeps it off and stays exactly as manual as v1; the laptop turns
// it on once during setup.
try { importScripts('collector.js'); } catch (e) { /* decideAutoRun falls back below */ }

var ALARM_NAME = 'nwa-auto-collect';
var COLLECT_PERIOD_MINUTES = 180; // ~3 hours

chrome.action.onClicked.addListener(function () {
  chrome.tabs.create({ url: chrome.runtime.getURL('collector.html') });
});

function ensureAlarm() {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: COLLECT_PERIOD_MINUTES, delayInMinutes: 5 });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(function () {
  ensureAlarm();
  maybeAutoRun('startup');
});
chrome.alarms.onAlarm.addListener(function (alarm) {
  if (alarm && alarm.name === ALARM_NAME) maybeAutoRun('alarm');
});

// Mirrors NWACollector.shouldAutoRun (collector.js) — used only if
// importScripts ever fails; keep the thresholds in step.
function decideAutoRun(enabled, lastSuccessAt, now, staleAfterMs) {
  if (self.NWACollector && self.NWACollector.shouldAutoRun) {
    return self.NWACollector.shouldAutoRun({
      enabled: enabled, lastSuccessAt: lastSuccessAt, now: now, staleAfterMs: staleAfterMs
    });
  }
  if (!enabled) return { run: false, reason: 'disabled' };
  if (!lastSuccessAt) return { run: true, reason: 'never-ran' };
  if (now - lastSuccessAt < 2.5 * 60 * 60 * 1000) return { run: false, reason: 'recent' };
  if (now - lastSuccessAt >= (typeof staleAfterMs === 'number' ? staleAfterMs : 4 * 60 * 60 * 1000)) return { run: true, reason: 'stale' };
  return { run: false, reason: 'fresh' };
}

function maybeAutoRun(trigger) {
  chrome.storage.local.get(['nwaAutoRunEnabled', 'nwaLastSuccessAt'], function (saved) {
    // Startup is the catch-up path: the full ~4h staleness rule.
    // The alarm already ticks every ~3h, so its staleness bar is
    // the ~2.5h minimum interval — otherwise a 3h cadence could
    // never fire under a 4h rule.
    var staleAfterMs = trigger === 'alarm' ? 2.5 * 60 * 60 * 1000 : undefined;
    var decision = decideAutoRun(!!saved.nwaAutoRunEnabled, saved.nwaLastSuccessAt || null, Date.now(), staleAfterMs);
    if (!decision.run) return;
    chrome.tabs.create({
      url: chrome.runtime.getURL('collector.html') + '?autorun=1&trigger=' + trigger,
      active: false
    });
  });
}
