@echo off
rem Builds the C and C++ examples with MSVC. Usage: build.cmd <CURL_DIR> (an official curl for Windows build)
setlocal
if "%~1"=="" (echo usage: build.cmd CURL_DIR & exit /b 2)
set CURL_DIR=%~1
set HERE=%~dp0
if not exist "%HERE%build" mkdir "%HERE%build"
if not exist "%HERE%..\cpp\build" mkdir "%HERE%..\cpp\build"
cl /nologo /W4 /I "%CURL_DIR%\include" "%HERE%example.c" /Fo"%HERE%build\\" /Fe"%HERE%build\example.exe" /link "%CURL_DIR%\lib\libcurl.lib" || exit /b 1
cl /nologo /W4 /EHsc /std:c++17 /I "%CURL_DIR%\include" "%HERE%..\cpp\example.cpp" /Fo"%HERE%..\cpp\build\\" /Fe"%HERE%..\cpp\build\example.exe" /link "%CURL_DIR%\lib\libcurl.lib" || exit /b 1
