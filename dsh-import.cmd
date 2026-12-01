@echo off
setlocal
cd /d "%~dp0"

set "NODE=node"
where node >nul 2>&1
if errorlevel 1 (
  if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" (
    set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  ) else if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE=%ProgramFiles%\nodejs\node.exe"
  )
)

if "%NODE%"=="node" (
  where node >nul 2>&1
  if errorlevel 1 (
    echo node.exe not found. Install Node.js 24 or run from a shell that has it.
    pause
    exit /b 1
  )
)

"%NODE%" "%~dp0bin\dsh-import.js" %*
if "%~1"=="" pause >nul
