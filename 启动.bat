@echo off
chcp 65001 >nul
title ESP32 固件转换 / 校验 / 烧录工具
cd /d "%~dp0"
set "PY=C:\Espressif\tools\python\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" main.py gui
if errorlevel 1 (
  echo.
  echo 启动失败，请检查上面输出。可直接命令行运行: main.py
  pause
)
