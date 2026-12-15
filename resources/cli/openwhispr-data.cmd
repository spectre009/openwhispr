@echo off
rem openwhispr-data: OpenWhispr's backups from the command line (src\cli\openwhispr-data.js).
rem Installed in <OpenWhispr>\resources\bin; runs OpenWhispr.exe in Node mode.
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\OpenWhispr.exe" "%~dp0..\app.asar\src\cli\openwhispr-data.js" %*
endlocal & exit /b %ERRORLEVEL%
