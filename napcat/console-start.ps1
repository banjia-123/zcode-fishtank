# Detached console launcher: server survives this script and any cmd exiting.
# ASCII only; Chinese paths resolved via Join-Path (PS internal Unicode).
$pkg = Split-Path -Parent $PSScriptRoot  # napcat -> pkg root
$consoleDir = Join-Path $pkg 'console'
$server = Join-Path $consoleDir 'server.mjs'
# Node path resolved from PATH (2026-11-29 audit low-5): the hardcoded 'C:\Program Files\nodejs\node.exe'
# broke on any machine where node lives elsewhere - same root cause fish-online.ps1 already fixed.
$node = 'C:\Program Files\nodejs\node.exe'
try { $node = (Get-Command node -ErrorAction Stop).Source } catch { }
Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList ('"' + $server + '"') -WorkingDirectory $consoleDir
