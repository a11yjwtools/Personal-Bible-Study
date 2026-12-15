@echo off
:: Undoes install-autostart.bat (the helper no longer starts with Windows).
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Estudio Personal helper.lnk" 2>nul
echo [OK] Automatic start removed.
pause
