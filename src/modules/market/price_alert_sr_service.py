"""价格提醒自动跟随支撑/压力位。

每日从 K 线摘要取 20 日支撑/压力位，为每只自选股维护 support/resistance
两条自动规则。阈值变化超过 1% 时汇总成一条页面通知；每次同步都写入可查询日志。
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

SR_KINDS = ("support", "resistance")
NOTIFY_CHANGE_THRESHOLD = 1.0  # 百分比：超过 1% 才发页面通知
SR_OPERATORS = {"support": "<", "resistance": ">"}  # 支撑向下跌破，压力向上突破


def condition_group(sr_kind: str, value: float) -> dict[str, Any]:
    """按突破方向构造价格条件，不使用上下区间。"""
    return {
        "op": "and",
        "items": [{"type": "price", "op": SR_OPERATORS[sr_kind], "value": round(value, 2)}],
    }


def change_percent(old: float | None, new: float) -> float | None:
    """相对变化百分比；旧值缺失时返回 None（视为新建，不算“变化”）。"""
    if old is None or old <= 0:
        return None
    return abs(new - old) / old * 100.0


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _summary_levels(summary: dict[str, Any]) -> dict[str, float | None]:
    """从 K 线摘要取 20 日支撑/压力，过滤非法数值。"""
    out: dict[str, float | None] = {}
    for kind in SR_KINDS:
        raw = summary.get(kind)
        try:
            value = float(raw) if raw is not None else None
        except (TypeError, ValueError):
            value = None
        out[kind] = round(value, 2) if value is not None and value > 0 else None
    return out


def _fetch_levels(stock: Any) -> dict[str, Any]:
    """单只股票的 K 线摘要；异常被压缩成 error 字段，不打断整批同步。"""
    from src.platform.marketdata.collectors.kline_collector import KlineCollector, kline_source
    from src.platform.marketdata.models import MarketCode

    try:
        # Stock.market 是数据库里的字符串，KlineCollector 需要枚举；直接传字符串会在取数时
        # 触发 `'str' object has no attribute 'value'`，导致整批同步全部记为 error。
        market = MarketCode(str(stock.market).upper())
        with kline_source("price_alert_sr"):
            summary = KlineCollector(market).get_kline_summary(stock.symbol)
        return {"levels": _summary_levels(summary), "asof": summary.get("asof")}
    except Exception as exc:
        logger.warning("S/R 同步取 K 线失败 %s:%s: %s", stock.market, stock.symbol, exc)
        return {"error": str(exc), "levels": {"support": None, "resistance": None}, "asof": None}


def _fetch_levels_batch(stocks: list[Any]) -> dict[int, dict[str, Any]]:
    """并发取数但限制并发度，避免对数据源瞬时压力过大。"""
    if not stocks:
        return {}
    with ThreadPoolExecutor(max_workers=min(5, len(stocks))) as pool:
        results = list(pool.map(_fetch_levels, stocks))
    return {stock.id: result for stock, result in zip(stocks, results)}


def _log(db: Any, *, stock_id: int, rule_id: int | None, sr_kind: str, status: str,
         source: str, old_value: float | None = None, new_value: float | None = None,
         change: float | None = None, message: str = "") -> None:
    from src.platform.persistence.models import PriceAlertSrSyncLog

    db.add(
        PriceAlertSrSyncLog(
            stock_id=stock_id,
            rule_id=rule_id,
            sr_kind=sr_kind,
            status=status,
            old_value=old_value,
            new_value=new_value,
            change_pct=change,
            source=source,
            message=message,
            synced_at=_utc_now(),
        )
    )


def _auto_rule(db: Any, stock_id: int, sr_kind: str) -> Any | None:
    from src.platform.persistence.models import PriceAlertRule

    return (
        db.query(PriceAlertRule)
        .filter(
            PriceAlertRule.stock_id == stock_id,
            PriceAlertRule.sr_kind == sr_kind,
        )
        .order_by(PriceAlertRule.id)
        .first()
    )


def _create_rule(db: Any, stock: Any, sr_kind: str, value: float, source: str) -> Any:
    from src.modules.market.price_alert_service import create_alert_rule

    level = round(value, 2)
    op = SR_OPERATORS[sr_kind]
    label = "支撑" if sr_kind == "support" else "压力"
    direction = "跌破" if sr_kind == "support" else "突破"
    rule = create_alert_rule(
        db,
        stock_id=stock.id,
        name=f"{stock.name or stock.symbol} {label}自动提醒",
        enabled=True,
        condition_group=condition_group(sr_kind, level),
        market_hours_mode="trading_only",
        cooldown_minutes=30,
        max_triggers_per_day=3,
        repeat_mode="repeat",
    )
    # create_alert_rule 只接受公共字段，S/R 元数据由同步服务直接补充。
    rule.sr_kind = sr_kind
    rule.sr_band_pct = 0.0  # 旧字段保留兼容；方向触发不再使用区间
    rule.sr_last_value = level
    rule.sr_last_sync_at = _utc_now()
    _log(
        db,
        stock_id=stock.id,
        rule_id=rule.id,
        sr_kind=sr_kind,
        status="created",
        source=source,
        new_value=level,
        message=f"自动创建 {label}{direction} {op} {level}",
    )
    return rule


def _update_rule(db: Any, rule: Any, sr_kind: str, value: float,
                 source: str) -> tuple[float | None, float | None]:
    old_value = rule.sr_last_value
    level = round(value, 2)
    op = SR_OPERATORS[sr_kind]
    change = change_percent(old_value, level)

    # 必须深拷贝：原地修改 JSON 列内的嵌套对象时 SQLAlchemy 无法检测到变更。
    rule.condition_group = condition_group(sr_kind, level)
    rule.sr_kind = sr_kind
    rule.sr_band_pct = 0.0  # 旧字段保留兼容；方向触发不再使用区间
    rule.sr_last_value = level
    rule.sr_last_sync_at = _utc_now()

    label = "支撑" if sr_kind == "support" else "压力"
    direction = "跌破" if sr_kind == "support" else "突破"
    _log(
        db,
        stock_id=rule.stock_id,
        rule_id=rule.id,
        sr_kind=sr_kind,
        status="updated",
        source=source,
        old_value=old_value,
        new_value=level,
        change=change,
        message=f"{label}{direction}更新 {op} {level}",
    )
    return old_value, change


def _notify_changes(db: Any, changes: list[dict[str, Any]], synced_at: datetime) -> None:
    """所有变化超过阈值时合并为一条页面通知，避免逐条打扰。"""
    if not changes:
        return
    from src.modules.notifications.service import NotificationService

    lines = [f"{c['symbol']} {c['kind_label']}: {c['old_value']:.2f} -> {c['new_value']:.2f} ({c['change']:+.2f}%)" for c in changes]
    detail = "; ".join(lines)
    dedupe = f"price_alert_sr:{synced_at.strftime('%Y%m%d')}"
    NotificationService(db).publish(
        source="market",
        event_type="price_alert_sr_changed",
        dedupe_key=dedupe,
        subject_kind="price_alert_sr_sync",
        subject_id=synced_at.strftime("%Y%m%d"),
        title="支撑压力位变化提醒",
        severity="info",
        attention="informational",
        action={"kind": "price_alert_sr_sync", "date": synced_at.strftime("%Y-%m-%d")},
        template_params={"count": len(changes), "detail": detail, "date": synced_at.strftime("%Y-%m-%d")},
        toast_eligible=True,
        occurred_at=synced_at,
    )


def sync_once(db: Any, *, source: str = "daily") -> dict[str, Any]:
    """执行一次全量同步：为每只自选股创建/更新支撑与压力自动规则。

    Args:
        db: 数据库会话，调用方负责提交。
        source: daily / manual，写入日志来源。

    Returns:
        汇总字典：stocks / created / updated / unchanged / skipped / errors / notifications。
    """
    from src.platform.persistence.models import PriceAlertRule, PriceAlertSrOptout, Stock
    from src.platform.scheduling.trading_calendar import is_trading_day

    today = datetime.now().date()
    result: dict[str, Any] = {
        "stocks": 0, "created": 0, "updated": 0, "unchanged": 0,
        "skipped": 0, "errors": 0, "notifications": 0,
    }
    stocks = db.query(Stock).order_by(Stock.id).all()
    result["stocks"] = len(stocks)
    if not stocks:
        return result

    level_map = _fetch_levels_batch(stocks)
    optouts = {
        (row.stock_id, row.sr_kind)
        for row in db.query(PriceAlertSrOptout).all()
    }
    rules = {
        (row.stock_id, row.sr_kind): row
        for row in db.query(PriceAlertRule).filter(PriceAlertRule.sr_kind.in_(SR_KINDS)).all()
    }

    notable: list[dict[str, Any]] = []
    synced_at = _utc_now()
    for stock in stocks:
        if not is_trading_day(stock.market, today):
            result["skipped"] += 1
            continue
        fetched = level_map.get(stock.id, {})
        for sr_kind in SR_KINDS:
            if (stock.id, sr_kind) in optouts:
                _log(db, stock_id=stock.id, rule_id=None, sr_kind=sr_kind,
                     status="opted_out", source=source, message="用户已删除，跳过")
                result["skipped"] += 1
                continue
            value = (fetched.get("levels") or {}).get(sr_kind)
            if fetched.get("error") or value is None:
                _log(db, stock_id=stock.id, rule_id=None, sr_kind=sr_kind,
                     status="error", source=source,
                     message=fetched.get("error") or "K 线不足，无有效价位")
                result["errors"] += 1
                continue
            rule = rules.get((stock.id, sr_kind))
            if rule is None:
                _create_rule(db, stock, sr_kind, value, source)
                result["created"] += 1
                continue
            if rule.sr_last_value is not None and abs(rule.sr_last_value - value) < 0.005:
                # 价位未变也要重写条件：旧版本生成的是 between 区间，升级后必须转成方向触发。
                rule.condition_group = condition_group(sr_kind, value)
                rule.sr_band_pct = 0.0
                rule.sr_last_sync_at = synced_at
                _log(db, stock_id=stock.id, rule_id=rule.id, sr_kind=sr_kind,
                     status="unchanged", source=source, new_value=value, message="价位未变化")
                result["unchanged"] += 1
                continue
            old_value, change = _update_rule(db, rule, sr_kind, value, source)
            result["updated"] += 1
            if change is not None and change > NOTIFY_CHANGE_THRESHOLD:
                notable.append({
                    "symbol": stock.symbol,
                    "kind_label": "支撑" if sr_kind == "support" else "压力",
                    "old_value": old_value or value,
                    "new_value": value,
                    "change": change,
                })

    _notify_changes(db, notable, synced_at)
    result["notifications"] = 1 if notable else 0
    return result
