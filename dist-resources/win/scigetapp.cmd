@echo off
goto start

rem A script called by its quoted name knows its own folder only in a subroutine.
:find_dir
set "app_dir=%~dp0"
exit /b

:start
setlocal EnableExtensions DisableDelayedExpansion
call :find_dir
"%app_dir%ScigetApp.exe" %*
