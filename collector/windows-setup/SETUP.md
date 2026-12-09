# Spare-laptop setup — the dedicated NWA Car Guy collector machine

This laptop has ONE job: keep nwacarguy.com's inventory and photos
fresh by itself. Once it is set up, it needs no Muse usage and no
attention — it runs the collector extension in Chrome about every
3 hours, tops up vehicle photo galleries, and recovers by itself
after reboots and updates.

Every step below is **one-time** unless it says otherwise. Budget
about 30-45 minutes, most of it waiting on Windows Update. Most of
the fiddly Windows parts are done for you by one double-click —
see Step 0.

---

## 0. The one-click setup (do this first)

One file does the boring Windows parts for you: the power
settings, the keep-alive task, and the Chrome startup shortcut.

1. Open this **windows-setup** folder (inside the unzipped
   collector package).
2. Double-click **SETUP-LAPTOP.bat**.
3. Windows asks for administrator permission — click **Yes**.
4. A black window runs for a few seconds and ends with a short
   summary: five lines, each OK or NOT DONE. Read it, then press
   any key to close the window.

What it sets up:

- The keep-alive script, copied to `C:\NWACollector`.
- The hourly keep-alive task in Task Scheduler (restarts Chrome
  if it has closed or crashed).
- Plugged-in power: the laptop never sleeps while plugged in,
  and closing the lid while plugged in does nothing. (Battery
  settings are untouched.)
- A Chrome shortcut in the Startup folder, so Chrome opens by
  itself after every sign-in.

Two honest notes:

- If Chrome isn't installed yet, the file will say so and skip
  just the shortcut — install Chrome (step 4 below) and run this
  file once more.
- It deliberately does NOT set up automatic sign-in — on this
  machine that's a non-issue; see step 2.

If anything ends up NOT DONE, the by-hand section at the bottom
of this document covers the same ground the slow way.

## 1. Plug in and let Windows Update finish FIRST

1. Plug the laptop into power and leave it plugged in. (Its battery
   is just a backup for power flickers.)
2. Connect to your home Wi-Fi.
3. Open **Settings → Windows Update** and click **Check for updates**.
   Install everything, restart when it asks, and repeat until it
   says you're up to date. A laptop that has been sitting can have
   a big backlog — this is the slow part, and doing it now means it
   won't reboot itself during its first week on the job.
4. In Windows Update → **Advanced options**, set **Active hours** to
   cover the whole day as far as it allows (e.g. 5 AM to 11 PM), so
   restarts land in the small hours.

## 2. Automatic sign-in after a reboot — NOT needed on this laptop

**If the Windows account has no password, skip this whole step.**
With no password, Windows already signs straight in by itself
after a reboot — there is no password to store and nothing to
set up. That is exactly the case on Jeremy's spare laptop (a home
machine with a passwordless account), so this is already handled.

For completeness: if this setup is ever used on a machine whose
account DOES have a password, automatic sign-in is what stops a
3 AM update reboot from leaving the machine stuck at a sign-in
screen:

1. Press **Win + R**, type `netplwiz`, Enter.
2. Untick **"Users must enter a user name and password to use this
   computer"**, click OK, and enter the account password twice.

**Honest note:** this means anyone with physical access to this
laptop can get into its Windows account without a password. That is
a reasonable trade for a spare machine that lives in your spare
bedroom and holds no personal files — and it's the standard setup
for a machine like this. If you're not comfortable with it, skip
this step; the collector will simply wait until the next time
somebody signs in.

## 3. Battery charge cap (only if the brand offers one)

A battery held at 100% forever ages faster. If this laptop has a
charge limit (Lenovo Vantage → Battery settings; Dell → BIOS or
Dell Power Manager "Standard/Adaptive"; HP → BIOS "Battery limit"),
set it to 80%. If there's no such setting, skip this — it is a
nice-to-have, not a requirement.

## 4. Install Chrome

1. Download Chrome from **google.com/chrome** and install it.
2. You do NOT need to sign into Chrome for this job. Skip sign-in.
3. Leave Chrome's own settings at their defaults.
4. If you ran SETUP-LAPTOP.bat before installing Chrome, run it
   once more now so it can add the Chrome startup shortcut.

## 5. Load the collector extension

