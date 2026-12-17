"""新鲜度判定测试。

覆盖日线四态与财务清单判定；清单里的 md5 不参与本地完整性校验。

Example:
    python -m pytest tests/test_review_freshness.py -v
"""

# region imports
from __future__ import annotations

import pytest

from src.modules.review.parsers import TdxFormatError
from src.modules.review.services.freshness import (
    FreshnessState,
    check_freshness,
    missing_report_periods,
    parse_gpcw_manifest,
)
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
TRADING_DATES = [
    "2026-12-03",
    "2026-12-04",
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
]
MANIFEST = """gpcw20261231.zip,ae51408d5a2434fa568770da80aae78f,164
gpcw20260930.zip,d67254029b91839e27ad16d438eea5d1,5494961
gpcw20260630.zip,89e3dc0626ef82c5c0faf7185780ce88,5957993
gpcw20260331.zip,1e4c985d1c6f87f249c1fce5e3c53a9f,5310226
"""
# endregion


def test_四态判定按交易日而非自然日():
    """落后 1 个交易日与落后 3 个交易日要分开，长期不动的判停牌。"""
    report = check_freshness(
        {
            "600000": "2026-12-09",
            "000001": "2026-12-08",
            "601138": "2026-12-04",
            "920001": "2026-09-30",
        },
        "2026-12-09",
        TRADING_DATES,
    )

    assert report.items["600000"].state is FreshnessState.FRESH
    assert report.items["000001"].state is FreshnessState.LAG_1D
    assert report.items["601138"].state is FreshnessState.LAG_ND
    assert report.items["920001"].state is FreshnessState.SUSPENDED


def test_待补清单不包含停牌标的():
    """停牌标的进界面展示，但不能进「必须上传」的清单。"""
    report = check_freshness(
        {"600000": "2026-12-09", "000001": "2026-12-08", "920001": "2026-09-30"},
        "2026-12-09",
        TRADING_DATES,
    )

    assert report.stale_keys == ["000001"]


def test_基线不在交易日序列时拒绝():
    """基线错误会让所有标的被误判，必须显式失败。"""
    with pytest.raises(TdxFormatError):
        check_freshness({"600000": "2026-12-09"}, "2026-12-10", TRADING_DATES)


def test_清单过滤占位期():
    """164 字节的 zip 是占位，不能当成可下载报告期。"""
    periods = parse_gpcw_manifest(MANIFEST)

    assert periods == [
        ("20260930", 5_494_961),
        ("20260630", 5_957_993),
        ("20260331", 5_310_226),
    ]


def test_缺多期时逐期列出():
    """本地缺连续多期时全部列出，不能只列最新一期。"""
    server = ["20260930", "20260630", "20260331"]
    local = ["20260331"]

    assert missing_report_periods(server, local) == ["20260630", "20260930"]
