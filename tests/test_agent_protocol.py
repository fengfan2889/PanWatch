"""网页调起本地同步组件的协议脚本测试。

覆盖端口探测、协议注册命令与安装包内容；不写注册表、不启动进程。

Example:
    python -m pytest tests/test_agent_protocol.py -v
"""

# region imports
from __future__ import annotations

import io
import zipfile
from pathlib import Path

from src.modules.review.api_extra import AgentPackageRequest, build_agent_package
from tools.review_agent.protocol import (
    AGENT_LAUNCH_URL,
    launch_script,
    port_from_start_script,
    protocol_command,
    register_script,
)
# endregion


def test_launch_script_checks_health_before_start() -> None:
    """先探测 /health，再决定是否启动独立窗口。"""
    text = launch_script(27531)

    assert "http://127.0.0.1:27531/health" in text
    assert text.index("/health") < text.index("start_agent.cmd")
    assert 'start "" "%~dp0start_agent.cmd"' in text


def test_register_script_uses_hkcu_and_fixed_handler() -> None:
    """协议只写当前用户注册表，命令固定指向 launch_agent.cmd。"""
    text = register_script()

    assert "HKCU\\Software\\Classes\\panwatch-agent" in text
    assert "URL Protocol" in text
    assert "launch_agent.cmd" in text
    assert "%%1" in text


def test_port_from_start_script() -> None:
    """从已有 start_agent.cmd 读取端口，缺失时回退默认值。"""
    assert port_from_start_script('set "PANWATCH_REVIEW_AGENT_PORT=27999"') == 27999
    assert port_from_start_script("echo nothing") == 27531


def test_package_contains_launcher_scripts() -> None:
    """网页下载包包含协议处理与注册脚本，install.cmd 自动注册。"""
    content = build_agent_package(
        AgentPackageRequest(
            serverUrl="https://example.com/pw",
            authToken="token",
            tdxDir=r"C:\zd_zsone",
            port=27531,
        )
    )

    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        names = set(archive.namelist())
        install = archive.read("panwatch-review-agent/install.cmd").decode("utf-8")

    assert "panwatch-review-agent/launch_agent.cmd" in names
    assert "panwatch-review-agent/register_protocol.cmd" in names
    assert "register_protocol.cmd" in install
    assert AGENT_LAUNCH_URL.startswith("panwatch-agent://")


def test_protocol_command_points_to_local_launcher(tmp_path: Path) -> None:
    """注册的命令固定调用本机 launch_agent.cmd，且使用 Windows 反斜杠路径。"""
    command = protocol_command(tmp_path)
    launcher = command.split('"')[1]

    assert launcher.endswith("launch_agent.cmd")
    assert "\\" in launcher
    assert "/" not in launcher
    assert command.endswith(' "%1"')


def test_launch_script_rejects_invalid_port() -> None:
    """非法端口不能写入启动脚本。"""
    import pytest

    with pytest.raises(ValueError):
        launch_script(0)
