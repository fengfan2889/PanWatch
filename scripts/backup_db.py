"""PanWatch 数据库备份（手动 / 开机自动）。

用法:
    python scripts/backup_db.py                        # 备份到 OneDrive
    python scripts/backup_db.py --tag manual           # 加标记，便于区分手动备份
    python scripts/backup_db.py --keep 60              # 保留最近 60 份
    python scripts/backup_db.py --install-autostart    # 安装开机自动备份
    python scripts/backup_db.py --uninstall-autostart  # 取消开机自动备份
    python scripts/backup_db.py --quiet                # 静默模式（启动脚本用）

自动备份写入用户「启动」文件夹，登录后自动执行一次；
备份文件放在 F:\\jyw\\OneDrive\\backup\\PanWatch，由 OneDrive 同步。

备份使用 sqlite3 的在线备份 API，应用正在运行时也能拿到一致快照，
不需要停服务，也不会复制半写的 WAL。
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DEST = Path(r"F:\jyw\OneDrive\backup\PanWatch")
PREFIX = "panwatch_"
SUFFIX = ".db"
LOG_NAME = "backup.log"
AUTOSTART_NAME = "PanWatch_DB_Backup.bat"


def db_path() -> Path:
    """与后端 get_data_dir() 使用同一套解析规则。"""
    configured = os.environ.get("DATA_DIR", "").strip()
    base = Path(configured).expanduser() if configured else PROJECT_ROOT / "data"
    return (base / "panwatch.db").resolve()


def autostart_path() -> Path:
    appdata = os.environ.get("APPDATA", "")
    if not appdata:
        raise RuntimeError("找不到 APPDATA，无法确定「启动」文件夹")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / AUTOSTART_NAME


def write_log(dest: Path, message: str, quiet: bool) -> None:
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S}  {message}\n"
    try:
        with (dest / LOG_NAME).open("a", encoding="utf-8") as f:
            f.write(line)
    except OSError:
        pass
    if not quiet:
        sys.stdout.write(line)


def do_backup(dest: Path, keep: int, tag: str, quiet: bool) -> int:
    src = db_path()
    if not src.is_file():
        write_log(dest, f"失败：找不到数据库 {src}", quiet)
        return 1
    try:
        dest.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        print(f"失败：无法创建备份目录 {dest}: {e}", file=sys.stderr)
        return 1

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    suffix = f"_{tag}" if tag else ""
    target = dest / f"{PREFIX}{stamp}{suffix}{SUFFIX}"
    tmp = target.with_name(target.name + ".tmp")

    src_conn: sqlite3.Connection | None = None
    dst_conn: sqlite3.Connection | None = None
    try:
        src_conn = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=30)
        dst_conn = sqlite3.connect(str(tmp))
        with dst_conn:
            src_conn.backup(dst_conn)
    except sqlite3.Error as e:
        write_log(dest, f"失败：备份出错 {e}", quiet)
        tmp.unlink(missing_ok=True)
        return 1
    finally:
        if dst_conn is not None:
            dst_conn.close()
        if src_conn is not None:
            src_conn.close()

    os.replace(tmp, target)
    size_mb = target.stat().st_size / 1024 / 1024

    # 文件名包含时间戳，字典序即时间序；只保留最新的 keep 份
    removed = 0
    for old in sorted(dest.glob(f"{PREFIX}*{SUFFIX}"), reverse=True)[max(keep, 1):]:
        try:
            old.unlink()
            removed += 1
        except OSError:
            pass

    write_log(
        dest,
        f"完成 {target.name} ({size_mb:.1f} MB)，清理旧备份 {removed} 份，保留上限 {keep}",
        quiet,
    )
    return 0


def install_autostart(quiet: bool) -> int:
    target = autostart_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    python = PROJECT_ROOT / ".venv" / "Scripts" / "python.exe"
    if not python.is_file():
        python = Path(sys.executable)
    script = PROJECT_ROOT / "scripts" / "backup_db.py"
    # 路径均为 ASCII，避免 .bat 在中文 Windows 下编码错乱
    content = f'@echo off\r\n"{python}" "{script}" --quiet\r\n'
    target.write_text(content, encoding="ascii")
    if not quiet:
        print(f"已安装开机自动备份: {target}")
        print(f"执行内容: {content.strip()}")
    return 0


def uninstall_autostart(quiet: bool) -> int:
    target = autostart_path()
    if target.exists():
        target.unlink()
        if not quiet:
            print(f"已取消开机自动备份: {target}")
    elif not quiet:
        print("没有找到已安装的自动备份任务")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="PanWatch 数据库备份")
    p.add_argument("--dest", type=Path, default=DEFAULT_DEST, help="备份目录")
    p.add_argument("--keep", type=int, default=90, help="保留最近多少份（默认 90）")
    p.add_argument("--tag", default="", help="文件名标记，例如 manual")
    p.add_argument("--quiet", action="store_true", help="静默模式")
    p.add_argument("--install-autostart", action="store_true", help="安装开机自动备份")
    p.add_argument("--uninstall-autostart", action="store_true", help="取消开机自动备份")
    args = p.parse_args()

    if args.install_autostart and args.uninstall_autostart:
        print("参数冲突：不能同时安装和取消自动备份", file=sys.stderr)
        return 2
    if args.install_autostart:
        return install_autostart(args.quiet)
    if args.uninstall_autostart:
        return uninstall_autostart(args.quiet)
    return do_backup(args.dest, args.keep, args.tag, args.quiet)


if __name__ == "__main__":
    sys.exit(main())
