@echo off
rem Open the agent web panel (starts the background supervisor if needed).
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0start-panel.ps1"
