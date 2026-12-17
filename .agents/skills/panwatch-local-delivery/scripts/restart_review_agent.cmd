@echo off
setlocal
cd /d "%~dp0"
python restart_review_agent.py %*
echo.
echo 窗口可关闭；agent 已在自己的 cmd 窗口中运行。
pause
