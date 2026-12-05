@echo off
chcp 65001 >nul
title Lanzador Full - Sonoro

set "PROJECT_DIR=C:\Users\lenovo\OneDrive\Desktop\sonoro"

if not exist "%PROJECT_DIR%" (
    echo [ERROR] No se encontro la carpeta: %PROJECT_DIR%
    pause
    exit /b 1
)

cd /d "%PROJECT_DIR%"
echo Directorio actual: %CD%
echo.

:: ==========================================
:: 1. Verificar / Instalar Node.js y npm
:: ==========================================
where node >nul 2>&1
if errorlevel 1 (
    echo [AVISO] Node.js no esta en el PATH. Intentando instalar con winget...
    where winget >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] No se encontro winget. Instala Node.js manualmente desde https://nodejs.org/
        pause
        exit /b 1
    )
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    if errorlevel 1 (
        echo [ERROR] Fallo la instalacion automatica de Node.js.
        pause
        exit /b 1
    )
    call :RefreshPath
    where node >nul 2>&1
    if errorlevel 1 (
        echo [AVISO] Cierra y abre de nuevo esta ventana para que Windows cargue Node.js en el PATH.
        pause
        exit /b 1
    )
)

for /f "tokens=*" %%v in ('node -v 2^>nul') do echo [OK] Node.js detectado: %%v

:: ==========================================
:: 2. Verificar / Instalar ffmpeg
:: ==========================================
where ffmpeg >nul 2>&1
if errorlevel 1 (
    echo [AVISO] ffmpeg no esta disponible o no esta en el PATH.
    if defined FFMPEG_PATH (
        if exist "%FFMPEG_PATH%" (
            echo [OK] Usando FFMPEG_PATH: %FFMPEG_PATH%
        )
    )
)

where ffmpeg >nul 2>&1
if errorlevel 1 (
    echo [INFO] Intentando instalar ffmpeg con winget...
    where winget >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] winget no esta disponible. Instala ffmpeg manualmente y agregalo al PATH o define FFMPEG_PATH.
        pause
        exit /b 1
    )
    winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
    if errorlevel 1 (
        echo [AVISO] winget con ID Gyan.FFmpeg fallo; intentando busqueda general...
        winget install ffmpeg --accept-source-agreements --accept-package-agreements
    )
    call :RefreshPath
    where ffmpeg >nul 2>&1
    if errorlevel 1 (
        echo [AVISO] ffmpeg se instalo o requiere reiniciar la consola para actualizar el PATH.
        echo Si ya lo instalaste, abre una nueva ventana y ejecuta este .bat de nuevo.
        pause
        exit /b 1
    )
)

echo [OK] ffmpeg disponible en el PATH.
echo.

:: ==========================================
:: 3. Instalar dependencias del proyecto
:: ==========================================
if not exist "package.json" (
    echo [ERROR] No se encontro package.json en "%PROJECT_DIR%".
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [INFO] Instalando dependencias con npm install...
    call npm install
    if errorlevel 1 (
        echo [ERROR] Fallo npm install.
        pause
        exit /b 1
    )
) else (
    echo [INFO] node_modules ya existe. Verificando/actualizando dependencias...
    call npm install
    if errorlevel 1 (
        echo [ERROR] Fallo la verificacion de dependencias con npm install.
        pause
        exit /b 1
    )
)

:: ==========================================
:: 4. Lanzar el proyecto
:: ==========================================
echo.
echo [INFO] Lanzando sticker-audio-bot (npm run dev)...
call npm run dev
set "EXIT_CODE=%ERRORLEVEL%"

echo.
echo [INFO] El proceso finalizo con codigo %EXIT_CODE%.
pause
exit /b %EXIT_CODE%

:: ==========================================
:: Subrutina: Recargar PATH desde el Registro
:: ==========================================
:RefreshPath
for /f "tokens=2*" %%A in ('reg query "HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment" /v Path 2^>nul') do set "SYS_PATH=%%B"
for /f "tokens=2*" %%A in ('reg query "HKCU\Environment" /v Path 2^>nul') do set "USR_PATH=%%B"
if defined SYS_PATH if defined USR_PATH (
    set "PATH=%SYS_PATH%;%USR_PATH%"
) else if defined SYS_PATH (
    set "PATH=%SYS_PATH%"
) else if defined USR_PATH (
    set "PATH=%USR_PATH%"
)
exit /b 0