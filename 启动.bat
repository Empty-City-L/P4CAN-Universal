@echo off
chcp 65001 >nul
title P4CAN 固件工具
cd /d "%~dp0"
set PY=C:\Espressif\tools\python\python.exe
if not exist "%PY%" set PY=python
"%PY%" main.py gui %*
if errorlevel 1 pause
