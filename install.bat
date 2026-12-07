@echo off
setlocal EnableExtensions DisableDelayedExpansion
for %%I in ("%~dp0.") do set "GR_SOURCE=%%~fI"
set "GR_AGENT_DIR=%PI_CODING_AGENT_DIR%"
if not defined GR_AGENT_DIR set "GR_AGENT_DIR=%USERPROFILE%\.pi\agent"
for %%I in ("%GR_AGENT_DIR%") do set "GR_AGENT_DIR=%%~fI"
set "GR_TARGET=%GR_AGENT_DIR%\extensions\golden-ratio"

if not exist "%GR_SOURCE%\package.json" (
    echo error: run this installer from the golden-ratio repository.
    goto failed
)

robocopy "%GR_SOURCE%" "%GR_TARGET%" /E /XJ /XD node_modules .git "%GR_TARGET%" /XF *.test.ts package-lock.json tsconfig.json install.bat /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
if errorlevel 8 (
    echo error: could not copy golden-ratio to "%GR_TARGET%".
    goto failed
)

robocopy "%GR_SOURCE%\piutify\themes" "%GR_AGENT_DIR%\themes" *.json /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
if errorlevel 8 (
    echo error: could not copy piutify themes to "%GR_AGENT_DIR%\themes".
    goto failed
)

echo installed golden-ratio in "%GR_TARGET%".
echo run /reload in pi to load it.
if /I not "%~1"=="/quiet" pause
exit /b 0

:failed
if /I not "%~1"=="/quiet" pause
exit /b 1
