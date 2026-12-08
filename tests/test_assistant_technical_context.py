"""助手技术面上下文中MACD柱体方向字段的测试。"""
from __future__ import annotations

import asyncio

import pytest

from src.modules.assistant import tool_adapters
from src.platform.marketdata.collectors import kline_collector


def test_fetch_technical_context_includes_hist_direction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """助手工具文本需把MACD柱体趋势与反转带进 AI 上下文。"""
    summary = {
        "trend": "多头排列",
        "macd_status": "DIF在DEA上方",
        "macd_hist_trend": "下行",
        "macd_hist_reversal": "上行反转",
        "kdj_status": "金叉",
        "kdj_alignment": "K在D上方",
        "kdj_spread_trend": "开口扩大",
        "boll_status": "正常波动",
        "boll_trend": "上行趋势",
        "rsi_14": 55.0,
        "support_level": 10.0,
        "resistance_level": 20.0,
    }

    class _Collector:
        def __init__(self, market: str) -> None:
            self.market = market

        def get_kline_summary(self, symbol: str) -> dict:
            return summary

    monkeypatch.setattr(kline_collector, "KlineCollector", _Collector)
    text = asyncio.run(tool_adapters.fetch_technical_context("600519", "CN"))

    assert "MACD DIF在DEA上方" in text
    assert "MACD柱体 下行" in text
    assert "反转 上行反转" in text
    assert "KDJ 金叉（K在D上方，开口 开口扩大）" in text
    assert "BOLL 正常波动（趋势 上行趋势）" in text
