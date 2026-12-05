@echo off
setlocal EnableExtensions

cd /d "%~dp0"

if not defined PORT set "PORT=8000"
set "URL=http://127.0.0.1:%PORT%/?alphaloom=%RANDOM%#/live"
set "PY=backend\.venv\Scripts\python.exe"

echo.
echo ============================================================
echo  AlphaLoom one-click Agent Desk
echo ============================================================
echo.

if not exist "%PY%" (
  echo [0/5] Backend virtualenv not found. Creating it now...
  pushd backend
  if defined ALPHALOOM_PYTHON (
    "%ALPHALOOM_PYTHON%" -m venv .venv
  ) else (
    where py >nul 2>nul
    if not errorlevel 1 (
      py -3.12 -m venv .venv
      if errorlevel 1 py -3 -m venv .venv
    )
    if not exist ".venv\Scripts\python.exe" (
      where python >nul 2>nul
      if not errorlevel 1 python -m venv .venv
    )
  )
  if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] Python 3.12+ was not found.
    echo         Install Python, or set ALPHALOOM_PYTHON to a compatible python.exe.
    popd
    goto fail
  )
  .venv\Scripts\python.exe -m pip install -r requirements.lock
  if errorlevel 1 (
    popd
    goto fail
  )
  .venv\Scripts\python.exe -m pip install -e . --no-deps
  if errorlevel 1 (
    popd
    goto fail
  )
  popd
)

where npm.cmd >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm.cmd was not found. Install Node.js, then reopen this window.
  echo.
  pause
  exit /b 1
)

echo [1/5] Generating deterministic local demo market data...
"%PY%" scripts\ensure_demo_db.py
if errorlevel 1 goto fail

if not exist "data\demo_llm_calls.sqlite" (
  echo [2/5] Generating deterministic local offline recordings...
  "%PY%" scripts\seed_recordings.py
  if errorlevel 1 goto fail
) else (
  echo [2/5] Local offline recordings found.
)

if not exist "frontend\node_modules" (
  echo [3/5] Installing frontend dependencies...
  pushd frontend
  call npm.cmd ci
  if errorlevel 1 (
    popd
    goto fail
  )
  popd
) else (
  echo [3/5] Frontend dependencies found.
)

echo [4/5] Building frontend bundle...
pushd frontend
call npm.cmd run build
if errorlevel 1 (
  popd
  goto fail
)
popd

if /I "%~1"=="--check" (
  echo.
  echo [OK] Startup check passed. Run START_ALPHALOOM.cmd to launch.
  echo.
  exit /b 0
)

echo [5/5] Starting AlphaLoom in LLM-ready Agent Desk mode...
echo.
echo URL: %URL%
echo Runtime: live if .env contains LLM_BASE_URL / LLM_API_KEY / LLM_MODEL; otherwise the UI will show setup needed.
echo Stop: press Ctrl+C in this window.
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File scripts\alphaloom_port_guard.ps1 -Port %PORT%
set "PORT_GUARD=%ERRORLEVEL%"
if "%PORT_GUARD%"=="0" (
  echo [INFO] AlphaLoom is already running on port %PORT%. Opening it.
  start "" "%URL%"
  echo.
  pause
  exit /b 0
)
if "%PORT_GUARD%"=="2" (
  echo [ERROR] Port %PORT% is already used by another service.
  echo         Close that service, or start AlphaLoom on another port:
  echo         set PORT=8010 ^&^& START_ALPHALOOM.cmd
  echo.
  pause
  exit /b 1
)

powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; Start-Process '%URL%'" >nul 2>nul
"%PY%" -m uvicorn alphaloom.serve:app --host 127.0.0.1 --port %PORT% --app-dir backend

echo.
echo AlphaLoom server stopped.
echo.
pause
exit /b 0

:fail
echo.
echo [ERROR] Startup failed. Check the messages above.
echo.
pause
exit /b 1
