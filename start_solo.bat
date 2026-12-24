@echo off
cd /d "%~dp0"
call start_wifi.bat --solo --ports COM6 %*
