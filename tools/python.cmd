@echo off
setlocal
if exist "%~dp0..\.venv\Scripts\python.exe" (
    "%~dp0..\.venv\Scripts\python.exe" %*
    exit /b
)
py -3 -c "import aiohttp, serial" >nul 2>&1
if not errorlevel 1 (
    py -3 %*
    exit /b
)
if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" (
    "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" %*
    exit /b
)
python %*
