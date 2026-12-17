"""停止正在运行的本地同步组件，并在独立 cmd 窗口中重新启动。

Windows 上通过 ``os.startfile`` 触发 ``start_agent.cmd``，等价于用户在资源管理器
里双击该脚本：新窗口由 ShellExecute 启动，不依附调用者进程或 AI 会话。

Example:
    python .agents/skills/panwatch-local-delivery/scripts/restart_review_agent.py
    python .agents/skills/panwatch-local-delivery/scripts/restart_review_agent.py --port 27531
"""

# region imports
from __future__ import annotations

import argparse
import json
import logging
import os
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.request import urlopen

SCRIPT_ROOT = Path(__file__).resolve()
REPO_ROOT = SCRIPT_ROOT.parents[4]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
DEFAULT_TARGET = REPO_ROOT / "panwatch-review-agent"
DEFAULT_PORT = 27531
DEFAULT_TIMEOUT = 20.0
START_SCRIPT = "start_agent.cmd"
LISTEN_HOSTS = {"127.0.0.1", "0.0.0.0", "[::1]", "::"}
# endregion


# ==========================================
#                 Data types
# ==========================================
# region data types
@dataclass(frozen=True)
class ProcessRow:
    """一条 Win32_Process 记录的最小投影。"""

    pid: int
    parent_pid: int
    name: str
    command_line: str
# endregion


# ==========================================
#              Pure helpers (testable)
# ==========================================
# region pure helpers
def decode_console(raw: bytes | None) -> str:
    """把 Windows 控制台输出解码为文本，兼容 UTF-8 与 GBK。

    Args:
        raw (bytes | None): 子进程原始 stdout。

    Returns:
        str: 解码后的文本；空输出返回空串。
    """
    if not raw:
        return ""
    for encoding in ("utf-8", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def parse_listener_pids(netstat_output: str, port: int) -> set[int]:
    """解析 ``netstat -ano -p TCP`` 输出，返回监听本机指定端口的 PID。

    Args:
        netstat_output (str): netstat 的原始标准输出。
        port (int): 本地监听端口。

    Returns:
        set[int]: 监听该端口的进程 PID 集合。
    """
    suffix = f":{port}"
    pids: set[int] = set()
    for line in (netstat_output or "").splitlines():
        parts = line.split()
        # netstat 行格式：Proto Local Foreign State PID
        if len(parts) < 5 or parts[3].upper() != "LISTENING":
            continue
        local = parts[1]
        if not local.endswith(suffix):
            continue
        host = local[: -len(suffix)]
        # 只认本机地址，避免远端同端口号被误判为监听
        if host and host.lower() not in LISTEN_HOSTS:
            continue
        try:
            pids.add(int(parts[4]))
        except ValueError:
            LOGGER.debug("忽略无法解析的 netstat PID: %s", parts[4])
    return pids


def select_agent_pids(
    processes: list[ProcessRow],
    listener_pids: set[int],
    caller_pid: int,
) -> set[int]:
    """筛出需要停止的进程：端口监听者、agent 主模块与启动它的 cmd 窗口。

    Args:
        processes (list[ProcessRow]): 当前进程快照。
        listener_pids (set[int]): 监听 agent 端口的 PID。
        caller_pid (int): 本脚本进程，必须在排除列表里，避免自杀。

    Returns:
        set[int]: 需要停止的 PID 集合。
    """
    selected = set(listener_pids)
    excluded = {caller_pid, os.getpid(), os.getppid()}
    for row in processes:
        if row.pid in excluded:
            continue
        name = row.name.lower()
        command = row.command_line.lower()
        is_agent_python = name in {"python.exe", "pythonw.exe"} and "tools.review_agent" in command
        is_launcher = name in {"cmd.exe", "cmd", "powershell.exe"} and START_SCRIPT.lower() in command
        if is_agent_python or is_launcher:
            selected.add(row.pid)
    return selected - excluded
# endregion


# ==========================================
#            Windows actions (I/O)
# ==========================================
# region windows actions
def list_processes() -> list[ProcessRow]:
    """通过 PowerShell CIM 读取进程快照。

    Returns:
        list[ProcessRow]: 进程列表；CIM 不可用时返回空列表。

    Raises:
        RuntimeError: PowerShell 返回了无法解析的内容。
    """
    script = (
        "Get-CimInstance Win32_Process | "
        "Select-Object ProcessId,ParentProcessId,Name,CommandLine | "
        "ConvertTo-Json -Compress -Depth 2"
    )
    try:
        completed = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            check=True,
            timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        LOGGER.warning("读取进程快照失败，仅按端口停止: %s", exc)
        return []
    try:
        payload = json.loads(decode_console(completed.stdout) or "[]")
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"无法解析进程快照: {exc}") from exc
    rows = payload if isinstance(payload, list) else [payload]
    result: list[ProcessRow] = []
    for row in rows:
        try:
            result.append(
                ProcessRow(
                    int(row["ProcessId"]),
                    int(row["ParentProcessId"]),
                    str(row.get("Name") or ""),
                    str(row.get("CommandLine") or ""),
                )
            )
        except (KeyError, TypeError, ValueError) as exc:
            LOGGER.debug("忽略异常进程记录: %s", exc)
    return result


