@echo off
rem rhwp-cowork relay server. Change only the numbers below (see the user manual).
rem --port: hosts register here. --ports: one port per co-editing session.
start "" "%~dp0rhwp-cowork.exe" --relay --port 7800 --ports 7801-7899
