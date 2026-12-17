"""券商交易流水导入 + FIFO 配对。"""

from __future__ import annotations

import io
import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Any

import pandas as pd
from sqlalchemy.orm import Session

from src.platform.persistence.models import (
    Account,
    LiveTradingAccount,
    LiveTradingAlert,
    LiveTradingPosition,
    LiveTradingTrade,
    LiveTradingTransaction,
    Position,
    Stock,
)
from .matching import match_all, normalize_method
from .service import LiveTradingService

logger = logging.getLogger(__name__)


BROKER_COLUMN_MAP: dict[str, dict[str, str]] = {
    "华泰证券": {
        "日期": "trade_date",
        "时间": "trade_time",
        "证券代码": "symbol",
        "证券名称": "stock_name",
        "交易方向": "direction",
        "买卖标志": "direction",
        "成交价格": "price",
        "成交数量": "quantity",
        "成交金额": "amount",
        "手续费": "fees",
    },
    "富途": {
        "Time": "trade_time",
        "Symbol": "symbol",
        "Stock Name": "stock_name",
        "Action": "direction",
        "Direction": "direction",
        "Price": "price",
        "Quantity": "quantity",
        "Amount": "amount",
        "Fee": "fees",
    },
}


DIRECTION_NORMALIZE = {
    "买入": "buy", "买": "buy", "BUY": "buy", "Buy": "buy", "B": "buy",
    "卖出": "sell", "卖": "sell", "SELL": "sell", "Sell": "sell", "S": "sell",
}

# 费用分项：券商流水本来就是分列给的，落库时保留下来，
# 历史流水详情才能逐项展示，而不是只有一个「手续费」总数。
# (字段名, 可识别的列名候选)
FEE_COMPONENTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("stamp_duty", ("stamp_duty", "印花税")),
    ("commission", ("commission", "佣金")),
    ("handling_fee", ("handling_fee", "经手费")),
    ("regulatory_fee", ("regulatory_fee", "证管费")),
    ("settlement_fee", ("settlement_fee", "结算费")),
    ("transfer_fee", ("transfer_fee", "过户费")),
    ("other_fee", ("other_fee", "其他费用")),
)

FEE_COMPONENT_KEYS: tuple[str, ...] = tuple(key for key, _ in FEE_COMPONENTS)


def empty_fee_components() -> dict[str, float]:
    return {key: 0.0 for key in FEE_COMPONENT_KEYS}


def fee_components_of(tx: Any) -> dict[str, float]:
    """从流水行（ORM 对象或 dict）里取费用分项，缺列按 0 处理。"""
    out: dict[str, float] = {}
    for key in FEE_COMPONENT_KEYS:
        if isinstance(tx, dict):
            raw = tx.get(key)
        else:
            raw = getattr(tx, key, None)
        try:
            out[key] = round(float(raw or 0), 4)
        except (TypeError, ValueError):
            out[key] = 0.0
    return out


def find_portfolio_account(db: Session, live_account_id: int) -> Account | None:
    """按实操盘账户定位持仓页资金账户：优先显式关联，其次唯一同名兜底。

    与持仓同步共用这份口径，避免余额同步和持仓同步指向不同账户。
    找不到或同名多义时返回 None，由调用方决定降级处理。
    """
    live_account = db.get(LiveTradingAccount, live_account_id)
    if live_account is None:
        return None
    portfolio = (
        db.query(Account)
        .filter(Account.live_trading_account_id == live_account_id)
        .first()
    )
    if portfolio is not None:
        return portfolio
    matches = db.query(Account).filter(Account.name == live_account.name).all()
    if len(matches) == 1:
        portfolio = matches[0]
        portfolio.live_trading_account_id = live_account_id
        return portfolio
    return None


