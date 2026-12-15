@echo off
:: Makes the Estudio Personal helper start by itself (hidden) every time you sign in to Windows.
:: Run it once on each computer where you want the Claude chat. Computers where you don't run it
:: are not affected. To undo it, run remove-autostart.bat.
setlocal
set "TARGET=%~dp0helper-silent.vbs"
set "LINK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Estudio Personal helper.lnk"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK); $s.TargetPath=$env:TARGET; $s.WorkingDirectory=$env:TARGET.Substring(0,$env:TARGET.LastIndexOf('\')); $s.Save()"
if exist "%LINK%" (
  echo [OK] The helper will start automatically when you sign in to Windows.
  echo Starting it now...
  wscript "%TARGET%"
) else (
  echo [ERROR] Could not create the startup shortcut.
)
pause
