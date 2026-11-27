@echo off
cd /d "%~dp0electron-app"
npm start
if errorlevel 1 pause
