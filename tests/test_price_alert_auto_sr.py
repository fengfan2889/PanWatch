"""自动支撑/压力提醒的区间计算、同步、optout 与失败保留覆盖。"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.modules.market import price_alert_sr_service as sr
from src.modules.market.price_alert_service import delete_alert_rule
from src.platform.persistence.database import Base
from src.platform.persistence.models import (
    PriceAlertRule,
    PriceAlertSrOptout,
    PriceAlertSrSyncLog,
    Stock,
)


def _setup(*markets: str):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    stocks = []
    for idx, market in enumerate(markets or ("CN",)):
        stock = Stock(symbol=f"TEST{idx}", name=f"测试{idx}", market=market)
        db.add(stock)
        stocks.append(stock)
    db.commit()
    return db, stocks


def _levels(support: float, resistance: float):
    return {
        "levels": {"support": support, "resistance": resistance},
        "asof": "2026-12-16",
    }


def test_condition_group_uses_directional_operators():
    """压力位向上突破，支撑位向下跌破；不使用 between 区间。"""
    assert sr.condition_group("resistance", 20.056) == {
        "op": "and",
        "items": [{"type": "price", "op": ">", "value": 20.06}],
    }
    assert sr.condition_group("support", 19.854) == {
        "op": "and",
        "items": [{"type": "price", "op": "<", "value": 19.85}],
    }


def test_change_percent_handles_missing_old_value():
    """旧值缺失视为新建，不产生变化百分比。"""
    assert sr.change_percent(None, 100) is None
    assert sr.change_percent(100, 101) == pytest.approx(1.0)
    assert sr.change_percent(100, 99) == pytest.approx(1.0)


def test_fetch_levels_converts_market_string_to_enum():
    """数据库里的市场字符串必须先转成枚举，否则取 K 线会整批报错。"""
    from contextlib import nullcontext

    from src.platform.marketdata.models import MarketCode

    seen: dict[str, Any] = {}

    class FakeCollector:
        def __init__(self, market):
            seen["market"] = market

        def get_kline_summary(self, symbol):
            return {"support": 10.0, "resistance": 20.0, "asof": "2026-12-16"}

    stock = SimpleNamespace(id=1, market="CN", symbol="601138")
    with patch("src.platform.marketdata.collectors.kline_collector.KlineCollector", FakeCollector), \
         patch("src.platform.marketdata.collectors.kline_collector.kline_source", lambda _: nullcontext()):
        result = sr._fetch_levels(stock)

    assert result["levels"] == {"support": 10.0, "resistance": 20.0}
    assert seen["market"] is MarketCode.CN


def test_sync_creates_support_and_resistance_rules_for_watchlist():
    """首次同步为每只自选股生成两条自动规则，区间为 20 日值 ±1%。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        result = sr.sync_once(db, source="manual")

    assert result["created"] == 2
    rules = db.query(PriceAlertRule).order_by(PriceAlertRule.sr_kind).all()
    assert [r.sr_kind for r in rules] == ["resistance", "support"]
    support = next(r for r in rules if r.sr_kind == "support")
    resistance = next(r for r in rules if r.sr_kind == "resistance")
    assert support.condition_group["items"][0] == {"type": "price", "op": "<", "value": 100.0}
    assert resistance.condition_group["items"][0] == {"type": "price", "op": ">", "value": 200.0}
    assert support.sr_last_value == 100.0
    assert support.sr_band_pct == 0.0
    assert db.query(PriceAlertSrSyncLog).filter_by(status="created").count() == 2


