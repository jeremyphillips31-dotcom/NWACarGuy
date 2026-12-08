/* =====================================================================
   NWA Car Guy — nightly Mac runner
   =====================================================================
   Launches Chromium (your installed Google Chrome if Playwright can
   use it, otherwise the Playwright-bundled Chromium), visits each
   dealer domain in turn, evaluates the SHARED collector core
   (../collector.js — read from disk at run time, so this runner
   always uses the one true implementation) inside the page, and lets
   the collector do the whole job in page context: fetch the SRPs
   same-origin, parse the JSON-LD, map the rows, and push batches to
   the importer endpoint (CORS is enabled there for exactly this).

   Design choice: the PUSHES HAPPEN IN THE PAGE CONTEXT, not in Node.
   That keeps one code path for every way the collector runs
   (bookmarklet, extension, this runner) — Node's only jobs here are
   launching the browser, walking the domains, and logging the
   summary each run returns.

   Run manually:  node runner.mjs
   Nightly:       launchd via com.nwacarguy.collector.plist (see
                  ../INSTALL.md). Output goes to collector.log.
   ===================================================================== */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const coreSource = await readFile(path.join(here, '..', 'collector.js'), 'utf8');

const DOMAINS = [
  'www.springdale-ford.com',
  'www.lewischryslerdodge.com',
  'www.lewisfarmington.com'
];
const DOMAIN_TIMEOUT_MS = 15 * 60 * 1000; // a full source set takes minutes, not quarters of an hour

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function launchBrowser() {
  try {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    log('Launched installed Google Chrome (channel: chrome).');
    return browser;
  } catch (e) {
    log('Google Chrome channel failed (' + (e && e.message || e) + ') — falling back to Playwright Chromium.');
    return chromium.launch({ headless: true });
  }
}

const browser = await launchBrowser();
let problemDomains = 0;

for (const domain of DOMAINS) {
  const page = await browser.newPage();
  try {
    log('--- ' + domain + ' ---');
    await page.goto('https://' + domain + '/new-inventory/index.htm', {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });
    // Keep the core from auto-running; we call it explicitly so we get
    // the summary back. Indirect eval runs the file as a program in
    // the page context (Playwright's evaluate is not subject to the
    // page's content-security policy).
    await page.evaluate(() => { window.__NWA_COLLECTOR_NO_AUTORUN__ = true; });
    await page.evaluate((src) => { (0, eval)(src); }, coreSource);
    const summary = await Promise.race([
      page.evaluate(() => window.NWACollector.runForCurrentHost()),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 15 minutes')), DOMAIN_TIMEOUT_MS))
    ]);
    log('summary:', JSON.stringify(summary));
    if (summary.error || (summary.sources || []).some((s) => s.error) || (summary.failures || []).length) {
      problemDomains++;
      log('NOTE: ' + domain + ' finished with problems — see summary above.');
    } else {
      log(domain + ': collected ' + summary.totalCollected + ', pushed ' + summary.totalPushed + ' — clean.');
    }
  } catch (e) {
    problemDomains++;
    log('ERROR on ' + domain + ': ' + (e && e.message || e));
  } finally {
    await page.close().catch(() => {});
  }
}

await browser.close();
log('Run complete. ' + (problemDomains ? problemDomains + ' domain(s) had problems.' : 'All domains collected cleanly.'));
process.exit(problemDomains ? 1 : 0);