1. Unzip the collector package you were given (keep the folder
   somewhere permanent, e.g. `C:\NWACollector\collector-package` —
   don't delete it later; Chrome runs the extension from it).
2. In Chrome, go to **chrome://extensions**.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the **extension** folder
   inside the unzipped package.
5. "NWA Car Guy Inventory Collector" appears in the list. Pin it to
   the toolbar if you like (puzzle-piece icon → pin).

## 6. Turn ON automatic runs (this machine only)

1. Click the collector's toolbar button — the collector page opens
   and a manual collect starts right away (that's normal; let it
   finish, it ends with a DONE line).
2. In the **"Automatic runs — dedicated laptop only"** box, tick
   **Enable automatic runs on this computer**.
3. From now on, while Chrome is open: a collect about every 3
   hours, then a photo-gallery top-up, and a catch-up run after
   Chrome has been closed for a while. Tabs it opens by itself
   close themselves when done.

Do NOT tick that box on your everyday computer — it stays manual
there, exactly as before.

## 7. First-test checklist

- [ ] Manual collect on the collector page ends with
      "DONE — collected …, pushed … vehicles".
- [ ] Open **nwacarguy.com** — the vehicle count matches roughly
      what the collect reported, and vehicle pages show real photos.
- [ ] Click **Harvest photos — full galleries** once and watch a
      few "gallery filled" lines appear (the first full harvest is
      long — it's fine to let the automatic runs finish it over
      the first day instead; it picks up where it left off).
- [ ] Leave Chrome open and the laptop plugged in.
- [ ] Next morning: open the collector page (toolbar button) and
      check **Last run** in the automatic-runs box — it should show
      a time from overnight, with a result like
      "auto: collected …, pushed …".

## Doing it by hand (fallback — only if the batch file fails, or you prefer)

Everything in this section is what SETUP-LAPTOP.bat does
automatically. You only need it if a line in its summary said
NOT DONE, or if you'd rather click through it yourself.

### Power settings by hand — never sleep while plugged in

1. **Settings → System → Power & battery → Screen and sleep:**
   - "When plugged in, turn off my screen after" — 10 minutes is fine
     (the screen may go dark; the machine must not).
   - "When plugged in, put my device to sleep after" — **Never**.
2. Lid: open **Control Panel → Hardware and Sound → Power Options →
   "Choose what closing the lid does"** and set **When I close the
   lid / Plugged in** to **Do nothing**. (Leaving the lid open a
   crack works too — this just makes it foolproof.)

### The keep-alive task by hand

This makes Windows check every hour: if Chrome has closed or
crashed, start it again. Chrome starting is what lets the collector
notice a run is due.

1. Make a folder: **C:\NWACollector**
2. Copy **check-chrome.ps1** (from this setup pack) into it.
3. Open **Task Scheduler** (Start menu → type "Task Scheduler").
4. On the right, click **Import Task…** and pick
   **NWA-Collector-KeepAlive.xml** from this pack.
5. Click OK. (If it asks, confirm it runs under your account, only
   when you're logged on.)

**Alternative to the import (steps 3–5):** open Command Prompt as
administrator and run this one line — it creates the identical task
without using the file:

    schtasks /create /tn "NWA-Collector-KeepAlive" /tr "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\NWACollector\check-chrome.ps1" /sc HOURLY /mo 1 /f

(You still need steps 1–2 first, so the script is in place. The
batch file also tries this command on its own if its import fails.)

**Plus a belt-and-braces extra (2 minutes, recommended):** a Chrome
shortcut in the Startup folder, so Chrome also comes back right
after any reboot + sign-in:

1. Press **Win + R**, type `shell:startup`, Enter — a folder opens.
2. In another window, find Chrome (usually
   `C:\Program Files\Google\Chrome\Application\chrome.exe`),
   right-click it → **Send to → Desktop (create shortcut)**, then
   drag that shortcut into the Startup folder window.

*Manual alternative to the whole task:* the Startup shortcut alone
covers reboots; the hourly task additionally covers Chrome crashing
or being closed mid-week. The task is the better setup; the
shortcut alone is the acceptable minimum.

## What runs when (for your peace of mind)

- **Every ~3 hours (Chrome open):** inventory collect + gallery
  top-up. Tabs open in the background and close themselves.
- **Chrome closed/crashed:** the hourly keep-alive task restarts
  Chrome; on start, the collector catches up if a run is overdue.
- **Windows Update reboot:** the passwordless sign-in (step 2) +
  the Startup shortcut bring Chrome back; the catch-up rule does
  the rest.
- **Nothing here uses Muse.** The extension talks straight to the
  dealer sites and to the nwacarguy.com importer, like it always
  has. Muse only glances at the freshness numbers now and then.
