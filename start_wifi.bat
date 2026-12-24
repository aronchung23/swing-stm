@echo off
cd /d "%~dp0"
call tools\python.cmd -X utf8 tools\wifi_pair.py %*
pause
