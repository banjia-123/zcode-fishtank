@echo off
rem ASCII shell only (pitfall: Chinese in cmd breaks on some codepages); real work
rem in install\init.mjs - fishpond from template, guard hook registration, smoke check
where node >nul 2>nul || (echo Node.js not found in PATH - install Node.js first, then re-run. & pause & exit /b 1)
node "%~dp0install\init.mjs"
pause
