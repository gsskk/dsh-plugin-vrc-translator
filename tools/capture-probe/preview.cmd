@echo off
setlocal
python "%~dp0..\..\python\ocr\capture_probe.py" preview
if errorlevel 1 pause
