@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

echo Use this only on a private network you trust.
echo The game, rooms, chosen names and times will be accessible to other devices on your network.
echo Stop your local game server first, and never forward this port on a router.
choice.exe /M "Start a local network race"
if not errorlevel 1 (popd & exit /b 1)
if errorlevel 2 (popd & exit /b 0)

where.exe node.exe >nul 2>&1
if errorlevel 1 (
 echo Node.js is missing. Install Node.js 26 and open this launcher again.
 echo Single player is always available by opening Play.html.
 pause
 popd
 exit /b 1
)
node.exe -e "require('node:sqlite')" >nul 2>&1
if errorlevel 1 (
 echo This version of Node.js lacks built-in SQLite. Install Node.js 26.
 pause
 popd
 exit /b 1
)
set "PORT=8787"
set "MC_HOST=127.0.0.1"
set "MC_ORIGIN="
set "MC_DATA_DIR=%CD%\race-data"

set "MC_HOST="
node.exe Server.cjs --lan --open

if errorlevel 1 (
 echo.
 echo If Slickvane is already running, open http://127.0.0.1:8787/ in Chrome.
 echo Check the message above if the game will not open.
 pause
)
popd
endlocal
