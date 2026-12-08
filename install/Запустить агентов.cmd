@echo off
rem Agent console: web panel + background supervisor, no console window.
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0start-panel.ps1"
