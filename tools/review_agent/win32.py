"""Win32 窗口驱动的薄封装与可注入协议。

pywin32 只在真正驱动 Windows 客户端时动态导入；测试用 FakeDriver 实现同一协议，
因此本模块在非 Windows 环境也能被安全加载。

Example:
    driver = Win32Driver()
    controls = driver.enum_children(driver.find_dialog("盘后数据下载"))
"""

# region imports
from __future__ import annotations

import ctypes
import importlib
import logging
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from tools.review_agent.config import DONE_TEXTS, FAIL_TEXTS, PROGRESS_TEXTS
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
DIALOG_CLASS = "#32770"
WM_GETTEXT = 0x000D
WM_GETTEXTLENGTH = 0x000E
BM_CLICK = 0x00F5
KEYEVENTF_KEYUP = 0x0002
VK_RETURN = 0x0D
VK_OEM_PERIOD = 0xBE
# endregion


@dataclass(frozen=True)
class WindowInfo:
    """一个顶层窗口。"""

    handle: int
    title: str
    class_name: str


@dataclass(frozen=True)
class ControlInfo:
    """一个子控件。"""

    handle: int
    control_id: int
    class_name: str
    text: str


class WindowDriver(Protocol):
    """Local Agent 使用的窗口操作协议。"""

    def find_dialog(self, title_contains: str) -> WindowInfo | None:
        """按标题子串定位标准对话框。"""

    def find_main_window(self, exe_name: str = "TdxW.exe") -> WindowInfo | None:
        """定位客户端主窗口。"""

    def activate(self, window: WindowInfo) -> None:
        """把窗口置前。"""

    def send_command(self, window: WindowInfo, command: str) -> None:
        """通过键盘精灵输入客户端命令。"""

    def enum_children(self, window: WindowInfo) -> list[ControlInfo]:
        """枚举子控件。"""

    def click(self, control: ControlInfo) -> None:
        """点击一个按钮或复选项。"""

    def read_text(self, window: WindowInfo) -> str:
        """读取窗口与子控件的全部文本。"""

    def launch(self, exe: Path) -> None:
        """启动客户端。"""


def _window_text(handle: int) -> str:
    """用 Unicode 消息读取控件文本，避免 pywin32 的 ANSI 取值变成数字。"""
    user32 = ctypes.windll.user32
    length = user32.SendMessageW(handle, WM_GETTEXTLENGTH, 0, 0)
    buffer = ctypes.create_unicode_buffer(length + 1)
    user32.SendMessageW(handle, WM_GETTEXT, length + 1, buffer)
    return buffer.value


def progress_state(text: str) -> str:
    """把窗口文本映射为任务状态。

    Args:
        text: 窗口当前文本。

    Returns:
        str: `downloading` / `done` / `failed` / `waiting_confirm` / `unknown`。
    """
    if any(item in text for item in FAIL_TEXTS):
        return "failed"
    if any(item in text for item in DONE_TEXTS):
        return "done"
    if any(item in text for item in PROGRESS_TEXTS):
        return "downloading"
    if "是否继续" in text or "确定清空" in text:
        return "waiting_confirm"
    return "unknown"


