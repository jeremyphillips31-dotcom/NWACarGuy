# NWA Car Guy collector - Chrome keep-alive.
# Runs hourly from Task Scheduler (see NWA-Collector-KeepAlive.xml).
# If Chrome is not running, start it: Chrome's startup event is what
# lets the collector extension check whether a run is due, so simply
# having Chrome open again is enough - this script starts nothing else.
$chromePaths = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)

if (-not (Get-Process chrome -ErrorAction SilentlyContinue)) {
  foreach ($path in $chromePaths) {
    if (Test-Path $path) {
      Start-Process $path
      break
    }
  }
}
