@echo off
rem ASCII shell only (pitfall: Chinese in cmd breaks on some codepages); real work
rem in install\install-napcat.mjs - downloads pinned NapCat, generates OneBot config
where node >nul 2>nul || (echo Node.js not found in PATH - install Node.js first, then re-run. & pause & exit /b 1)
node "%~dp0..\install\install-napcat.mjs"
pause
