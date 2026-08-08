@echo off
rem Start the stereogram server and open a browser at it.
rem Any arguments are passed straight through (--port, --host, --no-browser).
cd /d "%~dp0"
python server.py %*
