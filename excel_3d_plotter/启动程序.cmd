@echo off
chcp 65001 >nul
cd /d "%~dp0"
python "%~dp0excel_3d_plotter.py" %*
if errorlevel 1 (
  echo.
  echo 如果提示缺少依赖，请执行：python -m pip install -r requirements.txt
  pause
)
