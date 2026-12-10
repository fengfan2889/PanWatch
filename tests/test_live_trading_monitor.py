"""实操盘监控引擎：行情接线与浮动盈亏回写的回归测试。

`_fetch_quotes_for_positions` 曾经 import 了并不存在的
`src.platform.marketdata.quote_engine`，异常被兜底日志吞掉后整段监控静默失效，
库里的 current_price / unrealized_pnl 永远停在 0，累计盈亏只剩已实现部分。
这里锁死「走 md_quote_rows」这个事实，避免再退回错误的入口。
"""

from types import SimpleNamespace

import pytest

from src.modules.live_trading import monitor
from src.platform.marketdata import marketdata_client


def _position(**overrides):
    """构造一个够 check_exits_for_positions 用的持仓替身（该函数不碰 DB）。"""
    base = dict(
        id=1,
        stock_symbol="601138",
        stock_market="CN",
        stock_name="工业富联",
        quantity=900,
        cost_price=51.1916,
        avg_cost=None,
        current_price=None,
        highest_price=None,
        unrealized_pnl=0.0,
        status="open",
        stop_loss=None,
        target_price=None,
        trailing_stop_pct=None,
        trailing_trigger_pct=None,
        max_holding_days=None,
        opened_at=None,
        last_monitored_at=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


@pytest.fixture
def fake_quotes(monkeypatch):
    """把行情接线层替换成固定返回，按 market 记录调用参数。"""
    calls: list[tuple[list[str], str]] = []

    def _fake(symbols: list[str], market: str):
        calls.append((list(symbols), market))
        return [
            {"symbol": "601138", "current_price": 37.28},
            {"symbol": "000001", "current_price": 0},      # 停牌/无报价要被丢弃
            {"symbol": "600000", "current_price": None},
        ]

    monkeypatch.setattr(marketdata_client, "md_quote_rows", _fake)
    return calls


def test_fetch_quotes_maps_by_symbol_and_market(fake_quotes):
    quotes = monitor._fetch_quotes_for_positions([
        _position(),
        _position(stock_symbol="000001"),
        _position(stock_symbol="600000"),
    ])

    assert quotes == {("601138", "CN"): 37.28}
    # 同市场只打一次，且代码去重
    assert fake_quotes == [(["601138", "000001", "600000"], "CN")]


def test_fetch_quotes_groups_by_market(fake_quotes):
    monitor._fetch_quotes_for_positions([
        _position(),
        _position(stock_symbol="00700", stock_market="HK"),
    ])

    assert [market for _, market in fake_quotes] == ["CN", "HK"]


def test_fetch_quotes_returns_empty_when_engine_raises(fake_quotes, monkeypatch):
    def _boom(symbols, market):
        raise RuntimeError("vendor down")

    monkeypatch.setattr(marketdata_client, "md_quote_rows", _boom)

    assert monitor._fetch_quotes_for_positions([_position()]) == {}


def test_check_exits_writes_unrealized_pnl(fake_quotes):
    """工业富联 900 股 @51.1916，现价 37.28 → 浮动 -12520.44。"""
    pos = _position()

    monitor.check_exits_for_positions(None, [pos])

    assert pos.current_price == pytest.approx(37.28)
    assert pos.unrealized_pnl == pytest.approx(-12520.44)
    assert pos.highest_price == pytest.approx(37.28)
    assert pos.last_monitored_at is not None


def test_check_exits_skips_when_no_quote(fake_quotes, monkeypatch):
    monkeypatch.setattr(marketdata_client, "md_quote_rows", lambda symbols, market: [])
    pos = _position()

    monitor.check_exits_for_positions(None, [pos])

    assert pos.current_price is None
    assert pos.unrealized_pnl == 0.0
