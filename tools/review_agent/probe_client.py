"""用 Python 自动唤起招商证券客户端并采样「盘后数据下载」控件。

本脚本只发送 `.933` 回车打开下载对话框，不点击「开始下载」，不做任何交易操作。
采样结果写入 `selectors.json`，供 Local Agent 后续使用。

Example:
    python -m tools.review_agent.probe_client --timeout 45
"""

# region imports
from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from typing import Callable, TypeVar

from tools.review_agent.config import AgentConfig
from tools.review_agent.service import LocalAgent
from tools.review_agent.win32 import WindowInfo, Win32Driver
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger("review_agent.probe_client")
T = TypeVar("T")
# endregion


def _wait_for(predicate: Callable[[], T | None], timeout: float, interval: float = 0.5) -> T | None:
    """轮询等待条件成立，超时返回 None。"""
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value is not None:
            return value
        if time.monotonic() >= deadline:
            return None
        time.sleep(interval)


def main(argv: list[str] | None = None) -> int:
    """启动/复用 TdxW.exe，发送 .933，采样控件。"""
    parser = argparse.ArgumentParser(description="自动探测招商证券盘后下载对话框")
    parser.add_argument("--timeout", type=float, default=45.0, help="等待窗口的最长秒数")
    parser.add_argument("--no-launch", action="store_true", help="客户端未运行时不自动启动")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    config = AgentConfig.from_env()
    driver = Win32Driver()

    main_window: WindowInfo | None = driver.find_main_window()
    if main_window is not None:
        login_text = " ".join(control.text for control in driver.enum_children(main_window))
        if "牛卡号" in login_text or "密码" in login_text:
            LOGGER.info("检测到交易登录框，改点「游客(独立行情)」")
            driver.click_guest_quote(main_window)
            main_window = _wait_for(lambda: driver.find_quote_main(), args.timeout)
    if main_window is None and not args.no_launch:
        if not config.tdx_exe.exists():
            LOGGER.error("客户端不存在：%s", config.tdx_exe)
            return 1
        LOGGER.info("启动客户端：%s", config.tdx_exe)
        driver.launch(config.tdx_exe)
        main_window = _wait_for(driver.find_main_window, args.timeout)
    if main_window is None:
        LOGGER.error("未找到 TdxW.exe 主窗口")
        return 1
    LOGGER.info("主窗口：%s / %s", main_window.class_name, main_window.title)

    dialog = driver.find_dialog("盘后数据下载")
    if dialog is None:
        LOGGER.info("发送键盘精灵命令 .933")
        driver.send_command(main_window, ".933")
        dialog = _wait_for(lambda: driver.find_dialog("盘后数据下载"), args.timeout)
    if dialog is None:
        LOGGER.error("未找到「盘后数据下载」对话框，可能不是标准 #32770 窗口")
        return 1
    LOGGER.info("下载对话框：%s / %s", dialog.class_name, dialog.title)

    result = LocalAgent(config, driver=driver, wait_seconds=0).probe()
    LOGGER.info("采样结果：\n%s", json.dumps(result, ensure_ascii=False, indent=2))
    LOGGER.info("选择器已写入：%s", config.selectors_path)
    return 0 if result.get("status") == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
