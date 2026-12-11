"""版本号与更新说明的唯一维护入口。

VERSION 文件形如 ``0.1.0-20261211093937``：语义化版本 + 构建时间戳。
时间戳只作构建标识，不参与版本比较（见 ``update_checker._parse_semver``），
所以升级检测仍然按 0.1.0 / 0.1.1 比较，不会因为带时间而失效。

更新说明的唯一源是 ``frontend/src/data/changelog.json``：前端弹窗直接 import 它，
``docs/CHANGELOG.md`` 由本脚本渲染生成，不要手改 md，否则两份内容会分叉。

Example:
    python scripts/release.py bump --kind patch
    python scripts/release.py render
    python scripts/release.py check
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

ROOT = Path(__file__).resolve().parents[1]
VERSION_FILE = ROOT / "VERSION"
CHANGELOG_JSON = ROOT / "frontend" / "src" / "data" / "changelog.json"
CHANGELOG_MD = ROOT / "docs" / "CHANGELOG.md"

STAMP_FORMAT = "%Y%m%d%H%M%S"
_VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)-(\d{14})$")
# 从 commit 主题推断模块与类型，用于自动补一条变更说明
_SUBJECT_RE = re.compile(r"^(feat|fix|refactor|chore|docs|test|style|perf)(?:\(([^)]+)\))?:\s*(.+)$")

# Markdown 是仓库里的中文文档，模块/类型在这里落中文；
# 前端弹窗按当前语言显示，走 i18n 的 version.modules / version.kinds。
# 两处语言不同，不算重复实现，但新增模块时两边都要补。
MODULE_LABELS = {
    "version": "版本",
    "kline": "K线",
    "indicator": "指标",
    "scoring": "评分",
    "ui": "界面",
    "deploy": "部署",
    "other": "其他",
}
KIND_LABELS = {
    "feat": "新增",
    "fix": "修复",
    "refactor": "重构",
    "chore": "杂项",
    "docs": "文档",
    "test": "测试",
    "perf": "性能",
    "style": "样式",
}


@dataclass(frozen=True)
class Version:
    """语义化版本 + 构建时间戳。

    Example:
        >>> str(Version.parse("0.1.0-20261211093937").bump("patch", "20261211100000"))
        '0.1.1-20261211100000'
    """

    major: int
    minor: int
    patch: int
    stamp: str

    @classmethod
    def parse(cls, raw: str) -> Version:
        """解析 VERSION 文件内容。

        Args:
            raw: 形如 ``0.1.0-20261211093937`` 的版本字符串。

        Returns:
            解析后的版本对象。

        Raises:
            ValueError: 格式不匹配时抛出，避免把非法版本号写进产物。
        """
        match = _VERSION_RE.match(raw.strip())
        if not match:
            raise ValueError(f"版本号格式应为 X.Y.Z-YYYYMMDDHHMMSS，实际为 {raw!r}")
        return cls(int(match.group(1)), int(match.group(2)), int(match.group(3)), match.group(4))

    def bump(self, kind: str, stamp: str) -> Version:
        """按语义化规则递增，同时换成新的构建时间戳。

        Args:
            kind: ``patch`` / ``minor`` / ``major``。
            stamp: 新的 14 位时间戳。

        Returns:
            递增后的版本对象。

        Raises:
            ValueError: 递增类型不受支持。
        """
        if kind == "major":
            return Version(self.major + 1, 0, 0, stamp)
        if kind == "minor":
            return Version(self.major, self.minor + 1, 0, stamp)
        if kind == "patch":
            return Version(self.major, self.minor, self.patch + 1, stamp)
        raise ValueError(f"不支持的递增类型: {kind}")

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}-{self.stamp}"


def read_version(path: Path = VERSION_FILE) -> Version:
    """读取并解析 VERSION 文件。

    Args:
        path: VERSION 文件路径，默认仓库根目录。

    Returns:
        解析后的版本对象。

    Raises:
        FileNotFoundError: 文件不存在。
        ValueError: 文件内容不是合法版本号。
    """
    return Version.parse(path.read_text(encoding="utf-8"))


def write_version(version: Version, path: Path = VERSION_FILE) -> None:
    """把版本号写回 VERSION 文件（保留末尾换行，便于 cat 与 diff）。"""
    path.write_text(f"{version}\n", encoding="utf-8")


def iso_from_stamp(stamp: str) -> str:
    """把 14 位时间戳转成带本地时区偏移的 ISO 时间。

    时间戳由本机生成，按本地时区解释，这样界面上显示的就是发布时的墙上时间。
    """
    return datetime.strptime(stamp, STAMP_FORMAT).astimezone().isoformat(timespec="seconds")


def load_changelog(path: Path = CHANGELOG_JSON) -> dict[str, Any]:
    """读取更新说明 JSON；文件缺失时返回空结构，便于首次初始化。"""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"releases": []}
    except json.JSONDecodeError as exc:
        raise ValueError(f"{path} 不是合法 JSON: {exc}") from exc
    data.setdefault("releases", [])
    return data


def save_changelog(data: dict[str, Any], path: Path = CHANGELOG_JSON) -> None:
    """写回更新说明 JSON，保持稳定缩进，避免无意义 diff。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _run_git(args: list[str]) -> str:
    """执行只读 git 命令；失败时返回空串并记日志，不让版本发布被 git 阻塞。"""
    try:
        result = subprocess.run(
            ["git", *args],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, FileNotFoundError) as exc:
        logger.warning("git %s 执行失败，自动条目将为空: %s", " ".join(args), exc)
        return ""
    return result.stdout.strip()


