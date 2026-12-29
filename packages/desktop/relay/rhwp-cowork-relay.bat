@echo off
setlocal
rem rhwp-cowork relay server. Do not change this file: the settings are in run_config.ini next to it
rem (copy run_config.ini.example to run_config.ini and change the values there; see the user manual).
rem Without run_config.ini it starts with --port=7800 --max-sessions=100.
rem It starts the newest rhwp*.exe in this folder (the build names it rhwp-cowork-<version>.exe): to update,
rem put the new exe next to this file and run this file again. It stays as it is; older exes may be deleted.
rem
rem run_config.ini: one "name=value" per line, no spaces around "=", lines starting with ";" are comments.
rem   vllm-key=...      the model server key: goes to the program as RHWP_VLLM_KEY, not on the command line
rem                     (so it is not shown in the process list)
rem   manifest-dir=...  version files (<version>.json, e.g. 0.9.6.json) found next to this file are moved
rem                     into that folder before the start (a folder name here, or a full path)
rem   any other name    is passed as "--name=value" (port, max-sessions, session-port, vllm-url, ...).
rem                     "=" keeps an address in one argument: Windows Electron does not start at all
rem                     (no window, no log) when anything follows a separate URL argument.
set "RHWP_VLLM_KEY="
set "RC_MANIFEST_DIR="
set "RC_ARGS="
if exist "%~dp0run_config.ini" goto readini
echo run_config.ini is not next to this file: starting with the default settings.
set "RC_ARGS= "--port=7800" "--max-sessions=100""
goto moved
:readini
for /f "usebackq eol=; tokens=1,* delims==" %%A in ("%~dp0run_config.ini") do (
  if /i "%%A"=="vllm-key" (
    set "RHWP_VLLM_KEY=%%B"
  ) else if /i "%%A"=="manifest-dir" (
    set "RC_MANIFEST_DIR=%%B"
  ) else if not "%%B"=="" (
    call set "RC_ARGS=%%RC_ARGS%% "--%%A=%%B""
  )
)
if not defined RC_MANIFEST_DIR goto moved
pushd "%~dp0"
if not exist "%RC_MANIFEST_DIR%\" mkdir "%RC_MANIFEST_DIR%"
for %%D in (0 1 2 3 4 5 6 7 8 9) do for %%J in (%%D*.*.*.json) do (
  move /y "%%J" "%RC_MANIFEST_DIR%\" >nul && echo moved %%J to %RC_MANIFEST_DIR%
)
popd
:moved
set "RC_EXE="
for /f "delims=" %%F in ('dir /b /a-d /o-d /t:w "%~dp0rhwp*.exe" 2^>nul') do if not defined RC_EXE if /i "%%~xF"==".exe" set "RC_EXE=%%F"
if defined RC_EXE goto run
echo No rhwp*.exe next to this file: "%~dp0"
echo Put the rhwp-cowork exe in this folder and run this file again.
pause
exit /b 1
:run
start "" "%~dp0%RC_EXE%" --relay%RC_ARGS%
