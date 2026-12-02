"""持仓级监控引擎：检查止损/止盈/移动止损/时间止损，命中只生成提醒不自动平仓。"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from src.platform.persistence.models import LiveTradingAlert, LiveTradingPosition

logger = logging.getLogger(__name__)

MIN_TRAILING_TRIGGER_PCT = 0.02


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _fetch_quotes_for_positions(positions: list[LiveTradingPosition]) -> dict[tuple[str, str], float]:
    """批量拉取持仓现价。key 是 (symbol, market)，value 是 price。"""
    result: dict[tuple[str, str], float] = {}
    if not positions:
        return result
    try:
        from src.platform.marketdata.quote_engine import get_quote_engine
        symbols_by_market: dict[str, list[str]] = {}
        symbol_to_pos: dict[tuple[str, str], LiveTradingPosition] = {}
        for p in positions:
            symbols_by_market.setdefault(p.stock_market, []).append(p.stock_symbol)
            symbol_to_pos[(p.stock_symbol, p.stock_market)] = p

        engine = get_quote_engine()
        for market, symbols in symbols_by_market.items():
            try:
                quotes = engine.get_quotes_batch(symbols, market=market)
                for sym, q in quotes.items():
                    price = getattr(q, "last_price", None) or getattr(q, "price", None)
                    if price and price > 0:
                        result[(sym, market)] = float(price)
            except Exception as e:
                logger.warning("[实操盘] 拉取 %s 行情失败: %s", market, e)
    except Exception as e:
        logger.warning("[实操盘] 行情引擎不可用，跳过监控: %s", e)
    return result


def check_exits_for_positions(
    db: Session, positions: list[LiveTradingPosition]
) -> list[tuple[LiveTradingPosition, str, float, float]]:
    """检查一批 open 持仓，返回命中的 (position, alert_type, current_price, threshold) 列表。

    移动止损逻辑：
      trailing_trigger_pct（默认 5%）= 浮盈达到多少比例启动追踪
      trailing_stop_pct（默认 3%）= 从最高点回撤多少比例触发
    """
    hits: list[tuple[LiveTradingPosition, str, float, float]] = []
    quotes = _fetch_quotes_for_positions(positions)
    now = _utc_now()

    for pos in positions:
        if pos.status != "open":
            continue
        key = (pos.stock_symbol, pos.stock_market)
        current_price = quotes.get(key, pos.current_price)
        if not current_price or current_price <= 0:
            continue

        pos.current_price = round(current_price, 4)
        pos.last_monitored_at = now

        if pos.highest_price is None or current_price > pos.highest_price:
            pos.highest_price = current_price

        cost = pos.avg_cost or pos.cost_price or 0
        if cost > 0:
            pos.unrealized_pnl = round((current_price - cost) * pos.quantity, 4)

        # 1) 硬止损
        if pos.stop_loss and current_price <= pos.stop_loss:
            hits.append((pos, "stop_loss", current_price, pos.stop_loss))
            continue

        # 2) 止盈
        if pos.target_price and current_price >= pos.target_price:
            hits.append((pos, "target_price", current_price, pos.target_price))
            continue

        # 3) 移动止损（需要同时配置 trailing_stop_pct 和 trailing_trigger_pct）
        if (
            pos.trailing_stop_pct
            and pos.trailing_trigger_pct
            and pos.highest_price
            and cost > 0
        ):
            trigger_pct = pos.trailing_trigger_pct / 100.0 if pos.trailing_trigger_pct > 1 else pos.trailing_trigger_pct
            trail_pct = pos.trailing_stop_pct / 100.0 if pos.trailing_stop_pct > 1 else pos.trailing_stop_pct
            profit_pct = (pos.highest_price - cost) / cost
            if profit_pct >= trigger_pct:
                trail_line = pos.highest_price * (1 - trail_pct)
                if current_price <= trail_line:
                    hits.append((pos, "trailing_stop", current_price, round(trail_line, 4)))
                    continue

        # 4) 时间止损
        if pos.max_holding_days and pos.opened_at:
            if pos.opened_at.tzinfo is None:
                pos.opened_at = pos.opened_at.replace(tzinfo=timezone.utc)
            days = (now - pos.opened_at).days
            if days >= pos.max_holding_days:
                hits.append((pos, "time_stop", current_price, float(days)))
                continue

    return hits


def raise_alerts_for_hits(
    db: Session, hits: list[tuple[LiveTradingPosition, str, float, float]], dedupe_window_minutes: int = 30
) -> list[LiveTradingAlert]:
    """把监控命中转成 LiveTradingAlert 记录，去重后发送 Telegram 通知。"""
    from .service import LiveTradingService
    svc = LiveTradingService(db)
    created: list[LiveTradingAlert] = []

    for pos, alert_type, current_price, threshold in hits:
        if svc.has_recent_alert(pos.id, alert_type, window_minutes=dedupe_window_minutes):
            continue

        label = {
            "stop_loss": "止损",
            "target_price": "止盈",
            "trailing_stop": "移动止损",
            "time_stop": "时间止损",
        }.get(alert_type, alert_type)

        if alert_type == "time_stop":
            msg = f"【实操盘-{label}】{pos.stock_symbol} 已持有 {int(threshold)} 天，超时触发"
        elif alert_type == "trailing_stop":
            msg = f"【实操盘-{label}】{pos.stock_symbol} 现价 {current_price:.2f} 跌破追踪止盈线 {threshold:.2f}"
        elif alert_type == "stop_loss":
            msg = f"【实操盘-{label}】{pos.stock_symbol} 现价 {current_price:.2f} ≤ 止损价 {threshold:.2f}"
        elif alert_type == "target_price":
            msg = f"【实操盘-{label}】{pos.stock_symbol} 现价 {current_price:.2f} ≥ 止盈价 {threshold:.2f}"
        else:
            msg = f"【实操盘-{label}】{pos.stock_symbol} 触发 {alert_type}"

        alert = svc.create_alert(
            account_id=pos.account_id,
            position_id=pos.id,
            stock_symbol=pos.stock_symbol,
            stock_market=pos.stock_market,
            alert_type=alert_type,
            current_price=current_price,
            threshold=threshold,
            trigger_snapshot={
                "quantity": pos.quantity,
                "cost_price": pos.cost_price,
                "unrealized_pnl": pos.unrealized_pnl,
            },
            message=msg,
        )
        created.append(alert)

    if created:
        _send_telegram_batch(created)

    return created


def _send_telegram_batch(alerts: list[LiveTradingAlert]) -> None:
    """批量发送 Telegram 通知。"""
    try:
        from src.platform.notifications.notifier import NotifierManager
        from src.modules.administration.api.settings import get_app_settings

        import telegram

        settings = get_app_settings()
        bot_token = settings.get("telegram_bot_token") if isinstance(settings, dict) else None
        chat_id = settings.get("telegram_chat_id") if isinstance(settings, dict) else None

        if not bot_token or not chat_id:
            return

        text = "\n\n".join(a.message for a in alerts)
        import asyncio
        try:
            loop = asyncio.get_event_loop()
        except RuntimeError:
            loop = asyncio.new_event_loop()

        async def _send():
            async with telegram.Bot(token=bot_token) as bot:
                await bot.send_message(chat_id=chat_id, text=text)

        if loop.is_running():
            asyncio.create_task(_send())
        else:
            loop.run_until_complete(_send())

        for a in alerts:
            a.notified = True
            a.notified_at = _utc_now()
    except Exception as e:
        logger.warning("[实操盘] Telegram 发送失败: %s", e)