@echo off
rem Debug fallback: the old console table. Shares the supervisor mutex with the
rem web panel's background supervisor, so only one of them runs at a time.
title Agent console
powershell -NoExit -ExecutionPolicy Bypass -File "%~dp0..\panel\launch-all.ps1"
