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
    LiveTradingAccount,
    LiveTradingAlert,
    LiveTradingPosition,
    LiveTradingTrade,
    LiveTradingTransaction,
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
                source="import",
                import_batch=self.batch_id,
            ))
            existing.add(key)
            added += 1
        self.db.flush()
        return added

    def rebuild(self, method: str | None = None) -> dict:
        """
        用原始流水重算已平仓交易和当前持仓。

        method: fifo / lifo，不传则用账户当前设置。
        注意：会清空该账户现有的 trades 和 positions（流水不动），
        手工添加的持仓也会被清掉——这是重算的必然结果。
        """
        acc = self.db.get(LiveTradingAccount, self.account_id)
        method = normalize_method(method or (acc.cost_method if acc else "fifo"))
        if acc is not None:
            acc.cost_method = method

        self.db.query(LiveTradingTrade).filter(
            LiveTradingTrade.account_id == self.account_id).delete()
        self.db.query(LiveTradingPosition).filter(
            LiveTradingPosition.account_id == self.account_id).delete()
        self.db.flush()

        txs = (
            self.db.query(LiveTradingTransaction)
            .filter(LiveTradingTransaction.account_id == self.account_id)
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
        self.db.commit()

        return {
            "cost_method": method,
            "transactions": len(rows),
            "trades_created": len(trades),
            "positions_created": len(open_positions) + len(trades),
            "open_positions": len(open_positions),
            "total_pnl": round(total_pnl, 4),
        }


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)