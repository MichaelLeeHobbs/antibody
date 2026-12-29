@echo off
rem Windows shim for PowerShell and cmd: `antibody <command>` runs the CLI next to this file.
rem cmd looks in the current folder first, so a project's own node.exe would run in place of yours.
setlocal
set "NoDefaultCurrentDirectoryInExePath=1"
node "%~dp0antibody.mjs" %*
