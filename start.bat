@echo off
rem Start the bridge and open the game page.
cd /d "%~dp0"
call tools\python.cmd -X utf8 pc\bridge.py %*
pause
