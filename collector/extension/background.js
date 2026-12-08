// Clicking the toolbar button opens the collector page in a new tab.
// The collection itself runs in that page (collector-page.js), which
// can fetch the dealer sites cross-origin because the manifest grants
// host permissions for them — no content scripts, no message passing.
chrome.action.onClicked.addListener(function () {
  chrome.tabs.create({ url: chrome.runtime.getURL('collector.html') });
});
