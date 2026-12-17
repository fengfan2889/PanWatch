"""网页端调起本地同步组件的 Windows URL 协议脚本。

协议只在 HKCU 注册，命令固定指向组件目录里的 `launch_agent.cmd`；该脚本先探测
loopback `/health`，只有组件未运行才启动 `start_agent.cmd`。同目录安装脚本会
自动注册协议，避免用户手工改注册表。注册表命令必须使用 Windows 反斜杠路径，
斜杠路径会让 ShellExecute 把协议当成无关联应用（错误 1155）。

Example:
    from tools.review_agent.protocol import launch_script, register_script

    launch_script(27531)
    register_script()
"""

# region imports
from __future__ import annotations

import logging
import re
from pathlib import Path, PureWindowsPath
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
AGENT_PROTOCOL = "panwatch-agent"
AGENT_LAUNCH_URL = f"{AGENT_PROTOCOL}://launch"
DEFAULT_AGENT_PORT = 27531
LOGGER = logging.getLogger(__name__)
_PORT_PATTERN = re.compile(r"PANWATCH_REVIEW_AGENT_PORT=(\d+)")
_HWND_BROADCAST = 0xFFFF
_WM_SETTINGCHANGE = 0x001A
_SMTO_ABORTIFHUNG = 0x0002
_ASSOCIATION_CHANGE_TIMEOUT_MS = 2000
# endregion


# ==========================================
#              Pure helpers
# ==========================================
# region pure helpers
def launch_script(port: int = DEFAULT_AGENT_PORT) -> str:
    """生成协议的启动处理脚本；已在运行则不重复开窗。

    Args:
        port (int): 本地 agent 端口。

    Returns:
        str: CRLF 行尾的 cmd 脚本内容。

    Raises:
        ValueError: 端口不在合法范围内。
    """
    if not 1 <= port <= 65535:
        raise ValueError(f"端口超出范围: {port}")
    lines = [
        "@echo off",
        "setlocal",
        'cd /d "%~dp0"',
        '".venv\\Scripts\\python.exe" -c "import urllib.request; urllib.request.urlopen('
        f"'http://127.0.0.1:{port}/health', timeout=1)\" >nul 2>nul",
        "if not errorlevel 1 exit /b 0",
        'start "" "%~dp0start_agent.cmd"',
        "exit /b 0",
        "",
    ]
    return "\r\n".join(lines)


def register_script() -> str:
    """生成 HKCU 协议注册脚本，无需管理员权限。

    Returns:
        str: CRLF 行尾的 cmd 脚本内容。
    """
    root = f"HKCU\\Software\\Classes\\{AGENT_PROTOCOL}"
    command = '\\"%~dp0launch_agent.cmd\\" \\"%%1\\"'
    lines = [
        "@echo off",
        "setlocal",
        f'reg add "{root}" /ve /t REG_SZ /d "URL:PanWatch Review Agent" /f >nul',
        f'reg add "{root}" /v "URL Protocol" /t REG_SZ /d "" /f >nul',
        f'reg add "{root}\\shell\\open\\command" /ve /t REG_SZ /d "{command}" /f >nul',
        "echo PROTOCOL_REGISTERED",
        "pause",
        "",
    ]
    return "\r\n".join(lines)


def port_from_start_script(text: str) -> int:
    """从 `start_agent.cmd` 文本中读出 agent 端口。

    Args:
        text (str): `start_agent.cmd` 的内容。

    Returns:
        int: 找到的端口，找不到就用默认值。
    """
    match = _PORT_PATTERN.search(text or "")
    if match is None:
        return DEFAULT_AGENT_PORT
    try:
        port = int(match.group(1))
    except ValueError:
        return DEFAULT_AGENT_PORT
    return port if 1 <= port <= 65535 else DEFAULT_AGENT_PORT
# endregion


# ==========================================
#              File writers
# ==========================================
# region file writers
def protocol_command(target: Path) -> str:
    """生成协议注册的命令行值。

    Args:
        target (Path): 已解压的本地组件目录。

    Returns:
        str: Windows `shell\\open\\command` 的默认值。
    """
    # ShellExecute 不接受纯斜杠路径的命令；这里显式构造 Windows 路径分隔符。
    launcher = PureWindowsPath(str(target.resolve())) / "launch_agent.cmd"
    return f'"{launcher}" "%1"'


def _notify_association_change() -> None:
    """广播 shell 关联变更，避免浏览器沿用旧的失败命令缓存。"""
    try:
        import ctypes
    except ImportError as exc:  # pragma: no cover - 非 Windows 环境不会发生
        LOGGER.debug("跳过关联变更广播: %s", exc)
        return
    try:
        user32 = ctypes.windll.user32
    except AttributeError as exc:  # pragma: no cover - 非 Windows 环境
        LOGGER.debug("跳过关联变更广播: %s", exc)
        return

    result = ctypes.c_size_t()
    try:
        sent = user32.SendMessageTimeoutW(
            ctypes.c_void_p(_HWND_BROADCAST),
            ctypes.c_uint(_WM_SETTINGCHANGE),
            ctypes.c_size_t(0),
            ctypes.c_wchar_p("Software\\Classes"),
            ctypes.c_uint(_SMTO_ABORTIFHUNG),
            ctypes.c_uint(_ASSOCIATION_CHANGE_TIMEOUT_MS),
            ctypes.byref(result),
        )
    except (OSError, ValueError) as exc:
        LOGGER.warning("广播 shell 关联变更失败: %s", exc)
        return
    if not sent:
        LOGGER.warning("广播 shell 关联变更超时，浏览器可能需要重启后才会使用新协议命令")


def register_protocol_now(target: Path) -> str:
    """在当前用户的注册表里注册协议（无需管理员权限）。

    Args:
        target (Path): 已解压的本地组件目录。

    Returns:
        str: 注册的命令值。

    Raises:
        RuntimeError: 非 Windows 或注册表写入失败。
    """
    try:
        import winreg
    except ImportError as exc:
        raise RuntimeError("URL 协议注册仅支持 Windows") from exc
    root = f"Software\\Classes\\{AGENT_PROTOCOL}"
    command = protocol_command(target)
    try:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, root) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, "URL:PanWatch Review Agent")
            winreg.SetValueEx(key, "URL Protocol", 0, winreg.REG_SZ, "")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, root + "\\shell\\open\\command") as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, command)
    except OSError as exc:
        raise RuntimeError(f"注册协议失败: {exc}") from exc
    _notify_association_change()
    return command


def write_launcher_scripts(target: Path, port: int = DEFAULT_AGENT_PORT) -> list[Path]:
    """把协议启动与注册脚本写到已解压的组件目录。

    Args:
        target (Path): 已解压的本地组件目录。
        port (int): 本地 agent 端口。

    Returns:
        list[Path]: 写入的脚本路径。

    Raises:
        FileNotFoundError: 目标目录不存在。
    """
    target = target.resolve()
    if not target.is_dir():
        raise FileNotFoundError(f"目标目录不存在: {target}")
    written: list[Path] = []
    for name, content in (
        ("launch_agent.cmd", launch_script(port)),
        ("register_protocol.cmd", register_script()),
    ):
        path = target / name
        with path.open("w", encoding="ascii", newline="") as handle:
            handle.write(content)
        written.append(path)
    return written
# endregion
