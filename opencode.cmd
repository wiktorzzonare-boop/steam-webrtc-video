@echo off
rem Genväg: starta OpenCode i det här projektet, oavsett varifrån du anropar.
cd /d "%~dp0"
opencode %*
