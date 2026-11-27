@echo off
cd /d "%~dp0electron-app"
py -3.12 -m PyInstaller --noconfirm --clean --onefile --name ChromeHost chrome_host.py --distpath build --workpath pyinstaller-work
if errorlevel 1 exit /b 1
call npm install
if errorlevel 1 exit /b 1
call npm run build
if errorlevel 1 exit /b 1
if not exist "..\site\downloads" mkdir "..\site\downloads"
copy /y "dist\woori-home-karaoke.exe" "..\site\downloads\woori-home-karaoke.exe"
exit /b %errorlevel%
