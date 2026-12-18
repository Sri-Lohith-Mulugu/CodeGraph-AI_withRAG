@echo off
setlocal EnableExtensions
title CodeGraph AI - Startup
cd /d "%~dp0"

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

for /f "tokens=1 delims=v." %%V in ('node --version 2^>nul') do set "NODE_MAJOR=%%V"

if not defined NODE_MAJOR goto INSTALL_NODE
if %NODE_MAJOR% LSS 18 goto INSTALL_NODE

echo [OK] Node.js version:
node --version
echo [OK] npm version:
call npm --version

echo.
echo Node.js and npm checks completed.
echo Press any key to continue to Ollama and the application startup...
pause

goto CHECK_OLLAMA

:INSTALL_NODE
echo.
echo Node.js v18 or newer is required, but it is missing or outdated.
echo The script will try to install the current Node.js LTS release.
echo.
choice /c YN /n /m "Do you want to install Node.js LTS? (Y/N): "
if errorlevel 2 goto NODE_CANCELLED

echo.
echo Checking Windows Package Manager (winget)...
where winget >nul 2>&1
if errorlevel 1 goto WINGET_MISSING

echo.
echo Installing Node.js LTS using winget.
echo Please keep this window open. Installation output will appear below.
echo.

winget install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements
set "WINGET_EXIT=%ERRORLEVEL%"

echo.
echo winget exit code: %WINGET_EXIT%

if not "%WINGET_EXIT%"=="0" (
    echo.
    echo [ERROR] winget reported that the Node.js installation failed.
    goto NODE_INSTALL_FAILED
)

echo.
echo Refreshing PATH for this window...
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "$machine=[Environment]::GetEnvironmentVariable('Path','Machine'); $user=[Environment]::GetEnvironmentVariable('Path','User'); Write-Output ($machine + ';' + $user)"`) do set "PATH=%%P"
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "PATH=%ProgramFiles(x86)%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"

echo.
echo Verifying Node.js installation...
where node
if errorlevel 1 goto NODE_NOT_DETECTED

set "NODE_MAJOR="
for /f "tokens=1 delims=v." %%V in ('node --version 2^>nul') do set "NODE_MAJOR=%%V"

if not defined NODE_MAJOR goto NODE_NOT_DETECTED
if %NODE_MAJOR% LSS 18 goto NODE_VERSION_TOO_OLD

echo.
echo [SUCCESS] Node.js installed and detected:
node --version

where npm >nul 2>&1
if errorlevel 1 goto NPM_NOT_DETECTED
echo [SUCCESS] npm detected:
call npm --version

echo.
echo Node.js and npm installation verified.
echo Press any key to continue to Ollama and the application startup...
pause

goto CHECK_OLLAMA

:WINGET_MISSING
echo.
echo [ERROR] Windows Package Manager (winget) is not available.
echo Install Node.js LTS manually from https://nodejs.org/
echo Then run this BAT file again.
goto STOP_WITH_ERROR

:NODE_NOT_DETECTED
echo.
echo [ERROR] Node.js installation may have completed, but Windows cannot find node.exe.
echo Try closing this window and opening a new Command Prompt.
echo Then run start.bat again.
echo If the problem continues, install Node.js LTS manually from https://nodejs.org/
goto STOP_WITH_ERROR

:NODE_VERSION_TOO_OLD
echo.
echo [ERROR] The detected Node.js version is older than v18.
echo Detected version:
node --version
echo Install the current LTS version from https://nodejs.org/
goto STOP_WITH_ERROR

:NPM_NOT_DETECTED
echo.
echo [ERROR] npm was not detected. Repair or reinstall Node.js LTS from https://nodejs.org/
goto STOP_WITH_ERROR

:NODE_INSTALL_FAILED
echo.
echo Check the winget error message above.
echo You can also try this command manually in Command Prompt:
echo winget install --id OpenJS.NodeJS.LTS --exact
goto STOP_WITH_ERROR

:NODE_CANCELLED
echo.
echo Node.js installation cancelled.
echo CodeGraph AI cannot start without Node.js v18 or newer.
goto STOP_WITH_ERROR

:: ========================================
:: 2. CHECK OLLAMA
:: ========================================

:CHECK_OLLAMA
echo.
echo [2/6] Checking Ollama...

where ollama >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Ollama is not installed.
    echo Install it from https://ollama.com and run this file again.
    goto STOP_WITH_ERROR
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
    goto STOP_WITH_ERROR
)

ollama pull qwen2.5-coder:3b
if errorlevel 1 (
    echo [ERROR] Failed to pull qwen2.5-coder:3b.
    goto STOP_WITH_ERROR
)

:: ========================================
:: 4. INSTALL BACKEND
:: ========================================

echo.
echo [4/6] Installing backend dependencies...

if not exist "%~dp0backend\package.json" (
    echo [ERROR] backend\package.json was not found.
    goto STOP_WITH_ERROR
)

pushd "%~dp0backend"
call npm install
if errorlevel 1 (
    echo [ERROR] Backend dependency installation failed.
    popd
    goto STOP_WITH_ERROR
)
popd

:: ========================================
:: 5. START BACKEND AND FRONTEND
:: ========================================

echo.
echo Starting backend...
start "CodeGraph Backend" cmd /k "cd /d ""%~dp0backend"" && npm start"

echo.
echo [5/6] Installing frontend dependencies...

if not exist "%~dp0frontend\package.json" (
    echo [ERROR] frontend\package.json was not found.
    goto STOP_WITH_ERROR
)

pushd "%~dp0frontend"
call npm install
if errorlevel 1 (
    echo [ERROR] Frontend dependency installation failed.
    popd
    goto STOP_WITH_ERROR
)
popd

echo.
echo [6/6] Starting frontend...
start "CodeGraph Frontend" cmd /k "cd /d ""%~dp0frontend"" && npm run dev"

:: ========================================
:: 6. OPEN APPLICATION
:: ========================================

echo.
echo Waiting for application to start...
timeout /t 8 /nobreak >nul
start "" "http://localhost:5173"

echo.
echo ========================================
echo    CodeGraph AI Started Successfully!
echo ========================================
echo.
echo Application: http://localhost:5173
echo Keep the backend and frontend windows open.
echo.
call :WAIT_FOR_EXIT
exit /b 0

:: ========================================
:: COMMON ERROR HANDLER
:: ========================================

:STOP_WITH_ERROR
echo.
echo ========================================
echo  STARTUP STOPPED - ERROR DETAILS ABOVE
echo ========================================
echo This window will remain open.
echo Read or copy the error message. The window will stay open
echo until you click the EXIT button.
echo.
call :WAIT_FOR_EXIT
exit /b 1

:: ========================================
:: EXIT BUTTON - KEEP THIS WINDOW OPEN
:: ========================================
:WAIT_FOR_EXIT
powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $f=New-Object Windows.Forms.Form; $f.Text='CodeGraph AI - Startup'; $f.Size=New-Object Drawing.Size(340,150); $f.StartPosition='CenterScreen'; $f.TopMost=$true; $l=New-Object Windows.Forms.Label; $l.Text='You can close this startup window now.'; $l.AutoSize=$true; $l.Location=New-Object Drawing.Point(35,20); $b=New-Object Windows.Forms.Button; $b.Text='EXIT'; $b.Size=New-Object Drawing.Size(100,32); $b.Location=New-Object Drawing.Point(115,60); $b.Add_Click({$f.Close()}); $f.Controls.Add($l); $f.Controls.Add($b); [void]$f.ShowDialog()"
if errorlevel 1 (
    echo PowerShell dialog unavailable. Press any key to exit.
    pause
)
goto :eof
