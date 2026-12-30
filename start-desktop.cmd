@echo off
chcp 65001 >nul
title Muse Tailchat Desktop
cd /d "%~dp0desktop"
call npm.cmd start