def test_sync_updates_only_changed_levels_and_logs_old_new():
    """仅价位变化时更新规则，并记录 old/new；未变化不改动。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.commit()

    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 220.0)}):
        result = sr.sync_once(db, source="manual")
    db.commit()

    assert result["updated"] == 1
    assert result["unchanged"] == 1
    resistance = db.query(PriceAlertRule).filter_by(sr_kind="resistance").one()
    support = db.query(PriceAlertRule).filter_by(sr_kind="support").one()
    assert resistance.condition_group["items"][0] == {"type": "price", "op": ">", "value": 220.0}
    assert support.condition_group["items"][0] == {"type": "price", "op": "<", "value": 100.0}
    log = (
        db.query(PriceAlertSrSyncLog)
        .filter_by(sr_kind="resistance", status="updated")
        .order_by(PriceAlertSrSyncLog.id.desc())
        .first()
    )
    assert log.old_value == 200.0
    assert log.new_value == 220.0
    assert log.change_pct == pytest.approx(10.0)


def test_unchanged_sync_converts_legacy_between_rules():
    """价位未变时也要把旧 between 规则升级成方向触发条件。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.commit()
    for rule in db.query(PriceAlertRule).filter(PriceAlertRule.sr_kind != "").all():
        op = ">" if rule.sr_kind == "resistance" else "<"
        level = 200.0 if rule.sr_kind == "resistance" else 100.0
        rule.condition_group = {"op": "and", "items": [{"type": "price", "op": "between", "value": [level - 2, level + 2]}]}
        rule.sr_band_pct = 1.0
    db.commit()

    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        result = sr.sync_once(db, source="manual")
    db.commit()

    assert result["unchanged"] == 2
    for rule in db.query(PriceAlertRule).filter(PriceAlertRule.sr_kind != "").all():
        expected = {"type": "price", "op": ">" if rule.sr_kind == "resistance" else "<",
                    "value": 200.0 if rule.sr_kind == "resistance" else 100.0}
        assert rule.condition_group["items"][0] == expected
        assert rule.sr_band_pct == 0.0


def test_large_change_publishes_one_page_notification():
    """变化超过 1% 的条目合并成一条页面通知。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.commit()

    published = []

    def fake_publish(self, **kwargs):
        published.append(kwargs)

    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(120.0, 240.0)}), \
         patch("src.modules.notifications.service.NotificationService.publish", fake_publish):
        result = sr.sync_once(db, source="manual")

    assert result["notifications"] == 1
    assert len(published) == 1
    assert published[0]["event_type"] == "price_alert_sr_changed"
    assert "20.00%" in published[0]["template_params"]["detail"]


def test_small_change_does_not_publish_notification():
    """变化不足 1% 不发页面通知。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.commit()

    published = []
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.5, 201.0)}), \
         patch("src.modules.notifications.service.NotificationService.publish", lambda self, **kw: published.append(kw)):
        result = sr.sync_once(db, source="manual")

    assert result["notifications"] == 0
    assert published == []


def test_deleted_auto_rule_is_not_recreated():
    """用户删除自动规则后写 optout，后续同步不再重建。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.commit()
    support = db.query(PriceAlertRule).filter_by(sr_kind="support").one()
    delete_alert_rule(db, support.id)

    assert db.query(PriceAlertSrOptout).count() == 1
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        result = sr.sync_once(db, source="manual")
    assert result["created"] == 0
    assert result["skipped"] >= 1
    assert db.query(PriceAlertRule).filter_by(sr_kind="support").count() == 0


def test_kline_failure_keeps_existing_rule_and_logs_error():
    """取数失败时保留现有规则值，写入 error 日志且不抛异常。"""
    db, stocks = _setup()
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.commit()
    before = db.query(PriceAlertRule).filter_by(sr_kind="support").one().condition_group

    failed = {"error": "source down", "levels": {"support": None, "resistance": None}, "asof": None}
    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: failed}):
        result = sr.sync_once(db, source="manual")

    assert result["errors"] == 2
    after = db.query(PriceAlertRule).filter_by(sr_kind="support").one().condition_group
    assert after == before
    assert db.query(PriceAlertSrSyncLog).filter_by(status="error").count() >= 2


def test_manual_price_rules_are_untouched():
    """手工价格提醒在同步前后完全一致。"""
    db, stocks = _setup()
    manual = PriceAlertRule(
        stock_id=stocks[0].id,
        name="手工提醒",
        condition_group={"op": "and", "items": [{"type": "price", "op": ">=", "value": 123.45}]},
    )
    db.add(manual)
    db.commit()

    with patch.object(sr, "_fetch_levels_batch", return_value={stocks[0].id: _levels(100.0, 200.0)}):
        sr.sync_once(db, source="manual")
    db.refresh(manual)
    assert manual.condition_group["items"][0]["value"] == 123.45
    assert manual.sr_kind == ""
