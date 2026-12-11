"""KDJ 开口变化与 BOLL 趋势信号的行为测试。"""
from __future__ import annotations

import pytest

from src.platform.marketdata.collectors import kline_collector as kline_collector_module
from src.platform.marketdata.collectors.kline_collector import (
    KlineCollector,
    KlineData,
    TechnicalIndicators,
    _boll_trend,
    _detect_cross_within_window,
    _kdj_cross,
    _kdj_spread_reversal,
    _kdj_spread_trend,
)
from src.platform.marketdata.models import MarketCode


def test_kdj_spread_expands_and_contracts() -> None:
    """K/D 间距连续放大或缩小时给出开口判断。"""
    assert _kdj_spread_trend([60.0, 66.0, 72.0], [58.0, 58.0, 58.0]) == "开口扩大"
    assert _kdj_spread_trend([90.0, 84.0, 78.0, 72.0], [60.0, 62.0, 64.0, 66.0]) == "开口收缩"
    # 间距收缩到 2 也属于收缩：阈值看窗口内是否曾有效开口以及整体变化幅度
    assert _kdj_spread_trend([72.0, 68.0, 64.0], [50.0, 60.0, 62.0]) == "开口收缩"
    assert _kdj_spread_trend([-60.0, -66.0, -72.0], [-58.0, -58.0, -58.0]) == "开口扩大"


def test_kdj_spread_ignores_noise_and_non_monotonic_gaps() -> None:
    """间距过小或方向反复时不标注，避免震荡期频繁触发。"""
    assert _kdj_spread_trend([50.5, 51.0, 51.5, 52.0], [50.0, 50.0, 50.0, 50.0]) is None
    assert _kdj_spread_trend([60.0, 70.0, 62.0, 72.0], [50.0, 50.0, 50.0, 50.0]) is None
    assert _kdj_spread_trend([60.0], [50.0]) is None


def test_kdj_spread_reversal_detects_strict_two_by_two() -> None:
    """间距两扩两缩为顶部反转，两缩两扩为底部反转。"""
    d = [50.0] * 5
    assert _kdj_spread_reversal([52.0, 54.0, 60.0, 57.0, 54.0], d) == "顶部反转"
    assert _kdj_spread_reversal([60.0, 57.0, 54.0, 57.0, 60.0], d) == "底部反转"
    # 交叉方向由 |K-D| 决定，空头排列同样成立
    assert _kdj_spread_reversal([48.0, 46.0, 40.0, 43.0, 46.0], d) == "顶部反转"


def test_kdj_spread_reversal_ignores_equal_and_weak_gaps() -> None:
    """相邻相等、峰值不足或历史不够都不算反转。"""
    d = [50.0] * 5
    equal_peak = [52.0, 54.0, 60.0, 60.0, 54.0]
    weak_gaps = [51.0, 52.0, 54.0, 53.0, 52.0]
    assert _kdj_spread_reversal(equal_peak, d) is None
    assert _kdj_spread_reversal(weak_gaps, d) is None
    assert _kdj_spread_reversal([52.0, 54.0, 60.0, 57.0], d[:4]) is None


def test_boll_trend_uses_middle_band_slope_with_inverse_close_position() -> None:
    """中轨方向向上但价格回踩中轨下方才给上行趋势，反之亦然。"""
    rising = [float(i) for i in range(1, 26)]
    falling = [float(i) for i in range(25, 0, -1)]
    rising_pullback = [float(i) for i in range(1, 25)] + [14.0]
    falling_rebound = [float(i) for i in range(24, 0, -1)] + [12.0]
    assert _boll_trend(rising_pullback) == "上行趋势"
    assert _boll_trend(falling_rebound) == "下行趋势"
    assert _boll_trend(rising) is None
    assert _boll_trend(falling) is None
    assert _boll_trend(rising_pullback[:10]) is None