def trade_cash_amount(direction: str, price: float, quantity: int, fees: float) -> float:
    """按方向计算含费用的实际现金收付金额。

    买入为成交额加费用，卖出为成交额减费用；与「记一笔」落库口径一致。
    改方向时不能直接复用旧方向的 amount，必须按新方向重算，否则费用会被
    多记或漏记。

    Args:
        direction (str): 交易方向，`buy` 或 `sell`；非 `buy` 按卖出处理。
        price (float): 成交价格。
        quantity (int): 成交数量。
        fees (float): 费用合计。

    Returns:
        float: 含费用实际收付金额，保留 4 位小数。
    """
    turnover = float(price or 0.0) * int(quantity or 0)
    if direction == "buy":
        return round(turnover + float(fees or 0.0), 4)
    return round(turnover - float(fees or 0.0), 4)


def apply_trade_cash_effect(
    db: Session,
    live_account_id: int,
    direction: str,
    amount: float,
) -> bool:
    """把一笔买卖的现金影响同步到持仓页资金账户余额（不含费用外推）。

    买入扣 amount、卖出加 amount；amount 已是含费用实际收付。
    不写 account_cash_flows，保持该表只记银行转账的口径。
    找不到关联账户时跳过并返回 False，不阻断买卖本身。
    """
    portfolio = find_portfolio_account(db, live_account_id)
    if portfolio is None:
        logger.warning(
            "买卖未同步余额：实操盘账户 %s 无唯一关联的持仓页资金账户，amount=%s direction=%s",
            live_account_id, amount, direction,
        )
        return False
    effect = -float(amount) if direction == "buy" else float(amount)
    portfolio.available_funds = round(float(portfolio.available_funds or 0.0) + effect, 2)
    return True


def sync_positions_to_portfolio(
    db: Session,
    live_account_id: int,
    symbol: str | None = None,
) -> dict:
    """把实操盘 open 持仓同步回持仓页的 stocks/positions。

    账户关系优先用 accounts.live_trading_account_id；历史数据未回填时，
    按唯一同名账户兜底并写回关联字段。

    symbol: 只同步这一只股票（单票重算用）。此时不会碰其他股票的持仓行，
    该股重算后若已无持仓，只删它自己那一行。
    """
    live_account = db.get(LiveTradingAccount, live_account_id)
    if live_account is None:
        return {"synced": 0, "removed": 0, "reason": "live_account_not_found"}

    portfolio = find_portfolio_account(db, live_account_id)
    if portfolio is None:
        return {"synced": 0, "removed": 0, "reason": "portfolio_account_not_linked"}

    pos_q = db.query(LiveTradingPosition).filter(
        LiveTradingPosition.account_id == live_account_id,
        LiveTradingPosition.status == "open",
        LiveTradingPosition.quantity > 0,
    )
    if symbol:
        pos_q = pos_q.filter(LiveTradingPosition.stock_symbol == symbol)
    open_positions = pos_q.all()

    keep_stock_ids: set[int] = set()
    for pos in open_positions:
        stock = (
            db.query(Stock)
            .filter(
                Stock.symbol == pos.stock_symbol,
                Stock.market == pos.stock_market,
            )
            .first()
        )
        if stock is None:
            stock = Stock(
                symbol=pos.stock_symbol,
                name=pos.stock_name or pos.stock_symbol,
                market=pos.stock_market or "CN",
                asset_type="stock",
                sort_order=0,
            )
            db.add(stock)
            db.flush()
        keep_stock_ids.add(stock.id)

        row = (
            db.query(Position)
            .filter(
                Position.account_id == portfolio.id,
                Position.stock_id == stock.id,
            )
            .first()
        )
        if row is None:
            row = Position(
                account_id=portfolio.id,
                stock_id=stock.id,
                quantity=pos.quantity,
                cost_price=pos.cost_price or 0,
                invested_amount=(pos.cost_price or 0) * pos.quantity,
            )
            db.add(row)
        else:
            row.quantity = pos.quantity
            row.cost_price = pos.cost_price or 0
            row.invested_amount = (pos.cost_price or 0) * pos.quantity

    remove_q = db.query(Position).filter(Position.account_id == portfolio.id)
    if symbol:
        # 单票同步：范围只到这只股票，其他持仓一律不动。
        # 该股重算后没有持仓了，就把它自己那一行删掉。
        stock_ids = {
            s.id for s in db.query(Stock).filter(Stock.symbol == symbol).all()
        }
        if stock_ids:
            remove_q = remove_q.filter(Position.stock_id.in_(stock_ids))
            if keep_stock_ids:
                remove_q = remove_q.filter(~Position.stock_id.in_(keep_stock_ids))
            removed = remove_q.delete(synchronize_session=False)
        else:
            removed = 0
    else:
        if keep_stock_ids:
            remove_q = remove_q.filter(~Position.stock_id.in_(keep_stock_ids))
        removed = remove_q.delete(synchronize_session=False)

    return {"synced": len(keep_stock_ids), "removed": removed, "symbol": symbol}


