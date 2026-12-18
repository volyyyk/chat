@echo off
chcp 65001 >nul
setlocal
title Loomed - остановка
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден.
  pause
  exit /b 1
)

node stop.js
echo.
echo Loomed остановлен.
pause
