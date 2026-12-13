@echo off
rem Double-click after editing data\new-questions.txt: adds the questions to the game.
cd /d "%~dp0"
python tools\lootdb.py import
echo.
pause
