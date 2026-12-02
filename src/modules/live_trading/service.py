"""实操盘账户 / 持仓 / 提醒的 CRUD 业务逻辑。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from src.platform.persistence.models import (
    LiveTradingAccount,
    LiveTradingAlert,
    LiveTradingPosition,
    LiveTradingTrade,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class LiveTradingService:
    def __init__(self, db: Session) -> None:
        self.db = db

    # ---------- Account ----------

    def list_accounts(self) -> list[LiveTradingAccount]:
        return self.db.query(LiveTradingAccount).order_by(LiveTradingAccount.id.asc()).all()

    def get_account(self, account_id: int) -> LiveTradingAccount | None:
        return self.db.query(LiveTradingAccount).filter(LiveTradingAccount.id == account_id).first()

    def create_account(self, name: str, broker: str = "", initial_capital: float = 0.0, notes: str = "") -> LiveTradingAccount:
        acc = LiveTradingAccount(
            name=name,
            broker=broker,
            initial_capital=initial_capital,
            peak_equity=initial_capital,
            notes=notes,
        )
        self.db.add(acc)
        self.db.flush()
        return acc

    def update_account(self, account_id: int, **fields: Any) -> LiveTradingAccount | None:
        acc = self.get_account(account_id)
        if not acc:
            return None
        for k, v in fields.items():
            if hasattr(acc, k):
                setattr(acc, k, v)
        self.db.flush()
        return acc

    def delete_account(self, account_id: int) -> bool:
        acc = self.get_account(account_id)
        if not acc:
            return False
        self.db.delete(acc)
        self.db.flush()
        return True

    def recompute_account_stats(self, account_id: int) -> None:
        acc = self.get_account(account_id)
        if not acc:
            return
        closed_positions = (
            self.db.query(LiveTradingPosition)
            .filter(LiveTradingPosition.account_id == account_id, LiveTradingPosition.status == "closed")
            .all()
        )
        trades = (
            self.db.query(LiveTradingTrade)
            .filter(LiveTradingTrade.account_id == account_id)
            .all()
        )
        total_pnl = sum(t.pnl for t in trades)
        total_trades = len(trades)
        wins = sum(1 for t in trades if t.pnl > 0)
        acc.total_realized_pnl = round(total_pnl, 4)
        acc.total_trades = total_trades
        acc.winning_trades = wins

        curve = self._equity_curve_points(account_id)
        if curve:
            peak = curve[0]["equity"]
            max_dd = 0.0
            for pt in curve:
                if pt["equity"] > peak:
                    peak = pt["equity"]
                dd = (peak - pt["equity"]) / peak * 100 if peak > 0 else 0
                if dd > max_dd:
                    max_dd = dd
            acc.max_drawdown_pct = round(max_dd, 4)
            acc.peak_equity = round(peak, 4)

        self.db.flush()

    def _equity_curve_points(self, account_id: int) -> list[dict]:
        trades = (
            self.db.query(LiveTradingTrade)
            .filter(LiveTradingTrade.account_id == account_id)
            .order_by(LiveTradingTrade.closed_at.asc())
            .all()
        )
        acc = self.get_account(account_id)
        if not acc:
            return []
        equity = acc.initial_capital
        if equity <= 0:
            equity = sum(t.exit_price * t.quantity - t.entry_price * t.quantity for t in trades) if trades else 0
        points = []
        for t in trades:
            equity += t.pnl
            points.append({
                "date": t.closed_at.strftime("%Y-%m-%d") if t.closed_at else "",
                "equity": round(equity, 4),
                "pnl": round(t.pnl, 4),
            })
        if not points:
            open_value = sum(
                (p.current_price or p.cost_price) * p.quantity
                for p in self.db.query(LiveTradingPosition).filter(
                    LiveTradingPosition.account_id == account_id,
                    LiveTradingPosition.status == "open",
                )
            )
            points.append({"date": _utc_now().strftime("%Y-%m-%d"), "equity": round(acc.initial_capital + open_value, 4), "pnl": 0})
        return points

    # ---------- Position ----------

    def list_positions(
        self, account_id: int | None = None, status: str | None = None
    ) -> list[LiveTradingPosition]:
        q = self.db.query(LiveTradingPosition)
        if account_id is not None:
            q = q.filter(LiveTradingPosition.account_id == account_id)
        if status is not None:
            q = q.filter(LiveTradingPosition.status == status)
        return q.order_by(LiveTradingPosition.opened_at.asc()).all()

    def get_position(self, position_id: int) -> LiveTradingPosition | None:
        return self.db.query(LiveTradingPosition).filter(LiveTradingPosition.id == position_id).first()

    def create_position(
        self,
        account_id: int,
        stock_symbol: str,
        stock_market: str,
        stock_name: str,
        quantity: int,
        cost_price: float,
        trade_style: str = "swing",
        stop_loss: float | None = None,
        target_price: float | None = None,
        trailing_stop_pct: float | None = None,
        trailing_trigger_pct: float | None = None,
        max_holding_days: int | None = None,
        opened_at: datetime | None = None,
        notes: str = "",
    ) -> LiveTradingPosition:
        pos = LiveTradingPosition(
            account_id=account_id,
            stock_symbol=stock_symbol,
            stock_market=stock_market,
            stock_name=stock_name,
            quantity=quantity,
            cost_price=cost_price,
            avg_cost=cost_price,
            highest_price=cost_price,
            trade_style=trade_style,
            stop_loss=stop_loss,
            target_price=target_price,
            trailing_stop_pct=trailing_stop_pct,
            trailing_trigger_pct=trailing_trigger_pct,
            max_holding_days=max_holding_days,
            opened_at=opened_at or _utc_now(),
            notes=notes,
        )
        self.db.add(pos)
        self.db.flush()
        return pos

    def update_position(self, position_id: int, **fields: Any) -> LiveTradingPosition | None:
        pos = self.get_position(position_id)
        if not pos:
            return None
        for k, v in fields.items():
            if hasattr(pos, k):
                setattr(pos, k, v)
        self.db.flush()
        return pos

    def delete_position(self, position_id: int) -> bool:
        pos = self.get_position(position_id)
        if not pos:
            return False
        self.db.delete(pos)
        self.db.flush()
        return True

    # ---------- Trade ----------

    def list_trades(
        self,
        account_id: int | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[LiveTradingTrade], int]:
        q = self.db.query(LiveTradingTrade)
        if account_id is not None:
            q = q.filter(LiveTradingTrade.account_id == account_id)
        total = q.count()
        items = (
            q.order_by(LiveTradingTrade.closed_at.desc())
            .offset(offset)
            .limit(limit)
            .all()
        )
        return items, total

    def get_trade(self, trade_id: int) -> LiveTradingTrade | None:
        return self.db.query(LiveTradingTrade).filter(LiveTradingTrade.id == trade_id).first()

    def delete_trade(self, trade_id: int) -> bool:
        t = self.get_trade(trade_id)
        if not t:
            return False
        self.db.delete(t)
        self.db.flush()
        if t.account_id:
            self.recompute_account_stats(t.account_id)
        return True

    def create_trade(self, **kwargs: Any) -> LiveTradingTrade:
        t = LiveTradingTrade(**kwargs)
        self.db.add(t)
        self.db.flush()
        return t

    # ---------- Alert ----------

    def list_alerts(
        self,
        account_id: int | None = None,
        acknowledged: bool | None = None,
        limit: int = 100,
    ) -> list[LiveTradingAlert]:
        q = self.db.query(LiveTradingAlert)
        if account_id is not None:
            q = q.filter(LiveTradingAlert.account_id == account_id)
        if acknowledged is not None:
            q = q.filter(LiveTradingAlert.acknowledged == acknowledged)
        return q.order_by(LiveTradingAlert.created_at.desc()).limit(limit).all()

    def create_alert(self, **kwargs: Any) -> LiveTradingAlert:
        a = LiveTradingAlert(**kwargs)
        self.db.add(a)
        self.db.flush()
        return a

    def acknowledge_alert(self, alert_id: int) -> bool:
        a = self.db.query(LiveTradingAlert).filter(LiveTradingAlert.id == alert_id).first()
        if not a:
            return False
        a.acknowledged = True
        a.acknowledged_at = _utc_now()
        self.db.flush()
        return True

    def delete_alerts_for_position(self, position_id: int) -> int:
        n = (
            self.db.query(LiveTradingAlert)
            .filter(LiveTradingAlert.position_id == position_id)
            .delete()
        )
        self.db.flush()
        return int(n or 0)

    def has_recent_alert(self, position_id: int, alert_type: str, window_minutes: int = 30) -> bool:
        from datetime import timedelta
        since = _utc_now() - timedelta(minutes=window_minutes)
        return (
            self.db.query(LiveTradingAlert)
            .filter(
                LiveTradingAlert.position_id == position_id,
                LiveTradingAlert.alert_type == alert_type,
                LiveTradingAlert.created_at >= since,
            )
            .first()
            is not None
        )