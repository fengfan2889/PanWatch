"""MACD 交叉窗口、MACD柱体趋势与反转信号的行为测试。"""
from __future__ import annotations

import pytest

from src.platform.marketdata.collectors import kline_collector
from src.platform.marketdata.collectors.kline_collector import (
    KlineCollector,
    KlineData,
    TechnicalIndicators,
    _detect_cross_within_window,
    _hist_reversal,
    _hist_trend,
)
from src.platform.marketdata.models import MarketCode


def _cross_series(
    cross_at: int, length: int, kind: str
) -> tuple[list[float], list[float]]:
    """构造在指定位置发生单次交叉的 DIF/DEA 序列。"""
    dif = [0.0] * length
    dea = [1.0] * length
    if kind == "金叉":
        for i in range(cross_at, length):
            dif[i] = 2.0
        return dif, dea
    dif = [2.0] * length
    for i in range(cross_at, length):
        dea[i] = 3.0
    return dif, dea


@pytest.mark.parametrize("kind", ["金叉", "死叉"])
def test_cross_is_marked_only_within_two_day_window(kind: str) -> None:
    """交叉当日及之后两日算事件，第三日起不再重复标记。"""
    length = 10
    cross_at = 4
    dif, dea = _cross_series(cross_at, length, kind)
    for i in range(cross_at, length):
        result, days = _detect_cross_within_window(dif[: i + 1], dea[: i + 1])
        if i - cross_at <= 2:
            assert result == kind
            # macd_cross_days 沿用旧语义：交叉当日计为 1
            assert days == i - cross_at + 1
        else:
            assert result is None
            assert days == i - cross_at + 1

    before, before_days = _detect_cross_within_window(dif[:cross_at], dea[:cross_at])
    assert before is None
    assert before_days is None


def test_cross_uses_latest_cross_not_current_alignment() -> None:
    """最近交叉在窗口外时，即使 DIF 仍在 DEA 上方也不返回金叉。"""
    dif = [0.0, 0.0, 2.0, 2.0, 2.0, 2.0, 2.0]
    dea = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0]
    kind, days = _detect_cross_within_window(dif, dea)
    assert kind is None
    assert days == 5


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ([-1.2, -0.8, -0.3], "上行"),
        ([1.2, 0.8, 0.3], "下行"),
        ([-0.5, -0.5, -0.4], "持平"),
        ([0.1, 0.3, 0.2], "持平"),
        ([1.0, 2.0], None),
    ],
)
def test_hist_trend_uses_last_three_values(values: list[float], expected: str | None) -> None:
    """趋势只看数值方向，不区分零轴上下；相等或非严格单调不算趋势。"""
    assert _hist_trend(values) == expected


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ([0.1, 0.4, 0.8, 0.5, 0.2], "上行反转"),
        ([0.8, 0.4, 0.1, 0.5, 0.9], "下行反转"),
        ([-1.0, -0.5, -0.1, -0.4, -0.8], "上行反转"),
        ([0.1, 0.4, 0.8, 0.8, 0.2], None),
        ([0.1, 0.4, 0.8, 0.5], None),
        ([0.1, 0.2, 0.3, 0.4, 0.5], None),
    ],
)
def test_hist_reversal_requires_strict_five_bar_shape(
    values: list[float], expected: str | None
) -> None:
    """反转必须是严格两上两下 / 两下两上，平值或不足五根均不算。"""
    assert _hist_reversal(values) == expected


def test_summary_uses_cross_event_without_day_suffix(monkeypatch: pytest.MonkeyPatch) -> None:
    """摘要里的金叉不再带“(N日)”，且输出MACD柱体趋势与反转字段。"""
    bars = [
        KlineData(date=f"2026-12-{i:02d}", open=10, close=10, high=11, low=9, volume=100)
        for i in range(1, 8)
    ]
    indicators = TechnicalIndicators(
        macd_cross="金叉",
        macd_cross_days=7,
        macd_alignment="DIF在DEA上方",
        macd_hist_trend="下行",
        macd_hist_reversal="上行反转",
    )
    collector = KlineCollector(MarketCode.CN)
    monkeypatch.setattr(collector, "get_klines", lambda *args, **kwargs: bars)
    monkeypatch.setattr(collector, "get_technical_indicators", lambda *args, **kwargs: indicators)

    summary = collector.get_kline_summary("601138")

    assert summary["macd_status"] == "金叉"
    assert "7日" not in summary["macd_status"]
    assert summary["macd_cross_days"] == 7
    assert summary["macd_alignment"] == "DIF在DEA上方"
    assert summary["macd_hist_trend"] == "下行"
    assert summary["macd_hist_reversal"] == "上行反转"


def test_summary_shows_alignment_when_cross_is_outside_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """窗口外不显示交叉，改用 DIF/DEA 相对位置描述当前状态。"""
    bars = [
        KlineData(date=f"2026-12-{i:02d}", open=10, close=10, high=11, low=9, volume=100)
        for i in range(1, 8)
    ]
    indicators = TechnicalIndicators(
        macd_cross=None,
        macd_cross_days=11,
        macd_alignment="DIF在DEA上方",
        macd_hist_trend="下行",
        macd_hist_reversal=None,
    )
    collector = KlineCollector(MarketCode.CN)
    monkeypatch.setattr(collector, "get_klines", lambda *args, **kwargs: bars)
    monkeypatch.setattr(collector, "get_technical_indicators", lambda *args, **kwargs: indicators)

    summary = collector.get_kline_summary("601138")

    assert summary["macd_status"] == "DIF在DEA上方"
    assert summary["macd_cross"] is None
    assert summary["macd_cross_days"] == 11
    assert summary["macd_hist_reversal"] is None


def test_calculate_technical_exposes_new_signals(monkeypatch: pytest.MonkeyPatch) -> None:
    """技术指标对象需携带交叉窗口、相对位置、趋势与反转字段。"""
    closes = [10.0 + i * 0.2 for i in range(40)]
    bars = [
        KlineData(
            date=f"2026-11-{i + 1:02d}" if i < 30 else f"2026-12-{i - 29:02d}",
            open=close,
            close=close,
            high=close + 1,
            low=close - 1,
            volume=100,
        )
        for i, close in enumerate(closes)
    ]
    collector = KlineCollector(MarketCode.CN)
    monkeypatch.setattr(collector, "get_klines", lambda *args, **kwargs: bars)

    result = collector.get_technical_indicators()

    # 线性上涨下 DIF 位于 DEA 上方，但柱体连续缩短且交叉早已超出窗口
    assert result.macd_alignment == "DIF在DEA上方"
    assert result.macd_hist_trend == "下行"
    assert result.macd_hist_reversal is None
    assert result.macd_cross is None
    assert result.macd_cross_days == 39


def test_module_helpers_remain_importable() -> None:
    """保留旧的交叉天数工具，兼容已有调用方。"""
    assert kline_collector._find_cross_days([0.0, 2.0], [1.0, 1.0], "金叉") == 1
