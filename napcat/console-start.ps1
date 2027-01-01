# Detached console launcher: server survives this script and any cmd exiting.
# ASCII only; Chinese paths resolved via Join-Path (PS internal Unicode).
$pkg = Split-Path -Parent $PSScriptRoot  # napcat -> pkg root
# 2027-01-01: go through start-console.mjs instead of server.mjs directly - that launcher is idempotent
# (already running = no-op), redirects server stdout/stderr into fish-adapter/logs/console.log, and clears
# the console-manual-stop marker so the watchdog resumes guarding the console.
$consoleDir = Join-Path $pkg 'console'
$server = Join-Path $consoleDir 'start-console.mjs'
# Node path resolved from PATH (2026-11-29 audit low-5): the hardcoded 'C:\Program Files\nodejs\node.exe'
# broke on any machine where node lives elsewhere - same root cause fish-online.ps1 already fixed.
$node = 'C:\Program Files\nodejs\node.exe'
try { $node = (Get-Command node -ErrorAction Stop).Source } catch { }
Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList ('"' + $server + '"') -WorkingDirectory $consoleDir