def _item_from_subject(subject: str) -> dict[str, str]:
    """把 commit 主题拆成模块 / 类型 / 文案，让自动条目也能读出信息。"""
    match = _SUBJECT_RE.match(subject)
    if not match:
        return {"module": "其他", "kind": "chore", "text": subject}
    return {"module": match.group(2) or "其他", "kind": match.group(1), "text": match.group(3)}


def build_auto_release(version: Version, data: dict[str, Any]) -> dict[str, Any]:
    """按上一版本的 commit 区间生成一条待人工润色的变更说明。"""
    releases = data.get("releases") or []
    since = releases[0].get("commit") if releases else None
    args = ["log", "--pretty=%s"]
    args.append(f"{since}..HEAD" if since else "-20")
    subjects = [line for line in _run_git(args).splitlines() if line.strip()]
    return {
        "version": str(version),
        "released_at": iso_from_stamp(version.stamp),
        "commit": _run_git(["rev-parse", "HEAD"]),
        "title": "",
        "items": [_item_from_subject(subject) for subject in subjects],
    }


def ensure_release(data: dict[str, Any], version: Version) -> bool:
    """保证更新说明里有当前版本；返回是否新增了一条。

    自动补的条目来自 commit 主题，只作为兜底：正常发布应先把条目写清楚再 bump。
    """
    if any(release.get("version") == str(version) for release in data["releases"]):
        return False
    data["releases"].insert(0, build_auto_release(version, data))
    return True


