"""版本号与更新说明的一致性测试。"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

from src.modules.administration.update_checker import _parse_semver

ROOT = Path(__file__).resolve().parents[1]


def _load_release_module() -> ModuleType:
    """按文件路径加载 scripts/release.py（scripts 不是包，无法直接 import）。

    必须先注册到 sys.modules：dataclass 装饰器要靠 cls.__module__ 反查模块字典，
    匿名模块会让它拿到 None 直接报错。
    """
    spec = importlib.util.spec_from_file_location("release_under_test", ROOT / "scripts" / "release.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules["release_under_test"] = module
    spec.loader.exec_module(module)
    return module


release = _load_release_module()


class TestVersionParse:
    """VERSION 文件的解析与递增。"""

    def test_parses_semver_with_timestamp(self):
        """解析 X.Y.Z-时间戳格式"""
        version = release.Version.parse("0.1.0-20261211093937")
        assert (version.major, version.minor, version.patch) == (0, 1, 0)
        assert version.stamp == "20261211093937"
        assert str(version) == "0.1.0-20261211093937"

    @pytest.mark.parametrize("raw", ["0.1.0", "0.1", "dev", "0.1.0-2026", "v0.1.0-20261211093937"])
    def test_rejects_malformed_version(self, raw: str):
        """格式不符直接报错，避免把非法版本写进产物"""
        with pytest.raises(ValueError):
            release.Version.parse(raw)

    def test_bump_resets_lower_segments_and_takes_new_stamp(self):
        """递增时低位归零，并换成本次构建的时间戳"""
        base = release.Version.parse("1.2.3-20260101000000")
        assert str(base.bump("patch", "20261211093937")) == "1.2.4-20261211093937"
        assert str(base.bump("minor", "20261211093937")) == "1.3.0-20261211093937"
        assert str(base.bump("major", "20261211093937")) == "2.0.0-20261211093937"
        with pytest.raises(ValueError):
            base.bump("nope", "20261211093937")

    def test_stamp_maps_to_local_iso_time(self):
        """时间戳按本地时区解释，界面上显示的就是发布时的墙上时间"""
        assert release.iso_from_stamp("20261211093937").startswith("2026-12-11T09:39:37")


class TestUpdateCheckerAcceptsStamp:
    """升级检测要能忽略构建时间戳，否则带时间的版本永远比不出高低。"""

    def test_stamped_version_parses_as_semver(self):
        """0.1.0-时间戳 参与比较时只取前三段"""
        assert _parse_semver("0.1.0-20261211093937") == (0, 1, 0)
        assert _parse_semver("v1.2.3") == (1, 2, 3)

    @pytest.mark.parametrize("raw", ["dev", "0.2.0-beta", "0.2.0-abc", "0.2.0-2026"])
    def test_rejects_non_comparable_versions(self, raw: str):
        """只放宽本项目的时间戳后缀，其它后缀不能混进比较"""
        assert _parse_semver(raw) is None

    def test_newer_patch_still_wins(self):
        """带时间戳的版本之间仍按语义化大小比较"""
        assert _parse_semver("0.1.1-20261211093937") > _parse_semver("0.1.0-20261211093937")


class TestChangelog:
    """更新说明的补齐与渲染。"""

    def test_ensure_release_skips_existing_version(self):
        """同一版本不会重复插入"""
        data = {"releases": [{"version": "0.1.0-20261211093937", "items": []}]}
        assert release.ensure_release(data, release.Version.parse("0.1.0-20261211093937")) is False
        assert len(data["releases"]) == 1

    def test_render_markdown_labels_modules(self):
        """Markdown 用中文模块名，不暴露内部 key"""
        data = {
            "releases": [
                {
                    "version": "0.1.0-20261211093937",
                    "title": "首个版本",
                    "items": [{"module": "kline", "kind": "feat", "text": "新增 K 线面板"}],
                }
            ]
        }
        markdown = release.render_markdown(data)
        assert "## v0.1.0-20261211093937 · 2026-12-11 09:39" in markdown
        assert "**K线** · 新增：新增 K 线面板" in markdown
        assert "kline" not in markdown

    def test_unknown_module_falls_back_to_raw_key(self):
        """自动条目里出现的陌生模块名原样保留，不丢信息"""
        data = {"releases": [{"version": "0.1.1-20261211100000", "items": [{"module": "portfolio", "text": "x"}]}]}
        assert "**portfolio**" in release.render_markdown(data)


class TestRepositoryState:
    """仓库里真实的 VERSION 与更新说明必须自洽。"""

    def test_repository_is_consistent(self):
        """VERSION、changelog.json、CHANGELOG.md 三者一致"""
        assert release.check() == []
