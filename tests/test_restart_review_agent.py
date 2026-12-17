"""本地同步组件自动重启脚本测试。

只覆盖纯函数与编排逻辑，不实际启停进程或打开窗口。

Example:
    python -m pytest tests/test_restart_review_agent.py -v
"""

# region imports
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any, Callable

import pytest
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = (
    REPO_ROOT / ".agents" / "skills" / "panwatch-local-delivery" / "scripts" / "restart_review_agent.py"
)
# endregion


def _load_module() -> Any:
    """按文件路径加载重启脚本模块。"""
    spec = importlib.util.spec_from_file_location("restart_review_agent_under_test", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


restart_module = _load_module()


def test_parse_listener_pids_local_only() -> None:
    """只接受本机监听行，忽略远程连接与 ESTABLISHED。"""
    text = "\n".join(
        [
            "  Proto  Local Address          Foreign Address        State           PID",
            "  TCP    127.0.0.1:27531        0.0.0.0:0              LISTENING       1001",
            "  TCP    [::1]:27531            [::]:0                 LISTENING       1002",
            "  TCP    127.0.0.1:27531        127.0.0.1:50000        ESTABLISHED     1003",
            "  TCP    192.168.1.9:27531      0.0.0.0:0              LISTENING       1004",
            "  TCP    127.0.0.1:27999        0.0.0.0:0              LISTENING       1005",
        ]
    )
    assert restart_module.parse_listener_pids(text, 27531) == {1001, 1002}


def test_select_agent_pids_filters_caller_and_matches_tree() -> None:
    """筛出 agent 主进程与启动窗口，并排除调用者。"""
    row = restart_module.ProcessRow
    processes = [
        row(100, 90, "python.exe", '"C:\\Python\\python.exe" -m tools.review_agent'),
        row(99, 80, "cmd.exe", 'cmd.exe /c ""F:\\repo\\panwatch-review-agent\\start_agent.cmd""'),
        row(200, 1, "python.exe", '"C:\\Python\\python.exe" -m pytest'),
        row(300, 1, "cmd.exe", "cmd.exe /c echo other"),
    ]
    result = restart_module.select_agent_pids(processes, {100}, caller_pid=99)
    assert result == {100}


def test_restart_agent_stops_before_launch_and_verifies_new_pid(monkeypatch: pytest.MonkeyPatch) -> None:
    """编排顺序：停旧 → 开窗 → 健康检查 → 校验新 PID。"""
    calls: list[str] = []
    target = REPO_ROOT / "panwatch-review-agent"
    monkeypatch.setattr(restart_module, "list_processes", lambda: [])
    monkeypatch.setattr(restart_module, "read_listener_pids", lambda port: {111} if "launched" not in calls else {222})

    def fake_stop(pids: set[int]) -> list[int]:
        calls.append("stopped")
        assert pids == {111}
        return [111]

    def fake_launch(path: Path) -> None:
        calls.append("launched")
        assert path == target.resolve()

    def fake_health(port: int, timeout: float) -> dict[str, Any]:
        calls.append("health")
        return {"status": "ok"}

    monkeypatch.setattr(restart_module, "stop_processes", fake_stop)
    monkeypatch.setattr(restart_module, "launch_window", fake_launch)
    monkeypatch.setattr(restart_module, "wait_health", fake_health)

    result = restart_module.restart_agent(target, 27531, 5)
    assert calls == ["stopped", "launched", "health"]
    assert result["stopped"] == [111]
    assert result["new_pids"] == [222]
    assert result["health"] == {"status": "ok"}


def test_restart_agent_rejects_stale_listener(monkeypatch: pytest.MonkeyPatch) -> None:
    """旧 PID 仍在监听时报错，避免误报成功。"""
    monkeypatch.setattr(restart_module, "list_processes", lambda: [])
    monkeypatch.setattr(restart_module, "read_listener_pids", lambda port: {111})
    monkeypatch.setattr(restart_module, "stop_processes", lambda pids: [])
    monkeypatch.setattr(restart_module, "launch_window", lambda target: None)
    monkeypatch.setattr(restart_module, "wait_health", lambda port, timeout: {"status": "ok"})
    with pytest.raises(RuntimeError, match="旧进程"):
        restart_module.restart_agent(REPO_ROOT, 27531, 1)


def test_main_returns_failure_without_target(monkeypatch: pytest.MonkeyPatch) -> None:
    """目标目录不存在时返回非零退出码。"""
    exit_code = restart_module.main(["--target", str(REPO_ROOT / "missing-dir"), "--timeout", "1"])
    assert exit_code == 1


def test_publish_script_exposes_restart_flag() -> None:
    """发布脚本支持 --restart，便于一次命令发布并重启。"""
    publish_path = (
        REPO_ROOT / ".agents" / "skills" / "panwatch-local-delivery" / "scripts" / "publish_review_agent.py"
    )
    text = publish_path.read_text(encoding="utf-8")
    assert '"--restart"' in text
    assert "restart_agent(" in text
