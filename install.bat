@echo off
setlocal EnableExtensions DisableDelayedExpansion
for %%I in ("%~dp0.") do set "GR_SOURCE=%%~fI"
set "GR_GIT_SOURCE=git:github.com/gyatstian/golden-ratio"

if not exist "%GR_SOURCE%\package.json" (
    echo error: run this installer from the golden-ratio repository.
    goto failed
)

pi install "%GR_SOURCE%"
if errorlevel 1 (
    echo error: could not register the local golden-ratio package. The existing installation was left in place.
    goto failed
)

pi remove "%GR_GIT_SOURCE%" >nul 2>&1

echo registered local golden-ratio package from "%GR_SOURCE%".
echo run /reload in pi to load it.
if /I not "%~1"=="/quiet" pause
exit /b 0

:failed
if /I not "%~1"=="/quiet" pause
exit /b 1
