@echo off
REM English summary: Launch the local backend and open the mixer in the default browser.
REM Lance le serveur local (backend Node/Express d'extraction yt-dlp) sur le
REM port declare, et ouvre l'app dans le navigateur par defaut. Ctrl+C pour arreter.
REM
REM Ce serveur sert le frontend en statique ET l'API d'extraction locale
REM (/api/streams/:id -> yt-dlp) qui contourne le blocage anti-bot des instances
REM Piped publiques. App + API sont same-origin -> le Web Audio DSP fonctionne.

setlocal

REM Rafraichit le PATH persistant : cette session PowerShell peut etre plus ancienne
REM que l'installation de Node.js ou de yt-dlp.
set "PERSISTENT_PATH="
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PERSISTENT_PATH=%%P"
if defined PERSISTENT_PATH set "PATH=%PATH%;%PERSISTENT_PATH%"

set PORT=5400
set URL=http://127.0.0.1:%PORT%
REM Ecoute sur toutes les interfaces : app joignable depuis un appareil du
REM reseau local (telephone, tablette). Surchargeable via HOST=...
if not defined HOST set "HOST=0.0.0.0"

REM 1) Dependances : installe express si node_modules est absent.
if not exist node_modules (
  echo Installation des dependances - npm install...
  call npm install
  if errorlevel 1 (
    echo npm a echoue. Installez Node.js 22.12+ ou 24 LTS : https://nodejs.org/
    pause
    exit /b 1
  )
)

REM Le serveur verifie yt-dlp (YTDLP_BIN ou PATH), sans controle en double.
REM 2) N'ouvre le navigateur que sur demande explicite.
set "auto_open=%~1"
if /i "%auto_open%"=="yes" goto open_browser
if /i "%auto_open%"=="y" goto open_browser
if /i "%auto_open%"=="no" goto start_server
if /i "%auto_open%"=="n" goto start_server

set "auto_open=n"
set /p "auto_open=Voulez-vous ouvrir l'application dans le navigateur ? [y/N] (Entree = non) : "
if /i "%auto_open%"=="yes" goto open_browser
if /i not "%auto_open%"=="y" goto start_server

:open_browser
start "" "%URL%"

:start_server

REM Prefere yt-dlp installe via pipx, sauf configuration explicite.
set "ytdlp_local=%USERPROFILE%\.local\bin\yt-dlp.exe"
if defined PIPX_BIN_DIR set "ytdlp_local=%PIPX_BIN_DIR%\yt-dlp.exe"
if not defined YTDLP_BIN if exist "%ytdlp_local%" set "YTDLP_BIN=%ytdlp_local%"

set PORT=%PORT%
node server/server.js

endlocal
