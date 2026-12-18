@echo off
chcp 65001 >nul
setlocal
title Loomed - локальная сеть
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите Node.js 26.14+ с https://nodejs.org/ и запустите этот файл снова.
  pause
  exit /b 1
)

where docker >nul 2>nul
if errorlevel 1 (
  echo Docker Desktop не найден. Установите Docker Desktop с https://www.docker.com/products/docker-desktop/ и запустите этот файл снова.
  pause
  exit /b 1
)

echo Запускаю Loomed без публичного адреса (только этот компьютер и локальная сеть)...
echo.
node launch.js server
pause