def render_markdown(data: dict[str, Any]) -> str:
    """把更新说明渲染成 Markdown 文档。"""
    lines = [
        "# 更新说明",
        "",
        "<!-- 本文件由 scripts/release.py 从 frontend/src/data/changelog.json 生成，请勿直接编辑。 -->",
        "",
    ]
    for release in data["releases"]:
        stamp = str(release.get("version", "")).rsplit("-", 1)[-1]
        when = iso_from_stamp(stamp)[:16].replace("T", " ") if len(stamp) == 14 else ""
        lines.append(f"## v{release.get('version', '')} · {when}")
        lines.append("")
        if release.get("title"):
            lines.append(str(release["title"]))
            lines.append("")
        for item in release.get("items", []):
            raw_module = str(item.get("module") or "other")
            raw_kind = str(item.get("kind") or "")
            module = MODULE_LABELS.get(raw_module, raw_module)
            kind = KIND_LABELS.get(raw_kind, raw_kind)
            prefix = f"**{module}** · {kind}" if kind else f"**{module}**"
            lines.append(f"- {prefix}：{item.get('text', '')}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def write_markdown(data: dict[str, Any], path: Path = CHANGELOG_MD) -> None:
    """写出 Markdown 文档，目录不存在时创建。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(render_markdown(data), encoding="utf-8")


def bump_version(kind: str, *, auto_entry: bool = True) -> Version:
    """递增版本号、补齐更新说明并刷新 Markdown。

    Args:
        kind: ``patch`` / ``minor`` / ``major``。
        auto_entry: 当前版本没有更新说明时，是否用 commit 主题自动补一条。

    Returns:
        新的版本对象。
    """
    current = read_version()
    new_version = current.bump(kind, datetime.now().strftime(STAMP_FORMAT))
    data = load_changelog()
    if auto_entry and ensure_release(data, new_version):
        logger.info("已按 commit 主题自动补 %s 的更新说明，建议人工润色", new_version)
        save_changelog(data)
    write_version(new_version)
    write_markdown(data)
    return new_version


def check() -> list[str]:
    """校验版本与更新说明的一致性，返回问题列表（空列表表示通过）。"""
    problems: list[str] = []
    try:
        current = read_version()
    except (FileNotFoundError, ValueError) as exc:
        return [f"VERSION 读取失败: {exc}"]

    data = load_changelog()
    releases = data["releases"]
    if not releases:
        problems.append("changelog.json 里没有任何版本记录")
        return problems

    versions = [str(release.get("version", "")) for release in releases]
    if str(current) not in versions:
        problems.append(f"VERSION 是 {current}，但 changelog.json 里没有这一版")
    duplicates = {version for version in versions if versions.count(version) > 1}
    if duplicates:
        problems.append(f"版本重复: {', '.join(sorted(duplicates))}")
    for release in releases:
        try:
            Version.parse(str(release.get("version", "")))
        except ValueError as exc:
            problems.append(str(exc))
        if not release.get("items"):
            problems.append(f"{release.get('version')} 没有任何变更条目")
    if versions != sorted(versions, key=lambda value: Version.parse(value).stamp, reverse=True):
        problems.append("版本未按发布时间倒序排列")
    if CHANGELOG_MD.exists() and CHANGELOG_MD.read_text(encoding="utf-8") != render_markdown(data):
        problems.append("docs/CHANGELOG.md 与 changelog.json 不一致，请运行 render")
    return problems


def main(argv: list[str] | None = None) -> int:
    """命令行入口。"""
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    parser = argparse.ArgumentParser(description="PanWatch 版本号与更新说明")
    sub = parser.add_subparsers(dest="command", required=True)

    bump = sub.add_parser("bump", help="递增版本号并刷新更新说明")
    bump.add_argument("--kind", choices=["patch", "minor", "major"], default="patch")
    bump.add_argument("--no-auto-entry", action="store_true", help="缺少条目时不自动生成")

    sub.add_parser("render", help="只按 JSON 重新生成 docs/CHANGELOG.md")
    sub.add_parser("check", help="校验版本与更新说明一致性")

    args = parser.parse_args(argv)
    if args.command == "bump":
        new_version = bump_version(args.kind, auto_entry=not args.no_auto_entry)
        print(f"新版本: {new_version}")
        return 0
    if args.command == "render":
        write_markdown(load_changelog())
        print(f"已生成 {CHANGELOG_MD.relative_to(ROOT)}")
        return 0

    problems = check()
    if problems:
        for problem in problems:
            print(f"✗ {problem}", file=sys.stderr)
        return 1
    print(f"✓ 版本与更新说明一致: {read_version()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
