"""KDJ 开口变化与 BOLL 趋势信号的行为测试。"""
from __future__ import annotations

import pytest

from src.platform.marketdata.collectors.kline_collector import (
    KlineCollector,
    KlineData,
    TechnicalIndicators,
    _boll_trend,
    _detect_cross_within_window,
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


def test_boll_trend_uses_middle_band_slope_and_close_position() -> None:
    """中轨方向与收盘价位置一致时才认定趋势。"""
    rising = [float(i) for i in range(1, 26)]
    falling = [float(i) for i in range(25, 0, -1)]
    assert _boll_trend(rising) == "上行趋势"
    assert _boll_trend(falling) == "下行趋势"
    assert _boll_trend(rising[:10]) is None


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
        boll_trend="上行趋势",
    )
    collector = KlineCollector(MarketCode.CN)
    monkeypatch.setattr(collector, "get_klines", lambda *args, **kwargs: bars)
    monkeypatch.setattr(collector, "get_technical_indicators", lambda *args, **kwargs: indicators)

    summary = collector.get_kline_summary("601138")

    assert summary["kdj_spread"] == 10.0
    assert summary["kdj_spread_trend"] == "开口扩大"
    assert summary["boll_trend"] == "上行趋势"


def test_kdj_cross_is_an_event_within_two_days() -> None:
    """K/D 金叉只在真实穿越后两日内有效，之后不能继续算新信号。"""
    k = [0.0, 0.0, 2.0, 2.0, 2.0, 2.0]
    d = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0]
    assert _detect_cross_within_window(k[:4], d[:4]) == ("金叉", 2)
    assert _detect_cross_within_window(k[:5], d[:5]) == ("金叉", 3)
    assert _detect_cross_within_window(k, d) == (None, 4)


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
