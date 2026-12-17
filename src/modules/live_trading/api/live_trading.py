from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from sqlalchemy.orm import Session

from src.platform.persistence.database import get_db
from src.platform.persistence.models import (
    LiveTradingAccount,
    LiveTradingAlert,
    LiveTradingPosition,
    LiveTradingTrade,
    LiveTradingTransaction,
)
from src.modules.live_trading.service import LiveTradingService
from src.modules.live_trading.importer import (
    FEE_COMPONENT_KEYS,
    TradeImporter,
    apply_trade_cash_effect,
    fee_components_of,
    trade_cash_amount,
)
from src.modules.live_trading.monitor import check_exits_for_positions, raise_alerts_for_hits
from src.modules.live_trading import metrics as lt_metrics

router = APIRouter(prefix="/api/live-trading", tags=["live_trading"])


def _fmt_dt(dt) -> str:
    if dt is None:
        return ""
    if hasattr(dt, "strftime"):
        return dt.strftime("%Y-%m-%d %H:%M:%S")
    return str(dt)


# ---------- Account ----------

@router.get("/accounts")
def list_accounts(db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    accs = svc.list_accounts()
    return {
        "accounts": [
            {
                "id": a.id,
                "name": a.name,
                "broker": a.broker,
                "initial_capital": a.initial_capital,
                "enabled": a.enabled,
                "notes": a.notes,
                "total_realized_pnl": a.total_realized_pnl,
                "total_trades": a.total_trades,
                "winning_trades": a.winning_trades,
                "win_rate": round(a.winning_trades / a.total_trades * 100, 2) if a.total_trades else 0,
                "max_drawdown_pct": a.max_drawdown_pct,
                "peak_equity": a.peak_equity,
                "cost_method": getattr(a, "cost_method", "fifo") or "fifo",
                "created_at": _fmt_dt(a.created_at),
                "updated_at": _fmt_dt(a.updated_at),
            }
            for a in accs
        ]
    }


@router.post("/accounts")
def create_account(body: dict, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    name = body.get("name", "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="账户名不能为空")
    acc = svc.create_account(
        name=name,
        broker=body.get("broker", ""),
        initial_capital=float(body.get("initial_capital", 0) or 0),
        notes=body.get("notes", ""),
    )
    db.commit()
    return {"account_id": acc.id, "name": acc.name}


@router.put("/accounts/{account_id}")
def update_account(account_id: int, body: dict, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    fields = {}
    for k in ("name", "broker", "initial_capital", "enabled", "notes"):
        if k in body:
            fields[k] = body[k]
    acc = svc.update_account(account_id, **fields)
    if not acc:
        raise HTTPException(status_code=404, detail="账户不存在")
    svc.recompute_account_stats(account_id)
    db.commit()
    return {"ok": True}


@router.delete("/accounts/{account_id}")
def delete_account(account_id: int, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    ok = svc.delete_account(account_id)
    if not ok:
        raise HTTPException(status_code=404, detail="账户不存在")
    db.commit()
    return {"ok": True}


@router.post("/accounts/{account_id}/recompute")
def recompute_account(account_id: int, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    svc.recompute_account_stats(account_id)
    db.commit()
    return {"ok": True}


# ---------- Positions ----------

@router.get("/positions")
def list_positions(
    account_id: int | None = None,
    status: str | None = None,
    db: Session = Depends(get_db),
):
    svc = LiveTradingService(db)
    pos = svc.list_positions(account_id=account_id, status=status)
    return {
        "positions": [
            {
                "id": p.id,
                "account_id": p.account_id,
                "account_name": p.account.name if p.account else "",
                "stock_symbol": p.stock_symbol,
                "stock_market": p.stock_market,
                "stock_name": p.stock_name,
                "quantity": p.quantity,
                "cost_price": p.cost_price,
                "avg_cost": p.avg_cost,
                "current_price": p.current_price,
                "highest_price": p.highest_price,
                "unrealized_pnl": p.unrealized_pnl,
                "trade_style": p.trade_style,
                "stop_loss": p.stop_loss,
                "target_price": p.target_price,
                "trailing_stop_pct": p.trailing_stop_pct,
                "trailing_trigger_pct": p.trailing_trigger_pct,
                "max_holding_days": p.max_holding_days,
                "status": p.status,
                "opened_at": _fmt_dt(p.opened_at),
                "closed_at": _fmt_dt(p.closed_at),
                "last_monitored_at": _fmt_dt(p.last_monitored_at),
                "notes": p.notes,
            }
            for p in pos
        ]
    }


@router.post("/positions")
def create_position(body: dict, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    pos = svc.create_position(
        account_id=int(body["account_id"]),
        stock_symbol=str(body.get("stock_symbol", "")).strip(),
        stock_market=str(body.get("stock_market", "CN")).strip() or "CN",
        stock_name=body.get("stock_name", ""),
        quantity=int(body["quantity"]),
        cost_price=float(body["cost_price"]),
        trade_style=body.get("trade_style", "swing"),
        stop_loss=body.get("stop_loss"),
        target_price=body.get("target_price"),
        trailing_stop_pct=body.get("trailing_stop_pct"),
        trailing_trigger_pct=body.get("trailing_trigger_pct"),
        max_holding_days=body.get("max_holding_days"),
        notes=body.get("notes", ""),
    )
    db.commit()
    return {"position_id": pos.id}


@router.put("/positions/{position_id}")
def update_position(position_id: int, body: dict, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    fields = {}
    for k in (
        "stock_symbol", "stock_market", "stock_name", "quantity", "cost_price",
        "avg_cost", "stop_loss", "target_price", "trailing_stop_pct",
        "trailing_trigger_pct", "max_holding_days", "trade_style", "notes", "status",
    ):
        if k in body:
            fields[k] = body[k]
    pos = svc.update_position(position_id, **fields)
    if not pos:
        raise HTTPException(status_code=404, detail="持仓不存在")
    db.commit()
    return {"ok": True}


@router.put("/positions/{position_id}/close")
def close_manual(position_id: int, body: dict | None = None, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    pos = svc.get_position(position_id)
    if not pos:
        raise HTTPException(status_code=404, detail="持仓不存在")
    exit_price = float((body or {}).get("exit_price") or pos.current_price or pos.cost_price)
    qty = int((body or {}).get("quantity") or pos.quantity)
    fees = float((body or {}).get("fees", 0) or 0)
    reason = (body or {}).get("exit_reason", "manual")

    if qty <= 0 or qty > pos.quantity:
        raise HTTPException(status_code=400, detail="数量无效")

    entry_value = (pos.avg_cost or pos.cost_price) * qty
    exit_value = exit_price * qty
    pnl = round(exit_value - entry_value - fees, 4)
    pnl_pct = round(pnl / (entry_value + fees) * 100, 4) if (entry_value + fees) else 0

    from datetime import timezone
    from datetime import datetime as _dt
    opened_dt = pos.opened_at.replace(tzinfo=timezone.utc) if pos.opened_at and pos.opened_at.tzinfo is None else pos.opened_at
    closed_dt = _dt.now(timezone.utc)
    hold_days = (closed_dt - opened_dt).days if opened_dt else 0

    trade = svc.create_trade(
        account_id=pos.account_id,
        stock_symbol=pos.stock_symbol,
        stock_market=pos.stock_market,
        stock_name=pos.stock_name,
        quantity=qty,
        entry_price=(pos.avg_cost or pos.cost_price),
        exit_price=exit_price,
        fees=fees,
        pnl=pnl,
        pnl_pct=pnl_pct,
        trade_style=pos.trade_style,
        holding_days=hold_days,
        opened_at=opened_dt,
        closed_at=closed_dt,
        exit_reason=reason,
    )

    if qty >= pos.quantity:
        pos.status = "closed"
        pos.closed_at = closed_dt
    else:
        pos.quantity -= qty
        pos.cost_price = pos.cost_price
        pos.avg_cost = pos.avg_cost

    svc.recompute_account_stats(pos.account_id)
    db.commit()
    return {"trade_id": trade.id, "pnl": trade.pnl}


@router.delete("/positions/{position_id}")
def delete_position(position_id: int, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    ok = svc.delete_position(position_id)
    if not ok:
        raise HTTPException(status_code=404, detail="持仓不存在")
    db.commit()
    return {"ok": True}


# ---------- Trades ----------

@router.get("/trades")
def list_trades(
    account_id: int | None = None,
    limit: int = 50,
    offset: int = 0,
    db: Session = Depends(get_db),
):
    svc = LiveTradingService(db)
    items, total = svc.list_trades(account_id=account_id, limit=limit, offset=offset)
    return {
        "total": total,
        "trades": [
            {
                "id": t.id,
                "account_id": t.account_id,
                "account_name": (db.query(LiveTradingAccount.name).filter(LiveTradingAccount.id == t.account_id).scalar() or "") if t.account_id else "",
                "stock_symbol": t.stock_symbol,
                "stock_market": t.stock_market,
                "stock_name": t.stock_name,
                "quantity": t.quantity,
                "entry_price": t.entry_price,
                "exit_price": t.exit_price,
                "fees": t.fees,
                "pnl": t.pnl,
                "pnl_pct": t.pnl_pct,
                "trade_style": t.trade_style,
                "holding_days": t.holding_days,
                "exit_reason": t.exit_reason,
                "import_batch": t.import_batch,
                "opened_at": _fmt_dt(t.opened_at),
                "closed_at": _fmt_dt(t.closed_at),
                "notes": t.notes,
            }
            for t in items
        ],
    }


# ---------- Import ----------

@router.post("/import/dry-run")
async def import_dry_run(
    account_id: int,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
):
    content = await file.read()
    importer = TradeImporter(db, account_id)
    return importer.dry_run(content, file.filename or "")


@router.post("/import/execute")
async def import_execute(
    account_id: int,
    file: UploadFile = File(...),
    mode: str = "insert",
    db: Session = Depends(get_db),
):
    content = await file.read()
    importer = TradeImporter(db, account_id)
    try:
        result = importer.import_records(content, file.filename or "", mode=mode)
        db.commit()
        return result
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))


# ---------- 成本方式 / 原始流水 ----------

@router.post("/recalculate")
def recalculate(
    account_id: int,
    method: str = "fifo",
    symbol: str | None = None,
    db: Session = Depends(get_db),
):
    """
    按指定成本结转方式重算。

    method: fifo（先进先出）/ lifo（后进先出）
    symbol: 只重算这一只股票；不传则重算整个账户。
    用 live_trading_transactions 里的原始流水重跑配对，
    会重建范围内的 trades 和 positions（流水本身不动）。
    """
    importer = TradeImporter(db, account_id)
    try:
        return importer.rebuild(method=method, symbol=symbol)
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/transactions")
def list_transactions(
    account_id: int | None = None,
    symbol: str | None = None,
    limit: int = 20,
    offset: int = 0,
    db: Session = Depends(get_db),
):
    """原始成交流水（逐笔买入/卖出），按时间升序，支持股票过滤与分页"""
    # 上限要能容纳前端「交易档案」的全量统计请求（limit=100000），
    # 否则平仓次数会只统计前 200 条流水。明细 Tab 自身用默认 20 条分页。
    limit = max(1, min(limit, 100000))
    offset = max(0, offset)
    q = db.query(LiveTradingTransaction)
    if account_id:
        q = q.filter(LiveTradingTransaction.account_id == account_id)
    if symbol:
        q = q.filter(LiveTradingTransaction.stock_symbol == symbol)
    total = q.count()
    # 明细按时间倒序展示（最近的在前）；用 id 做并列键保证同日多笔顺序稳定。
    # 注意这只影响展示分页，rebuild() 内部仍按 ASC 配对，不受此排序影响。
    items = q.order_by(
        LiveTradingTransaction.trade_date.desc(),
        LiveTradingTransaction.id.desc(),
    ).offset(offset).limit(limit).all()
    return {
        "total": total,
        "limit": limit,
        "offset": offset,
        "transactions": [
            {
                "id": t.id,
                "account_id": t.account_id,
                "stock_symbol": t.stock_symbol,
                "stock_market": t.stock_market,
                "stock_name": t.stock_name,
                "trade_date": _fmt_dt(t.trade_date),
                "direction": t.direction,
                "price": t.price,
                "quantity": t.quantity,
                "amount": t.amount,
                "fees": t.fees,
                # 费用分项（印花税/佣金/经手费/证管费/结算费/过户费/其他）；
                # 历史数据没回填过时全为 0，前端只展示「费用合计」
                "fee_detail": fee_components_of(t),
                "source": t.source,
            }
            for t in items
        ],
    }


@router.delete("/transactions/{transaction_id}")
def delete_transaction(transaction_id: int, db: Session = Depends(get_db)):
    """删除一条原始流水，并只重算该流水所属股票（与记一笔一致）。"""
    tx = db.get(LiveTradingTransaction, transaction_id)
    if tx is None:
        raise HTTPException(status_code=404, detail="流水不存在")
    account_id, symbol = tx.account_id, tx.stock_symbol
    direction, amount = tx.direction, float(tx.amount or 0.0)
    try:
        db.delete(tx)
        db.flush()
        # 删除反向回滚余额：买入退回扣款、卖出扣回收入。
        apply_trade_cash_effect(
            db, account_id, "sell" if direction == "buy" else "buy", amount
        )
        # 只重算这一只股票，与「记一笔」同一口径。
        # 删掉该股票最后一笔时 rebuild 默认会因“无流水”报错，这里显式放行；
        # 仍只清空这一只股票的结果，绝不回退到全量重算。
        account = db.get(LiveTradingAccount, account_id)
        importer = TradeImporter(db, account_id)
        result = importer.rebuild(
            method=(account.cost_method if account else None) or "fifo",
            symbol=symbol,
            allow_empty_symbol=True,
        )
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    return {"ok": True, "rebuild": result}


@router.post("/transactions/{transaction_id}/flip-direction")
def flip_transaction_direction(transaction_id: int, db: Session = Depends(get_db)):
    """买入 ↔ 卖出互转，价格/数量/费用不变，amount 按新方向重算，随后只重算该股票。"""
    tx = db.get(LiveTradingTransaction, transaction_id)
    if tx is None:
        raise HTTPException(status_code=404, detail="流水不存在")
    account_id, symbol = tx.account_id, tx.stock_symbol
    old_direction = tx.direction
    old_amount = round(float(tx.amount or 0.0), 4)
    new_direction = "sell" if old_direction == "buy" else "buy"
    new_amount = trade_cash_amount(
        new_direction, float(tx.price or 0.0), int(tx.quantity or 0), float(tx.fees or 0.0)
    )
    if new_amount <= 0:
        raise HTTPException(status_code=400, detail="扣费后金额无效")
    try:
        tx.direction = new_direction
        tx.amount = new_amount
        db.flush()
        # 先撤销旧方向已入账的现金影响，再按新方向重算的金额入账。
        # 买入 amount 含费用、卖出 amount 扣费用，复用同一个 amount 做
        # ±2×amount 会把费用多记 2 倍。
        apply_trade_cash_effect(
            db, account_id, "sell" if old_direction == "buy" else "buy", old_amount
        )
        apply_trade_cash_effect(db, account_id, new_direction, new_amount)
        # 只重算这一只股票，与「记一笔」同一口径；流水仍在，无需 allow_empty_symbol
        account = db.get(LiveTradingAccount, account_id)
        importer = TradeImporter(db, account_id)
        result = importer.rebuild(
            method=(account.cost_method if account else None) or "fifo",
            symbol=symbol,
        )
    except ValueError as e:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=str(e))
    return {"ok": True, "rebuild": result}


@router.post("/transactions/manual")
def create_manual_transaction(body: dict, db: Session = Depends(get_db)):
    """手工录入一笔买入/卖出，写原始流水并重算持仓、交易，同步持仓页。"""
    account_id = int(body.get("account_id") or 0)
    if account_id <= 0:
        raise HTTPException(status_code=400, detail="缺少账户")

    account = db.get(LiveTradingAccount, account_id)
    if account is None:
        raise HTTPException(status_code=404, detail="账户不存在")

    symbol = str(body.get("stock_symbol") or "").strip()
    if not symbol:
        raise HTTPException(status_code=400, detail="缺少股票代码")

    direction = str(body.get("direction") or "").strip().lower()
    if direction not in ("buy", "sell"):
        raise HTTPException(status_code=400, detail="direction 只能是 buy 或 sell")

    try:
        price = float(body.get("price") or 0)
        quantity = int(body.get("quantity") or 0)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="价格或数量无效")
    if price <= 0 or quantity <= 0:
        raise HTTPException(status_code=400, detail="价格或数量必须大于 0")

    raw_fees = body.get("fees") if isinstance(body.get("fees"), dict) else {}
    components: dict[str, float] = {}
    fees = 0.0
    for key in FEE_COMPONENT_KEYS:
        try:
            value = round(float((raw_fees.get(key) if key in raw_fees else body.get(key)) or 0), 4)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail=f"费用 {key} 无效")
        if value < 0:
            raise HTTPException(status_code=400, detail=f"费用 {key} 不能为负")
        components[key] = value
        fees += value
    fees = round(fees, 4)

    amount = trade_cash_amount(direction, price, quantity, fees)
    if amount <= 0:
        raise HTTPException(status_code=400, detail="扣费后金额无效")

    if direction == "sell":
        market = str(body.get("stock_market") or "CN").strip() or "CN"
        pos = (
            db.query(LiveTradingPosition)
            .filter(
                LiveTradingPosition.account_id == account_id,
                LiveTradingPosition.stock_symbol == symbol,
                LiveTradingPosition.stock_market == market,
                LiveTradingPosition.status == "open",
            )
            .first()
        )
        if pos is None or pos.quantity < quantity:
            available = pos.quantity if pos else 0
            raise HTTPException(
                status_code=400,
                detail=f"可卖数量不足：持有 {available}，卖出 {quantity}",
            )

    raw_date = str(body.get("trade_date") or "").strip()
    try:
        trade_date = datetime.fromisoformat(raw_date.replace("Z", "+00:00")) if raw_date else datetime.now()
    except ValueError:
        raise HTTPException(status_code=400, detail="日期格式无效")
    if trade_date.tzinfo is not None:
        trade_date = trade_date.replace(tzinfo=None)

    tx = LiveTradingTransaction(
        account_id=account_id,
        stock_symbol=symbol,
        stock_market=str(body.get("stock_market") or "CN").strip() or "CN",
        stock_name=str(body.get("stock_name") or "").strip(),
        trade_date=trade_date,
        direction=direction,
        price=price,
        quantity=quantity,
        amount=round(amount, 4),
        fees=round(fees, 4),
        stamp_duty=components["stamp_duty"],
        commission=components["commission"],
        handling_fee=components["handling_fee"],
        regulatory_fee=components["regulatory_fee"],
        settlement_fee=components["settlement_fee"],
        transfer_fee=components["transfer_fee"],
        other_fee=components["other_fee"],
        source="manual",
        import_batch="manual",
    )
    db.add(tx)
    db.flush()

    # 买卖同步资金账户余额：买入扣 amount、卖出加 amount（含费用实际收付）。
    # 与流水写入/重算同一事务；找不到关联账户时跳过，不阻断买卖。
    apply_trade_cash_effect(db, account_id, direction, round(amount, 4))

    importer = TradeImporter(db, account_id)
    # 只重算这只股票：配对是按股票分组独立的，结果和全量重算一致，
    # 但不会把其他股票的 trades/positions 删了重建
    result = importer.rebuild(account.cost_method or "fifo", symbol=symbol)
    result["transaction_id"] = tx.id
    result["amount"] = round(amount, 2)
    result["fees"] = round(fees, 2)
    return result


@router.get("/diluted-cost")
def diluted_cost(symbol: str, db: Session = Depends(get_db)):
    """
    券商摊薄成本口径：从原始券商流水（含分红/红利税）算剩余持仓的摊薄成本。

    摊薄成本 =（买入支出 − 卖出净收入 − 现金分红净额）÷ 剩余股数
    与 FIFO/LIFO 的逐笔配对口径并列，不参与配对引擎。
    """
    import os
    from pathlib import Path

    import pandas as pd

    ledger = os.getenv(
        "BROKER_LEDGER_PATH",
        r"F:\jyw\study\python\cms_flow_export\data\交易流水_合并.xlsx",
    )
    if not Path(ledger).is_file():
        raise HTTPException(status_code=404, detail=f"原始流水不存在: {ledger}")

    buy_types = ("证券买入", "市值申购中签", "新股入账", "红股入账", "配股入账")
    sell_types = ("证券卖出",)
    cash_types = ("股息入账", "股息红利税补缴")

    df = pd.read_excel(ledger, sheet_name="明细", dtype=str)
    sub = df[df["证券代码"].astype(str).str.strip() == symbol]

    def money(raw) -> float:
        try:
            return float(str(raw).replace(",", "") or 0)
        except (TypeError, ValueError):
            return 0.0

    def quantity(raw) -> int:
        try:
            return abs(int(float(str(raw).replace(",", "") or 0)))
        except (TypeError, ValueError):
            return 0

    buy_total = 0.0
    sell_total = 0.0
    cash_dividend = 0.0
    buy_qty = 0
    sell_qty = 0
    for _, row in sub.iterrows():
        kind = str(row.get("业务名称") or "").strip()
        amount = money(row.get("发生金额"))
        qty = quantity(row.get("成交数量"))
        if kind in buy_types:
            buy_total += abs(amount)
            buy_qty += qty
        elif kind in sell_types:
            sell_total += abs(amount)
            sell_qty += qty
        elif kind in cash_types:
            cash_dividend += amount

    remaining_qty = buy_qty - sell_qty
    diluted = (buy_total - sell_total - cash_dividend) / remaining_qty if remaining_qty > 0 else None
    return {
        "stock_symbol": symbol,
        "buy_total": round(buy_total, 2),
        "sell_total": round(sell_total, 2),
        "cash_dividend": round(cash_dividend, 2),
        "remaining_qty": remaining_qty,
        "diluted_cost": round(diluted, 4) if diluted is not None else None,
    }


# ---------- Alerts ----------

@router.get("/alerts")
def list_alerts(
    account_id: int | None = None,
    acknowledged: bool | None = None,
    limit: int = 100,
    db: Session = Depends(get_db),
):
    svc = LiveTradingService(db)
    alerts = svc.list_alerts(account_id=account_id, acknowledged=acknowledged, limit=limit)
    return {
        "alerts": [
            {
                "id": a.id,
                "account_id": a.account_id,
                "position_id": a.position_id,
                "stock_symbol": a.stock_symbol,
                "stock_market": a.stock_market,
                "alert_type": a.alert_type,
                "current_price": a.current_price,
                "threshold": a.threshold,
                "trigger_snapshot": a.trigger_snapshot,
                "message": a.message,
                "acknowledged": a.acknowledged,
                "acknowledged_at": _fmt_dt(a.acknowledged_at),
                "notified": a.notified,
                "notified_at": _fmt_dt(a.notified_at),
                "created_at": _fmt_dt(a.created_at),
            }
            for a in alerts
        ]
    }


@router.post("/alerts/{alert_id}/acknowledge")
def acknowledge_alert(alert_id: int, db: Session = Depends(get_db)):
    svc = LiveTradingService(db)
    ok = svc.acknowledge_alert(alert_id)
    if not ok:
        raise HTTPException(status_code=404, detail="提醒不存在")
    db.commit()
    return {"ok": True}


@router.post("/alerts/acknowledge-all")
def acknowledge_all_alerts(account_id: int, db: Session = Depends(get_db)):
    from datetime import datetime, timezone
    db.query(LiveTradingAlert).filter(
        LiveTradingAlert.account_id == account_id,
        LiveTradingAlert.acknowledged == False,
    ).update({
        LiveTradingAlert.acknowledged: True,
        LiveTradingAlert.acknowledged_at: datetime.now(timezone.utc),
    }, synchronize_session=False)
    db.commit()
    return {"ok": True}


# ---------- Manual scan ----------

@router.post("/scan")
async def manual_scan(account_id: int | None = None, db: Session = Depends(get_db)):
    q = db.query(LiveTradingPosition).filter(LiveTradingPosition.status == "open")
    if account_id is not None:
        q = q.filter(LiveTradingPosition.account_id == account_id)
    open_pos = q.all()
    hits = check_exits_for_positions(db, open_pos)
    alerts = raise_alerts_for_hits(db, hits)
    db.commit()
    return {
        "positions_checked": len(open_pos),
        "hits": len(hits),
        "alerts_created": len(alerts),
    }


# ---------- Metrics ----------

@router.get("/metrics/summary")
def metrics_summary(account_id: int, db: Session = Depends(get_db)):
    return lt_metrics.summary_stats(db, account_id)


@router.get("/metrics/equity-curve")
def metrics_equity_curve(account_id: int, db: Session = Depends(get_db)):
    return {"curve": lt_metrics.build_equity_curve(db, account_id)}


@router.get("/metrics/style")
def metrics_style(account_id: int, db: Session = Depends(get_db)):
    return {"styles": lt_metrics.style_analysis(db, account_id)}


@router.get("/metrics/attribution")
def metrics_attribution(account_id: int, top_n: int = 20, db: Session = Depends(get_db)):
    return {"items": lt_metrics.attribution(db, account_id, top_n=top_n)}


@router.get("/metrics/distribution")
def metrics_distribution(account_id: int, bins: int = 10, db: Session = Depends(get_db)):
    return {"bins": lt_metrics.pnl_distribution(db, account_id, bins=bins)}


@router.get("/metrics/calendar")
def metrics_calendar(account_id: int, days: int = 90, db: Session = Depends(get_db)):
    return {"days": lt_metrics.calendar_summary(db, account_id, days=days)}


@router.get("/metrics/benchmark")
def metrics_benchmark(account_id: int, benchmark: str = "沪深300", db: Session = Depends(get_db)):
    return lt_metrics.benchmark_comparison(db, account_id, benchmark=benchmark)