def _parse_datetime(val: Any) -> datetime | None:
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        return val if val.tzinfo else val.replace(tzinfo=timezone.utc)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S",
                "%Y-%m-%d", "%Y/%m/%d"):
        try:
            dt = datetime.strptime(str(val).strip(), fmt)
            return dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    try:
        dt = pd.to_datetime(val).to_pydatetime()
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except Exception:
        return None


def _normalize_symbol(raw: str, name: str = "") -> tuple[str, str]:
    sym = (raw or "").strip()
    if not sym:
        return sym, "CN"
    sym = sym.split(".")[0].split("-")[0]
    sym = sym.replace("SH", "").replace("SZ", "").replace(".HK", "")
    sym = sym.replace("US", "").replace(":US", "").replace(":HK", "")
    if sym.startswith("6") or sym.startswith("5") or sym.startswith("9") and len(sym) == 6:
        return sym, "CN"
    if sym.startswith("0") or sym.startswith("3") and len(sym) == 6:
        return sym, "CN"
    if len(sym) == 5 and sym.isdigit():
        return sym, "HK"
    if len(sym) == 4 and sym.isdigit():
        return sym, "HK"
    if sym.isalpha() or sym.isdigit() and len(sym) <= 5:
        return sym, "US"
    return sym, "CN"


def _detect_columns(df: pd.DataFrame) -> dict[str, str]:
    mapping: dict[str, str] = {}
    lower_cols = {c.lower(): c for c in df.columns}
    auto = {
        "symbol": ["symbol", "证券代码", "code", "股票代码"],
        "stock_name": ["stock_name", "name", "证券名称"],
        "direction": ["direction", "side", "买卖方向", "交易方向", "action"],
        "price": ["price", "成交价", "成交价格"],
        "quantity": ["quantity", "qty", "成交数量"],
        "amount": ["amount", "成交额", "成交金额"],
        "fees": ["fees", "fee", "手续费"],
        "trade_time": ["time", "date", "datetime", "成交时间", "交易日期", "日期"],
    }
    for target, candidates in auto.items():
        for cand in candidates:
            col = lower_cols.get(cand.lower())
            if col:
                mapping[target] = col
                break
    for key, candidates in FEE_COMPONENTS:
        for cand in candidates:
            col = lower_cols.get(cand.lower())
            if col:
                mapping[key] = col
                break
    return mapping


