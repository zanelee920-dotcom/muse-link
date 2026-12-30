@echo off
chcp 65001 >nul
title Muse Tailchat Relay Server
cd /d "%~dp0server"
node index.js
pause
