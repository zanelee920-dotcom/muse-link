@echo off
chcp 65001 >nul
title Muse Link Desktop
cd /d "%~dp0desktop"
call npm.cmd start
