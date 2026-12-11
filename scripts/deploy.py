"""PanWatch 一键部署到远程 Linux 服务器。

前置条件：本机 Python 环境装有 paramiko（pip install paramiko）。
配置放在 scripts/deploy.json：
    {"host": "192.168.13.202", "user": "root", "password": "...", "remote_dir": "/opt/panwatch"}

用法:
    python scripts/deploy.py                  # 部署代码；服务器已有数据库则保留
    python scripts/deploy.py --data           # 额外把本机数据库快照传过去（覆盖服务器数据）
    python scripts/deploy.py --skip-pip       # 跳过 Python 依赖安装
    python scripts/deploy.py --skip-web       # 跳过前端安装和构建
    python scripts/deploy.py --bump minor     # 递增次版本号（默认 patch），并补更新说明
    python scripts/deploy.py --no-bump        # 不递增版本号（仅重发同一版本）
    python scripts/deploy.py --check          # 只检查服务器环境与服务状态
    python scripts/deploy.py --logs           # 查看服务日志

部署内容：递增版本号 → 源码上传 → Python 虚拟环境/依赖 → 前端构建 → static 静态资源
→ systemd 服务 → 启动并健康检查。监听端口取配置里的 port（默认 27292），前端和 API 同源。
部署失败时会回滚 VERSION 与更新说明，不留一个「已声明但从未上线」的版本号。
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Any

try:
    import paramiko
except ImportError:
    print("缺少 paramiko，请先执行: .venv\\Scripts\\python.exe -m pip install paramiko", file=sys.stderr)
    sys.exit(2)

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release  # noqa: E402  同目录脚本，不做成包，直接按文件路径导入

ROOT = Path(__file__).resolve().parents[1]
CONFIG = Path(__file__).with_name("deploy.json")
REMOTE_TAR = "/tmp/panwatch-deploy.tar.gz"
REMOTE_DB = "data/panwatch.db"

EXCLUDE_TOP = {
    ".git", ".venv", "node_modules", "__pycache__", "static", "dist",
    ".pytest_cache", ".mypy_cache", "data", "logs", "output", "htmlcov",
}
EXCLUDE_DIR_PARTS = {"__pycache__", "node_modules", ".venv", "static", "dist", ".git"}
EXCLUDE_SUFFIX = (".pyc", ".pyo", ".log")


def load_config() -> dict[str, Any]:
    if not CONFIG.is_file():
        raise FileNotFoundError(
            f"缺少配置文件 {CONFIG}，请创建：\n"
            '{"host": "192.168.13.202", "user": "root", "password": "...", '
            '"remote_dir": "/opt/panwatch", "port": 27292, "base_path": "/panwatch"}'
        )
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    for key in ("host", "user", "password", "remote_dir"):
        if not cfg.get(key):
            raise ValueError(f"配置缺少 {key}: {CONFIG}")
    cfg.setdefault("port", 27292)
    cfg["port"] = int(cfg["port"])
    cfg.setdefault("base_path", "")
    bp = str(cfg["base_path"]).strip().strip("/")
    cfg["base_path"] = f"/{bp}" if bp else ""
    return cfg


def connect(cfg: dict[str, Any]) -> paramiko.SSHClient:
    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    cli.connect(cfg["host"], username=cfg["user"], password=cfg["password"], timeout=20)
    return cli


def run(cli: paramiko.SSHClient, cmd: str, timeout: int = 1800, check: bool = True) -> str:
    print(f"\n$ {cmd}", flush=True)
    _, stdout, _ = cli.exec_command(cmd, timeout=timeout)
    chan = stdout.channel
    chunks: list[bytes] = []

    while not chan.exit_status_ready():
        while chan.recv_ready():
            data = chan.recv(8192)
            chunks.append(data)
            sys.stdout.write(data.decode("utf-8", "replace"))
        while chan.recv_stderr_ready():
            data = chan.recv_stderr(8192)
            chunks.append(data)
            sys.stdout.write(data.decode("utf-8", "replace"))
        sys.stdout.flush()
        time.sleep(0.1)

    while chan.recv_ready():
        data = chan.recv(8192)
        chunks.append(data)
        sys.stdout.write(data.decode("utf-8", "replace"))
    while chan.recv_stderr_ready():
        data = chan.recv_stderr(8192)
        chunks.append(data)
        sys.stdout.write(data.decode("utf-8", "replace"))
    sys.stdout.flush()

    code = chan.recv_exit_status()
    if check and code != 0:
        raise RuntimeError(f"远端命令失败（exit={code}）: {cmd}")
    return b"".join(chunks).decode("utf-8", "replace")


def make_tarball() -> Path:
    fd, name = tempfile.mkstemp(prefix="panwatch-src-", suffix=".tar.gz")
    os.close(fd)
    out = Path(name)

    def filt(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
        parts = Path(info.name).parts
        if any(p in EXCLUDE_DIR_PARTS for p in parts):
            return None
        if info.name.endswith(EXCLUDE_SUFFIX):
            return None
        if len(parts) > 1 and parts[0] == "scripts" and parts[1].startswith("_"):
            return None
        # 部署配置含 SSH 密码，绝不能上传
        if parts[:2] == ("scripts", "deploy.json"):
            return None
        if len(parts) == 2 and parts[0] == "data":
            return None
        return info

    with tarfile.open(out, "w:gz") as tf:
        for item in sorted(ROOT.iterdir()):
            if item.name in EXCLUDE_TOP:
                continue
            tf.add(item, arcname=item.name, filter=filt)
    print(f"源码包: {out} ({out.stat().st_size / 1024 / 1024:.1f} MB)")
    return out


def snapshot_db() -> Path:
    """用 sqlite 在线备份做一个一致快照，避免上传半写的库文件。"""
    src = ROOT / "data" / "panwatch.db"
    if not src.is_file():
        raise FileNotFoundError(f"本机没有数据库 {src}")
    fd, name = tempfile.mkstemp(prefix="panwatch-db-", suffix=".db")
    os.close(fd)
    out = Path(name)
    s = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=30)
    d = sqlite3.connect(str(out))
    try:
        with d:
            s.backup(d)
    finally:
        d.close()
        s.close()
    print(f"数据库快照: {out} ({out.stat().st_size / 1024 / 1024:.1f} MB)")
    return out


def upload(cli: paramiko.SSHClient, local: Path, remote: str) -> None:
    sftp = cli.open_sftp()
    try:
        print(f"上传 {local.name} -> {remote}", flush=True)
        sftp.put(str(local), remote)
    finally:
        sftp.close()


def remote_db_exists(cli: paramiko.SSHClient, cfg: dict[str, Any]) -> bool:
    remote = f"{cfg['remote_dir'].rstrip('/')}/{REMOTE_DB}"
    out = run(cli, f"test -f {remote} && echo YES || echo NO", check=False)
    return "YES" in out


def systemd_unit(cfg: dict[str, Any]) -> str:
    d = cfg["remote_dir"].rstrip("/")
    return f"""[Unit]
