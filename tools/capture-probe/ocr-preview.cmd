@echo off
setlocal
set PYTHONIOENCODING=utf-8
python "%~dp0..\..\python\ocr\ocr_probe.py" preview
if errorlevel 1 pause