def read_listener_pids(port: int) -> set[int]:
    """用 netstat 读取端口监听 PID。

    Args:
        port (int): 本地端口。

    Returns:
        set[int]: 监听 PID 集合。
    """
    try:
        completed = subprocess.run(
            ["netstat", "-ano", "-p", "TCP"],
            capture_output=True,
            check=True,
            timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        LOGGER.warning("netstat 执行失败，无法按端口定位进程: %s", exc)
        return set()
    return parse_listener_pids(decode_console(completed.stdout), port)


def stop_processes(pids: set[int]) -> list[int]:
    """强制结束给定进程及其子进程。

    Args:
        pids (set[int]): 待停止的 PID。

    Returns:
        list[int]: 确认停止成功的 PID。
    """
    stopped: list[int] = []
    for pid in sorted(pids, reverse=True):
        try:
            completed = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                check=False,
                timeout=20,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            LOGGER.warning("停止进程 %s 失败: %s", pid, exc)
            continue
        if completed.returncode == 0:
            stopped.append(pid)
        else:
            LOGGER.warning("停止进程 %s 失败: %s", pid, decode_console(completed.stderr).strip())
    return stopped


def launch_window(target: Path) -> None:
    """在独立 cmd 窗口中启动 agent。

    Args:
        target (Path): 已解压的本地组件目录。

    Raises:
        FileNotFoundError: 目标目录或 start_agent.cmd 不存在。
        RuntimeError: 当前平台不支持 ShellExecute。
    """
    script = target / START_SCRIPT
    if not script.is_file():
        raise FileNotFoundError(f"缺少启动脚本: {script}")
    startfile = getattr(os, "startfile", None)
    if startfile is None:
        raise RuntimeError("仅支持 Windows：os.startfile 不可用")
    # ShellExecute 等价于双击，窗口不随本脚本退出而关闭；偶发 WinError 1223 时退避重试
    last_error: OSError | None = None
    for delay in (0.0, 0.3, 1.0):
        if delay:
            time.sleep(delay)
        try:
            startfile(str(script))
            LOGGER.info("已在新 cmd 窗口启动: %s", script)
            return
        except OSError as exc:
            last_error = exc
            LOGGER.warning("ShellExecute 启动失败，重试中: %s", exc)
    raise RuntimeError(f"无法在新 cmd 窗口启动 agent: {last_error}")


def wait_health(port: int, timeout_s: float) -> dict[str, Any]:
    """轮询本地 agent 的 /health 直到就绪。

    Args:
        port (int): 本地端口。
        timeout_s (float): 最长等待秒数。

    Returns:
        dict[str, Any]: /health 的 JSON 响应。

    Raises:
        TimeoutError: 超时仍未就绪。
    """
    url = f"http://127.0.0.1:{port}/health"
    deadline = time.monotonic() + timeout_s
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with urlopen(url, timeout=2) as response:  # noqa: S310 - 固定 loopback 地址
                if response.status == 200:
                    payload = json.loads(response.read().decode("utf-8"))
                    if isinstance(payload, dict):
                        return payload
        except (URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
            last_error = exc
        time.sleep(0.5)
    raise TimeoutError(f"本地组件未在 {timeout_s:.0f}s 内就绪: {url}; 最后错误: {last_error}")
# endregion


# ==========================================
#               Orchestration
# ==========================================
# region orchestration
def restart_agent(
    target: Path = DEFAULT_TARGET,
    port: int = DEFAULT_PORT,
    timeout_s: float = DEFAULT_TIMEOUT,
) -> dict[str, Any]:
    """停止旧 agent、开新窗口、验证新进程就绪。

    Args:
        target (Path): 已解压的本地组件目录。
        port (int): 本地 agent 端口。
        timeout_s (float): 健康检查超时秒数。

    Returns:
        dict[str, Any]: 含 stopped / new_pids / health 的结果摘要。

    Raises:
        FileNotFoundError: 目标目录不存在。
        RuntimeError: 新进程未真正替换旧进程。
    """
    target = target.resolve()
    if not target.is_dir():
        raise FileNotFoundError(f"目标目录不存在: {target}")

    caller_pid = os.getpid()
    old_pids = select_agent_pids(list_processes(), read_listener_pids(port), caller_pid)
    if old_pids:
        LOGGER.info("停止旧进程: %s", ", ".join(str(pid) for pid in sorted(old_pids)))
        stopped = stop_processes(old_pids)
    else:
        LOGGER.info("未发现正在运行的本地组件")
        stopped = []

    launch_window(target)
    health = wait_health(port, timeout_s)
    current_pids = read_listener_pids(port)
    stale = current_pids & old_pids
    if stale:
        raise RuntimeError(f"端口仍由旧进程占用: {sorted(stale)}")
    new_pids = current_pids - old_pids
    if not new_pids:
        raise RuntimeError("健康检查通过，但未能定位新的监听进程")
    LOGGER.info("新进程已就绪: %s", ", ".join(str(pid) for pid in sorted(new_pids)))
    return {
        "stopped": stopped,
        "new_pids": sorted(new_pids),
        "health": health,
    }


def main(argv: list[str] | None = None) -> int:
    """命令行入口。

    Args:
        argv (list[str] | None): 参数列表；None 时取 sys.argv。

    Returns:
        int: 进程退出码。
    """
    parser = argparse.ArgumentParser(description="重启本地同步组件到独立 cmd 窗口")
    parser.add_argument("--target", type=Path, default=DEFAULT_TARGET, help="本地组件目录")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="本地 agent 端口")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, help="健康检查超时秒数")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        result = restart_agent(args.target, args.port, args.timeout)
    except (FileNotFoundError, RuntimeError, TimeoutError, OSError) as exc:
        LOGGER.error("重启失败: %s", exc)
        return 1
    LOGGER.info("重启完成: %s", json.dumps(result["new_pids"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
# endregion
