@echo off
chcp 65001 >nul
setlocal
title Loomed - сервер и публичный адрес
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите Node.js 20 LTS с https://nodejs.org/ и запустите этот файл снова.
  pause
  exit /b 1
)

where docker >nul 2>nul
if errorlevel 1 (
  echo Docker Desktop не найден. Установите Docker Desktop с https://www.docker.com/products/docker-desktop/ и запустите этот файл снова.
  pause
  exit /b 1
)

echo Запускаю Loomed: инфраструктура, сервер, веб-клиент и бесплатный HTTPS-туннель...
echo Публичный адрес появится в этом окне через 1-2 минуты.
echo.
node launch.js server --tunnel
pause
