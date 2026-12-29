@echo off
chcp 65001 >nul
title Muse Link Relay Server
cd /d "%~dp0server"
node index.js
pause