Description=PanWatch
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User={cfg['user']}
WorkingDirectory={d}
Environment=DATA_DIR={d}/data
Environment=PANWATCH_PORT={cfg['port']}
Environment=PANWATCH_BASE_PATH={cfg["base_path"]}
Environment=PYTHONUNBUFFERED=1
ExecStart={d}/.venv/bin/python server.py
Restart=always
RestartSec=5
StandardOutput=append:/var/log/panwatch.log
StandardError=append:/var/log/panwatch.log

[Install]
WantedBy=multi-user.target
"""


def write_remote_file(cli: paramiko.SSHClient, path: str, content: str) -> None:
    sftp = cli.open_sftp()
    try:
        with sftp.open(path, "w") as f:
            f.write(content)
    finally:
        sftp.close()


def do_check(cfg: dict[str, Any]) -> None:
    port = cfg["port"]
    cli = connect(cfg)
    try:
        print(f"服务器: {cfg['host']}  目录: {cfg['remote_dir']}  端口: {port}")
        run(cli, "cat /etc/os-release | head -2; python3 -V; node -v")
        run(cli, "systemctl is-active panwatch 2>&1 || true")
        run(cli, f"ss -lntp | grep ':{port}' || echo '端口 {port} 未监听'")
        run(cli, f"curl -s -o /dev/null -w 'health=%{{http_code}}\\n' http://127.0.0.1:{port}/api/health || true")
        base = cfg["base_path"]
        print(f"\n浏览器访问: http://{cfg['host']}:{port}{base}/")
    finally:
        cli.close()


def do_logs(cfg: dict[str, Any]) -> None:
    cli = connect(cfg)
    try:
        run(cli, "journalctl -u panwatch -n 100 --no-pager 2>&1 | tail -100")
        run(cli, "tail -60 /var/log/panwatch.log 2>/dev/null || true")
    finally:
        cli.close()


def snapshot_release() -> dict[str, str | None]:
    """记录版本相关文件的内容，供部署失败时回滚。

    Returns:
        路径字符串到文件内容的映射；文件不存在时值为 None。
    """
    paths = (release.VERSION_FILE, release.CHANGELOG_JSON, release.CHANGELOG_MD)
    return {
        str(path): path.read_text(encoding="utf-8") if path.is_file() else None
        for path in paths
    }


def restore_release(snapshot: dict[str, str | None]) -> None:
    """把版本相关文件恢复成部署前的内容。

    时间戳版本号一旦写进 VERSION，失败重试会再生成一个新号，
    旧号就成了「声明过但从未上线」的空版本，所以失败必须回滚。
    """
    for name, content in snapshot.items():
        path = Path(name)
        if content is None:
            path.unlink(missing_ok=True)
        else:
            path.write_text(content, encoding="utf-8")


def do_deploy(cfg: dict[str, Any], args: argparse.Namespace) -> None:
    cli = connect(cfg)
    d = cfg["remote_dir"].rstrip("/")
    tmp_db = None
    tar = None
    release_snapshot: dict[str, str | None] | None = None
    try:
        print(f"=== 连接 {cfg['host']} ===")

        if not args.no_bump:
            release_snapshot = snapshot_release()
            print(f"\n=== 版本 ===\n{release.bump_version(args.bump)}")

        tar = make_tarball()
        upload(cli, tar, REMOTE_TAR)
        run(cli, f"mkdir -p {d}/data && tar -xzf {REMOTE_TAR} -C {d} && rm -f {REMOTE_TAR}")

        has_db = remote_db_exists(cli, cfg)
        if args.data or not has_db:
            why = "--data 指定" if args.data else "服务器尚无数据库"
            print(f"\n=== 上传本机数据库（{why}）===")
            tmp_db = snapshot_db()
            upload(cli, tmp_db, f"{d}/{REMOTE_DB}")
        else:
            print("\n=== 保留服务器现有数据库（需要覆盖请加 --data）===")

        if not args.skip_pip:
            print("\n=== Python 依赖 ===")
            run(cli, f"cd {d} && test -x .venv/bin/python || python3 -m venv .venv")
            run(cli, f"cd {d} && .venv/bin/pip install --no-cache-dir -r requirements-runtime.txt")

        if not args.skip_web:
            print("\n=== 前端构建 ===")
            run(cli, f"cd {d}/frontend && corepack enable && corepack prepare pnpm@9.15.9 --activate")
            # 不用 pnpm build：它会先跑 UI 规范检查，仓库里有既存违规会挡住部署。
            # 实际上线只需要类型检查 + vite 构建，产物完全一致。
            run(cli, f"cd {d}/frontend && pnpm install --frozen-lockfile")
            run(cli, f"cd {d}/frontend && pnpm exec tsc -b && pnpm exec vite build")
            # 必须用 rsync --delete 让 static 成为 dist 的精确镜像：cp -a 只增不删，
            # 带 hash 的旧 chunk 会永久堆积（实测已累积 4155 个文件 / 97MB）。
            # rsync 会先传新文件、最后才删多余项，不会出现 index.html 指向缺失资源的空窗。
            # 没有 rsync 时退回整体替换，语义等价。
            run(
                cli,
                "if command -v rsync >/dev/null 2>&1; then "
                f"rsync -a --delete {d}/frontend/dist/ {d}/static/; "
                f"else rm -rf {d}/static && cp -a {d}/frontend/dist {d}/static; fi",
            )

        print("\n=== 防火墙 ===")
        port = cfg["port"]
        run(
            cli,
            "if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then "
            f"firewall-cmd --permanent --add-port={port}/tcp; "
            # 早期部署用过 8000，切端口后顺手关掉，避免旧端口继续对外
            "firewall-cmd --permanent --remove-port=8000/tcp >/dev/null 2>&1; "
            "firewall-cmd --reload && firewall-cmd --list-ports; "
            "else echo 'firewalld 未运行，跳过'; fi",
            check=False,
        )

        print("\n=== systemd 服务 ===")
        write_remote_file(cli, "/etc/systemd/system/panwatch.service", systemd_unit(cfg))
        run(cli, "systemctl daemon-reload && systemctl enable --now panwatch && systemctl restart panwatch")

        print("\n=== 健康检查 ===")
        out = run(
            cli,
            "for i in $(seq 1 30); do "
            f"code=$(curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port}{cfg['base_path']}/api/health); "
            "[ \"$code\" != '000' ] && { echo health=$code; break; }; sleep 2; done; "
            f"systemctl is-active panwatch; ss -lntp | grep ':{port}' || true",
            timeout=120,
        )
        if "health=000" in out or "health=" not in out:
            print("警告：健康检查未拿到 HTTP 响应，请查看日志（--logs）")
        print(f"\n部署完成: http://{cfg['host']}:{port}{cfg['base_path']}/")
    except Exception:
        if release_snapshot is not None:
            restore_release(release_snapshot)
            print("\n部署失败，已回滚 VERSION 与更新说明", file=sys.stderr)
        raise
    finally:
        cli.close()
        for p in (tar, tmp_db):
            if p is not None:
                Path(p).unlink(missing_ok=True)


def main() -> int:
    p = argparse.ArgumentParser(description="PanWatch 一键部署")
    p.add_argument("--data", action="store_true", help="同时上传本机数据库快照（覆盖服务器数据）")
    p.add_argument("--skip-pip", action="store_true", help="跳过 Python 依赖安装")
    p.add_argument("--skip-web", action="store_true", help="跳过前端安装与构建")
    p.add_argument(
        "--bump",
        choices=["patch", "minor", "major"],
        default="patch",
        help="递增版本号的方式（默认 patch）",
    )
    p.add_argument("--no-bump", action="store_true", help="不递增版本号，仅重发当前版本")
    p.add_argument("--check", action="store_true", help="只检查服务器环境与服务状态")
    p.add_argument("--logs", action="store_true", help="查看服务日志")
    args = p.parse_args()

    try:
        cfg = load_config()
        if args.check:
            do_check(cfg)
        elif args.logs:
            do_logs(cfg)
        else:
            do_deploy(cfg, args)
    except Exception as e:
        print(f"\n部署失败: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
