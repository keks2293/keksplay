@echo off
chcp 65001 >nul
title Moonlight Web Stream — MQTT bridge
cd /d "%~dp0.."
echo Starting MQTT bridge for Moonlight Web Stream...
echo Target: http://127.0.0.1:8080  (make sure web-server.exe is running)
echo.
node pc\mqtt-bridge.mjs
echo.
echo Bridge stopped. Press any key to close.
pause >nul