class TradeImporter:
    """导入券商流水 → 生成 LiveTradingPosition(open) + LiveTradingTrade(closed)。"""

    def __init__(self, db: Session, account_id: int) -> None:
        self.db = db
        self.account_id = account_id
        self.svc = LiveTradingService(db)
        self.batch_id = uuid.uuid4().hex[:12]

    # ---------- 解析 ----------

    def parse_file(self, file_content: bytes, filename: str = "") -> list[dict]:
        """解析文件，返回标准化的流水 dict 列表。"""
        if filename.lower().endswith(".json"):
            records = json.loads(file_content)
            if isinstance(records, dict) and "records" in records:
                records = records["records"]
        elif filename.lower().endswith(".xlsx") or filename.lower().endswith(".xls"):
            df = pd.read_excel(io.BytesIO(file_content))
            records = df.to_dict("records")
        else:
            try:
                df = pd.read_csv(io.BytesIO(file_content), encoding="utf-8")
            except UnicodeDecodeError:
                df = pd.read_csv(io.BytesIO(file_content), encoding="gbk")
            records = df.to_dict("records")

        return self._normalize_records(records)

    def _normalize_records(self, records: list[dict]) -> list[dict]:
        if not records:
            return []
        df = pd.DataFrame(records)
        col_map = _detect_columns(df)
        normalized: list[dict] = []
        for i, rec in enumerate(records):
            row: dict[str, Any] = {
                "raw_row": i + 2,
                "raw": rec,
            }
            try:
                for target, src_col in col_map.items():
                    row[target] = rec.get(src_col) if src_col else None

                direction_raw = str(row.get("direction") or "").strip()
                row["direction"] = DIRECTION_NORMALIZE.get(direction_raw, direction_raw.lower() if direction_raw else "")

                sym_raw = str(row.get("symbol") or "")
                sym, market = _normalize_symbol(sym_raw, str(row.get("stock_name") or ""))
                row["symbol"] = sym
                row["market"] = market

                row["price"] = float(row.get("price") or 0)
                row["quantity"] = int(float(row.get("quantity") or 0))
                row["fees"] = float(row.get("fees") or 0)
                row["amount"] = float(row.get("amount") or (row["price"] * row["quantity"]))
                row["trade_time"] = _parse_datetime(row.get("trade_time"))

                # 费用分项：列存在就逐项取；只给了合计的话分项留空，
                # 前端会退化成只显示「费用合计」，不编造分项。
                components = empty_fee_components()
                for key in FEE_COMPONENT_KEYS:
                    try:
                        components[key] = round(float(row.get(key) or 0), 4)
                    except (TypeError, ValueError):
                        components[key] = 0.0
                if row["fees"] <= 0:
                    row["fees"] = round(sum(components.values()), 4)
                row["fee_components"] = components

                if not row["symbol"] or row["quantity"] == 0:
                    row["_valid"] = False
                else:
                    row["_valid"] = True
            except Exception as e:
                row["_valid"] = False
                row["_error"] = str(e)
            normalized.append(row)
        return normalized

    # ---------- Dry run ----------

    def dry_run(self, file_content: bytes, filename: str = "") -> dict:
        records = self.parse_file(file_content, filename)
        valid = [r for r in records if r.get("_valid")]
        errors = [
            {"raw_row": r["raw_row"], "error": r.get("_error", "缺少必要字段")}
            for r in records
            if not r.get("_valid")
        ]

        buy_count = sum(1 for r in valid if r.get("direction") == "buy")
        sell_count = sum(1 for r in valid if r.get("direction") == "sell")
        total_buy_qty = sum(r["quantity"] for r in valid if r.get("direction") == "buy")
        total_sell_qty = sum(r["quantity"] for r in valid if r.get("direction") == "sell")

        unique_symbols = sorted({(r["symbol"], r["market"]) for r in valid})

        preview = records[:20]

        open_positions = self.db.query(LiveTradingPosition).filter(
            LiveTradingPosition.account_id == self.account_id,
            LiveTradingPosition.status == "open",
        ).all()
        existing_symbols = {(p.stock_symbol, p.stock_market) for p in open_positions}

        new_symbols = [s for s in unique_symbols if s not in existing_symbols]
        existing_hit = [s for s in unique_symbols if s in existing_symbols]

        return {
            "total_rows": len(records),
            "valid_rows": len(valid),
            "error_rows": len(errors),
            "errors": errors[:20],
            "buy_count": buy_count,
            "sell_count": sell_count,
            "total_buy_qty": total_buy_qty,
            "total_sell_qty": total_sell_qty,
            "unique_symbols": len(unique_symbols),
            "new_symbols": new_symbols,
            "existing_symbols_hit": existing_hit,
            "preview": [
                {
                    "raw_row": r["raw_row"],
                    "trade_time": r.get("trade_time").strftime("%Y-%m-%d %H:%M:%S") if r.get("trade_time") else "",
                    "symbol": r.get("symbol"),
                    "market": r.get("market"),
                    "direction": r.get("direction"),
                    "price": r.get("price"),
                    "quantity": r.get("quantity"),
                    "fees": r.get("fees"),
                    "valid": r.get("_valid"),
                }
                for r in preview
            ],
        }

    # ---------- 真正导入 ----------

    def import_records(self, file_content: bytes, filename: str = "", mode: str = "insert") -> dict:
        """
        解析文件 → 落原始流水 → 按账户当前的成本方式配对。

        配对不再直接用解析结果，而是先写进 live_trading_transactions，
        再统一走 rebuild()。这样导入和「切换成本方式后重算」是同一套逻辑。
        """
        records = self.parse_file(file_content, filename)
        valid = [r for r in records if r.get("_valid")]

        if mode == "replace":
            self.db.query(LiveTradingAlert).filter(
                LiveTradingAlert.account_id == self.account_id).delete()
            self.db.query(LiveTradingTrade).filter(
                LiveTradingTrade.account_id == self.account_id).delete()
            self.db.query(LiveTradingPosition).filter(
                LiveTradingPosition.account_id == self.account_id).delete()
            self.db.query(LiveTradingTransaction).filter(
                LiveTradingTransaction.account_id == self.account_id).delete()

        self._store_transactions(valid)
        rebuilt = self.rebuild()

        return {
            "batch_id": self.batch_id,
            "records_parsed": len(records),
            "records_imported": len(valid),
            "positions_created": rebuilt["positions_created"],
            "trades_created": rebuilt["trades_created"],
            "total_pnl": rebuilt["total_pnl"],
            "cost_method": rebuilt["cost_method"],
            "errors": [
                {"raw_row": r["raw_row"], "error": r.get("_error", "")}
                for r in records
                if not r.get("_valid")
            ],
        }

    def _store_transactions(self, valid: list[dict]) -> int:
        """把解析出的买卖记录写进原始流水表（幂等：同一天同价同量的不重复写）"""
        existing = {
            (t.stock_symbol, t.trade_date, t.direction, round(t.price, 4), t.quantity)
            for t in self.db.query(LiveTradingTransaction).filter(
                LiveTradingTransaction.account_id == self.account_id).all()
        }
        added = 0
        for r in valid:
            key = (r["symbol"], r.get("trade_time"), r.get("direction"),
                   round(float(r.get("price") or 0), 4), int(r.get("quantity") or 0))
            if key in existing:
                continue
            components = r.get("fee_components") or empty_fee_components()
            self.db.add(LiveTradingTransaction(
                account_id=self.account_id,
                stock_symbol=r["symbol"],
                stock_market=r.get("market") or "CN",
                stock_name=(r.get("stock_name") or "")[:50],
                trade_date=r.get("trade_time") or _utc_now(),
                direction=r.get("direction") or "",
                price=float(r.get("price") or 0),
                quantity=int(r.get("quantity") or 0),
                amount=round(float(r.get("amount") or 0), 4),
                fees=round(float(r.get("fees") or 0), 4),
                stamp_duty=round(float(components.get("stamp_duty") or 0), 4),
                commission=round(float(components.get("commission") or 0), 4),
                handling_fee=round(float(components.get("handling_fee") or 0), 4),
                regulatory_fee=round(float(components.get("regulatory_fee") or 0), 4),
                settlement_fee=round(float(components.get("settlement_fee") or 0), 4),
                transfer_fee=round(float(components.get("transfer_fee") or 0), 4),
                other_fee=round(float(components.get("other_fee") or 0), 4),
                source="import",
                import_batch=self.batch_id,
            ))
            existing.add(key)
            added += 1
        self.db.flush()
        return added

    def rebuild(
        self,
        method: str | None = None,
        symbol: str | None = None,
        allow_empty_symbol: bool = False,
    ) -> dict:
        """
        用原始流水重算已平仓交易和当前持仓。

        method: fifo / lifo，不传则用账户当前设置。
        symbol: 只重算这一只股票；不传则重算整个账户。
        allow_empty_symbol: 单票重算时允许该股票没有流水（删除最后一笔的场景）。
            默认 False 保持原有防护：代码打错时不把已有持仓重算没了。

        配对本身就是按 (symbol, market) 分组独立进行的，所以单票重算与
        全量重算对同一只股票的结果完全一致，区别只是范围和耗时。

        注意：会清空范围内的 trades 和 positions（流水不动），
        手工添加的持仓也会被清掉——这是重算的必然结果。
        """
        acc = self.db.get(LiveTradingAccount, self.account_id)
        method = normalize_method(method or (acc.cost_method if acc else "fifo"))
        if acc is not None:
            acc.cost_method = method

        symbol = (symbol or "").strip() or None

        trade_q = self.db.query(LiveTradingTrade).filter(
            LiveTradingTrade.account_id == self.account_id)
        pos_q = self.db.query(LiveTradingPosition).filter(
            LiveTradingPosition.account_id == self.account_id)
        tx_q = self.db.query(LiveTradingTransaction).filter(
            LiveTradingTransaction.account_id == self.account_id)

        if symbol:
            # 先确认有流水：代码打错时宁可报错，也不要把已有持仓「重算没了」。
            # 删除最后一笔流水后是合法的“空流水”场景，由调用方显式放行，
            # 仍只清空这只股票的结果，不碰其它股票。
            if not allow_empty_symbol and not tx_q.filter(
                LiveTradingTransaction.stock_symbol == symbol
            ).count():
                raise ValueError(f"账户下没有 {symbol} 的成交流水")
            trade_q = trade_q.filter(LiveTradingTrade.stock_symbol == symbol)
            pos_q = pos_q.filter(LiveTradingPosition.stock_symbol == symbol)
            tx_q = tx_q.filter(LiveTradingTransaction.stock_symbol == symbol)

        trade_q.delete()
        pos_q.delete()
        self.db.flush()

        txs = (
            tx_q
            # 同一天多笔必须按入库顺序处理，否则同一天先买还是先卖不确定，
            # FIFO 配对结果会飘
            .order_by(LiveTradingTransaction.trade_date.asc(), LiveTradingTransaction.id.asc())
            .all()
        )
        rows = [{
            "stock_symbol": t.stock_symbol,
            "stock_market": t.stock_market,
            "stock_name": t.stock_name,
            "trade_date": t.trade_date,
            "direction": t.direction,
            "price": t.price,
            "quantity": t.quantity,
            "fees": t.fees,
        } for t in txs]

        trades, open_positions = match_all(rows, method)

        total_pnl = 0.0
        for t in trades:
            self.db.add(LiveTradingTrade(account_id=self.account_id, import_batch=self.batch_id, **t))
            total_pnl += t["pnl"]
            # 每笔平仓交易同时留一条 closed 持仓记录，保持和历史结构一致
            self.db.add(LiveTradingPosition(
                account_id=self.account_id,
                stock_symbol=t["stock_symbol"],
                stock_market=t["stock_market"],
                stock_name=t["stock_name"],
                quantity=t["quantity"],
                cost_price=t["entry_price"],
                avg_cost=t["entry_price"],
                status="closed",
                opened_at=t["opened_at"],
                closed_at=t["closed_at"],
            ))

        for pos in open_positions:
            self.db.add(LiveTradingPosition(
                account_id=self.account_id,
                stock_symbol=pos["stock_symbol"],
                stock_market=pos["stock_market"],
                stock_name=pos["stock_name"],
                quantity=pos["quantity"],
                cost_price=pos["cost_price"],
                avg_cost=pos["cost_price"],
                highest_price=pos["cost_price"],
                status="open",
                opened_at=pos["opened_at"] or _utc_now(),
            ))

        self.db.flush()
        self.svc.recompute_account_stats(self.account_id)
        sync_result = sync_positions_to_portfolio(
            self.db, self.account_id, symbol=symbol)
        self.db.commit()

        return {
            "cost_method": method,
            "scope": "symbol" if symbol else "account",
            "symbol": symbol,
            "transactions": len(rows),
            "trades_created": len(trades),
            "positions_created": len(open_positions) + len(trades),
            "open_positions": len(open_positions),
            "total_pnl": round(total_pnl, 4),
            "portfolio_sync": sync_result,
        }


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)