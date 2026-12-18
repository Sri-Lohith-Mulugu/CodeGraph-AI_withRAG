
@echo off
setlocal
title CodeGraph AI - Startup

echo ========================================
echo        CodeGraph AI with RAG
echo ========================================

:: ========================================
:: 1. CHECK NODE.JS
:: ========================================

echo.
echo [1/6] Checking Node.js installation...

set "NODE_MAJOR="

where node >nul 2>&1
if errorlevel 1 goto INSTALL_NODE

for /f "tokens=1 delims=v." %%V in ('node --version') do set "NODE_MAJOR=%%V"

if not defined NODE_MAJOR goto INSTALL_NODE

if %NODE_MAJOR% LSS 18 goto INSTALL_NODE

echo [OK] Node.js version:
node --version
echo [OK] npm version:
npm --version
goto CHECK_OLLAMA

:INSTALL_NODE

echo.
echo Node.js v18 or newer is required.
echo Node.js is missing or outdated.
echo.
choice /c YN /n /m "Do you want to install Node.js LTS? (Y/N): "

if errorlevel 2 goto NODE_CANCELLED

:: Check Windows Package Manager
where winget >nul 2>&1
if errorlevel 1 (
    echo.
    echo [ERROR] Windows Package Manager (winget) is unavailable.
    echo Please install Node.js LTS manually from:
    echo https://nodejs.org/
    pause
    exit /b 1
)

echo.
echo Installing Node.js LTS...
echo Please wait...

winget install --id OpenJS.NodeJS.LTS --exact --silent --accept-package-agreements --accept-source-agreements

:: Refresh PATH for this session
set "PATH=%ProgramFiles%\nodejs;%ProgramFiles(x86)%\nodejs;%LOCALAPPDATA%\Programs\nodejs;%PATH%"

:: Verify installation
where node >nul 2>&1
if errorlevel 1 (
    echo.
    echo [ERROR] Node.js installation could not be detected.
    echo Restart your terminal or computer and run this file again.
    pause
    exit /b 1
)

set "NODE_MAJOR="
for /f "tokens=1 delims=v." %%V in ('node --version') do set "NODE_MAJOR=%%V"

if not defined NODE_MAJOR goto NODE_FAILED
if %NODE_MAJOR% LSS 18 goto NODE_FAILED

echo.
echo [SUCCESS] Node.js installed successfully!
node --version
npm --version

goto CHECK_OLLAMA

:NODE_CANCELLED
echo.
echo Node.js installation cancelled.
echo Cannot start CodeGraph AI without Node.js v18 or newer.
pause
exit /b 1

:NODE_FAILED
echo.
echo [ERROR] Required Node.js version was not detected.
pause
exit /b 1

:: ========================================
:: 2. CHECK OLLAMA
:: ========================================

:CHECK_OLLAMA

echo.
echo [2/6] Checking Ollama...

where ollama >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Ollama is not installed.
    echo Install it from https://ollama.com
    pause
    exit /b 1
)

echo Starting Ollama...
start "Ollama" ollama serve
timeout /t 5 /nobreak >nul

:: ========================================
:: 3. PULL MODELS
:: ========================================

echo.
echo [3/6] Pulling required AI models...

ollama pull nomic-embed-text
if errorlevel 1 (
    echo [ERROR] Failed to pull nomic-embed-text.
    pause
    exit /b 1
)

ollama pull qwen2.5-coder:3b
if errorlevel 1 (
    echo [ERROR] Failed to pull qwen2.5-coder:3b.
    pause
    exit /b 1
)

:: ========================================
:: 4. INSTALL BACKEND
:: ========================================

echo.
echo [4/6] Installing backend dependencies...

cd /d "%~dp0backend"
call npm install

if errorlevel 1 (
    echo [ERROR] Backend installation failed.
    pause
    exit /b 1
)

:: ========================================
:: 5. START BACKEND AND FRONTEND
:: ========================================

echo.
echo Starting backend...
start "CodeGraph Backend" cmd /k "cd /d ""%~dp0backend"" && npm start"

echo.
echo [5/6] Installing frontend dependencies...

cd /d "%~dp0frontend"
call npm install

if errorlevel 1 (
    echo [ERROR] Frontend installation failed.
    pause
    exit /b 1
)

echo.
echo [6/6] Starting frontend...
start "CodeGraph Frontend" cmd /k "cd /d ""%~dp0frontend"" && npm run dev"

:: ========================================
:: 6. OPEN APPLICATION
:: ========================================

echo.
echo Waiting for application to start...
timeout /t 8 /nobreak >nul

start http://localhost:5173

echo.
echo ========================================
echo    CodeGraph AI Started Successfully!
echo ========================================
echo.
echo Application: http://localhost:5173
echo.
echo Keep the backend and frontend windows open.
echo.

pause
exit /b 0