class Win32Driver:
    """基于 pywin32 的真实窗口驱动。"""

    def __init__(self) -> None:
        self._modules: dict[str, Any] = {}

    def _load(self) -> tuple[Any, Any, Any]:
        """延迟导入 pywin32，只在 Windows 上真正调用。"""
        if not self._modules:
            self._modules = {
                "gui": importlib.import_module("win32gui"),
                "con": importlib.import_module("win32con"),
                "api": importlib.import_module("win32api"),
            }
        return self._modules["gui"], self._modules["con"], self._modules["api"]

    def find_dialog(self, title_contains: str) -> WindowInfo | None:
        """按标题子串寻找 `#32770` 对话框。"""
        gui, _con, _api = self._load()
        found: list[WindowInfo] = []

        def visit(handle: int, _param: object) -> None:
            if gui.GetClassName(handle) != DIALOG_CLASS or not gui.IsWindowVisible(handle):
                return
            title = gui.GetWindowText(handle)
            if title_contains in title:
                found.append(WindowInfo(handle, title, gui.GetClassName(handle)))

        gui.EnumWindows(visit, None)
        return found[0] if found else None

    def find_quote_main(self) -> WindowInfo | None:
        """等待进入行情主界面，排除登录对话框。"""
        window = self.find_main_window()
        return window if window is not None and window.class_name == "TdxW_MainFrame_Class" else None

    def find_main_window(self, exe_name: str = "TdxW.exe") -> WindowInfo | None:
        """按窗口标题寻找客户端主窗口。"""
        gui, _con, _api = self._load()
        candidates: list[WindowInfo] = []

        def visit(handle: int, _param: object) -> None:
            if not gui.IsWindowVisible(handle):
                return
            title = gui.GetWindowText(handle)
            if not title:
                return
            class_name = gui.GetClassName(handle)
            # 招商证券客户端主窗口本身也可能是 #32770；只有标题匹配才算主窗口。
            if class_name == DIALOG_CLASS and not (
                "招商" in title or "通达信" in title or exe_name.lower() in title.lower()
            ):
                return
            if "通达信" in title or "招商" in title or exe_name.lower() in title.lower():
                candidates.append(WindowInfo(handle, title, class_name))

        gui.EnumWindows(visit, None)
        return candidates[0] if candidates else None

    def activate(self, window: WindowInfo) -> None:
        """置前窗口；Windows 可能拒绝后台进程置前，此时只记录日志。"""
        gui, _con, _api = self._load()
        try:
            gui.ShowWindow(window.handle, 9)
            gui.SetForegroundWindow(window.handle)
        except Exception as exc:  # pywin32 抛出的异常类型不固定，失败不能中断同步
            LOGGER.warning("窗口置前失败：%s", exc)

    def click_guest_quote(self, window: WindowInfo) -> None:
        """点击登录框底部的「游客(独立行情)」，不输入账号密码。"""
        gui, con, api = self._load()
        left, top, right, bottom = gui.GetWindowRect(window.handle)
        x = left + (right - left) // 2
        y = bottom - 19
        self.activate(window)
        api.SetCursorPos((x, y))
        api.mouse_event(con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        api.mouse_event(con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        LOGGER.info("已点击游客(独立行情)：%s,%s", x, y)

    def send_command(self, window: WindowInfo, command: str) -> None:
        """用键盘事件在键盘精灵里输入 `.933` 等命令。"""
        _gui, con, api = self._load()
        self.activate(window)
        for char in command:
            code = VK_OEM_PERIOD if char == "." else ord(char.upper()) if char.isdigit() else ord(char.upper())
            api.keybd_event(code, 0, 0, 0)
            api.keybd_event(code, 0, KEYEVENTF_KEYUP, 0)
        api.keybd_event(VK_RETURN, 0, 0, 0)
        api.keybd_event(VK_RETURN, 0, KEYEVENTF_KEYUP, 0)
        LOGGER.info("已向窗口 %s 发送命令 %s", window.title, command)

    def enum_children(self, window: WindowInfo) -> list[ControlInfo]:
        """枚举子控件的 id、类名与文本。"""
        gui, _con, _api = self._load()
        controls: list[ControlInfo] = []

        def visit(handle: int, _param: object) -> None:
            try:
                text = _window_text(handle)
            except Exception as exc:
                LOGGER.debug("读取控件 %s 文本失败：%s", handle, exc)
                text = ""
            controls.append(
                ControlInfo(handle, gui.GetDlgCtrlID(handle), gui.GetClassName(handle), text)
            )

        gui.EnumChildWindows(window.handle, visit, None)
        return controls

    def click(self, control: ControlInfo) -> None:
        """发送 BM_CLICK；只应作用于白名单文本控件。"""
        _gui, _con, _api = self._load()
        _gui.SendMessage(control.handle, BM_CLICK, 0, 0)

    def read_text(self, window: WindowInfo) -> str:
        """拼接窗口标题与所有子控件文本，供进度文本匹配。"""
        return " ".join([window.title] + [control.text for control in self.enum_children(window)])

    def launch(self, exe: Path) -> None:
        """启动客户端主程序。"""
        subprocess.Popen([str(exe)], cwd=str(exe.parent))
        LOGGER.info("已启动客户端 %s", exe)
# endregion
