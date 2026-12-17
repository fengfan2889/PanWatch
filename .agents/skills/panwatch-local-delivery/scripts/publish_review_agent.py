"""把本地同步组件源码直接发布到本机已解压目录。

用户在本机 `panwatch-review-agent/` 里已经装好 `.venv`，并生成了带 token 的
`start_agent.cmd`。后续修改 agent 时只同步源码清单，不覆盖这些本地状态。

Example:
    python .agents/skills/panwatch-local-delivery/scripts/publish_review_agent.py
"""

# region imports
from __future__ import annotations

import argparse
import logging
import shutil
import sys
from datetime import datetime
from pathlib import Path

SCRIPT_ROOT = Path(__file__).resolve()
REPO_ROOT = SCRIPT_ROOT.parents[4]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.review_agent.package_files import AGENT_SOURCE_FILES  # noqa: E402
from tools.review_agent.protocol import (  # noqa: E402
    port_from_start_script,
    register_protocol_now,
    write_launcher_scripts,
)
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
DEFAULT_TARGET = REPO_ROOT / "panwatch-review-agent"
PRESERVED_FILES = (".venv", "install.cmd", "start_agent.cmd", "requirements-agent.txt")
# endregion


def publish_agent(target: Path, source_root: Path = REPO_ROOT) -> list[Path]:
    """同步 agent 源码到目标目录，保留本地环境与启动配置。

    Args:
        target (Path): 已解压的 `panwatch-review-agent` 目录。
        source_root (Path): PanWatch 仓库根目录。

    Returns:
        list[Path]: 本次覆盖写入的目标文件。

    Raises:
        FileNotFoundError: 源清单中的文件缺失，或目标目录不存在。
    """
    if not target.is_dir():
        raise FileNotFoundError(f"目标目录不存在: {target}")

    written: list[Path] = []
    for relative in AGENT_SOURCE_FILES:
        source = source_root / relative
        if not source.is_file():
            raise FileNotFoundError(f"源文件缺失: {source}")
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        written.append(destination)

    start_script = target / "start_agent.cmd"
    port = (
        port_from_start_script(start_script.read_text(encoding="utf-8", errors="ignore"))
        if start_script.is_file()
        else 27531
    )
    written.extend(write_launcher_scripts(target, port))

    version = (source_root / "VERSION").read_text(encoding="utf-8").strip()
    stamp = datetime.now().isoformat(timespec="seconds")
    (target / "PUBLISHED.txt").write_text(
        f"version={version}\npublished_at={stamp}\nsource={source_root}\nrestart_required=true\n",
        encoding="utf-8",
    )
    missing = [name for name in PRESERVED_FILES if not (target / name).exists()]
    if missing:
        LOGGER.warning("目标目录缺少本地状态文件，可能需要重新下载安装包: %s", ", ".join(missing))
    LOGGER.info("已发布 %d 个文件到 %s（版本 %s）", len(written), target, version)
    LOGGER.warning("若 agent 已在运行，必须关闭旧窗口并重新运行 start_agent.cmd，否则仍加载旧代码")
    return written


def main() -> None:
    """命令行入口。"""
    parser = argparse.ArgumentParser(description="发布本地同步组件源码到已解压目录")
    parser.add_argument("--target", type=Path, default=DEFAULT_TARGET, help="目标目录")
    parser.add_argument("--source", type=Path, default=REPO_ROOT, help="PanWatch 仓库根目录")
    parser.add_argument("--restart", action="store_true", help="发布后在独立 cmd 窗口自动重启 agent")
    parser.add_argument("--register-protocol", action="store_true", help="在当前用户注册 panwatch-agent:// 协议")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    publish_agent(args.target.resolve(), args.source.resolve())
    if args.register_protocol:
        command = register_protocol_now(args.target.resolve())
        LOGGER.info("已注册 panwatch-agent:// 协议: %s", command)
    if args.restart:
        from restart_review_agent import restart_agent

        restart_agent(args.target.resolve())


if __name__ == "__main__":
    main()