def test_summary_exposes_kdj_spread_and_boll_trend(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """技术摘要需把新增判断传给评分与 AI 上下文。"""
    bars = [
        KlineData(date=f"2026-12-{i:02d}", open=10, close=10, high=11, low=9, volume=100)
        for i in range(1, 8)
    ]
    indicators = TechnicalIndicators(
        kdj_k=70.0,
        kdj_d=60.0,
        kdj_spread=10.0,
        kdj_spread_trend="开口扩大",
        kdj_spread_reversal="顶部反转",
        boll_trend="上行趋势",
    )
    collector = KlineCollector(MarketCode.CN)
    monkeypatch.setattr(collector, "get_klines", lambda *args, **kwargs: bars)
    monkeypatch.setattr(collector, "get_technical_indicators", lambda *args, **kwargs: indicators)

    summary = collector.get_kline_summary("601138")

    assert summary["kdj_spread"] == 10.0
    assert summary["kdj_spread_trend"] == "开口扩大"
    assert summary["kdj_spread_reversal"] == "顶部反转"
    assert summary["boll_trend"] == "上行趋势"


def test_cross_window_helper_keeps_two_day_window_by_default() -> None:
    """通用交叉窗口默认 2 日（MACD 沿用）；KDJ 另用 _kdj_cross 收窄到 1 日。"""
    k = [0.0, 0.0, 2.0, 2.0, 2.0, 2.0]
    d = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0]
    assert _detect_cross_within_window(k[:4], d[:4]) == ("金叉", 2)
    assert _detect_cross_within_window(k[:5], d[:5]) == ("金叉", 3)
    assert _detect_cross_within_window(k, d) == (None, 4)


def test_kdj_cross_counts_only_cross_bar_and_next_day() -> None:
    """KDJ 只在交叉当日(k)与次日(k+1)计分，k+2 起不再算新信号。"""
    k = [0.0, 0.0, 2.0, 2.0, 2.0]
    d = [1.0, 1.0, 1.0, 1.0, 1.0]
    assert _kdj_cross(k[:3], d[:3]) == ("金叉", 1)
    assert _kdj_cross(k[:4], d[:4]) == ("金叉", 2)
    assert _kdj_cross(k[:5], d[:5]) == (None, 3)
    # 死叉同一口径
    assert _kdj_cross([2.0, 2.0, 0.0], [1.0, 1.0, 1.0]) == ("死叉", 1)
    assert _kdj_cross([2.0, 2.0, 0.0, 0.0], [1.0, 1.0, 1.0, 1.0]) == ("死叉", 2)
    assert _kdj_cross([2.0, 2.0, 0.0, 0.0, 0.0], [1.0, 1.0, 1.0, 1.0, 1.0]) == (None, 3)


def test_indicators_drop_kdj_cross_on_third_day(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """交叉后第三根 K 线，指标层的 kdj_cross 必须归零，只剩天数。"""
    bars = [
        KlineData(date=f"2026-12-{i:02d}", open=10, close=10, high=11, low=9, volume=100)
        for i in range(1, 6)
    ]
    # 固定 K/D 序列：金叉发生在倒数第三根，距今 3 个交易日
    series = ([0.0, 0.0, 2.0, 2.0, 2.0], [1.0, 1.0, 1.0, 1.0, 1.0], [2.0] * 5)
    monkeypatch.setattr(kline_collector_module, "_calculate_kdj", lambda *args, **kwargs: series)

    indicators = KlineCollector(MarketCode.CN).get_technical_indicators(klines=bars)

    assert indicators.kdj_cross is None
    assert indicators.kdj_cross_days == 3
    assert indicators.kdj_alignment == "K在D上方"


def test_summary_uses_alignment_when_kdj_cross_is_outside_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """窗口外应用 K/D 相对位置描述，而不是继续显示金叉。"""
    bars = [
        KlineData(date=f"2026-12-{i:02d}", open=10, close=10, high=11, low=9, volume=100)
        for i in range(1, 8)
    ]
    indicators = TechnicalIndicators(
        kdj_cross=None,
        kdj_cross_days=8,
        kdj_alignment="K在D上方",
        kdj_j=120.0,
        kdj_spread=3.0,
        kdj_spread_trend="开口收缩",
    )
    collector = KlineCollector(MarketCode.CN)
    monkeypatch.setattr(collector, "get_klines", lambda *args, **kwargs: bars)
    monkeypatch.setattr(collector, "get_technical_indicators", lambda *args, **kwargs: indicators)

    summary = collector.get_kline_summary("000977")

    assert summary["kdj_status"] == "K在D上方/超买"
    assert summary["kdj_cross"] is None
    assert summary["kdj_cross_days"] == 8
    assert summary["kdj_alignment"] == "K在D上方"
