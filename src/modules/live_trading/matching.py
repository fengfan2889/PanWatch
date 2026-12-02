"""FIFO / LIFO 成本结转配对。

把逐笔买卖流水配成「已平仓交易」，并算出剩余持仓成本。

与存储层解耦：输入输出都是普通 dict，方便单测和复用。
同一套逻辑既服务导入，也服务「切换成本方式后重算」。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Iterable, Literal

CostMethod = Literal["fifo", "lifo"]
VALID_METHODS: tuple[str, ...] = ("fifo", "lifo")


def normalize_method(method: str | None) -> str:
    m = (method or "").strip().lower()
    return m if m in VALID_METHODS else "fifo"


@dataclass
class Lot:
    """一个买入批次"""

    qty: int
    remaining: int
    price: float
    fees: float
    opened_at: datetime | None


def match_symbol(rows: Iterable[dict[str, Any]], method: str) -> tuple[list[dict], dict | None]:
    """
    对单只股票的流水做配对。

    rows: [{trade_date, direction, price, quantity, fees}, ...] 按时间升序
    method: fifo（先进先出）/ lifo（后进先出）

    返回 (已平仓交易列表, 剩余持仓 dict 或 None)

    规则说明：
      - 一笔卖出可能吃掉多个买入批次，此时按各批次的加权平均价作为买入成本
      - 买入手续费按消耗比例摊到这笔交易上
      - 卖出量大于持有量（如送转漏记）时，超出部分跳过，不生成交易
    """
    lots: list[Lot] = []
    trades: list[dict] = []

    for r in rows:
        qty = int(r.get("quantity") or 0)
        if qty <= 0:
            continue

        price = float(r.get("price") or 0)
        fees = float(r.get("fees") or 0)

        if r.get("direction") == "buy":
            lots.append(Lot(qty=qty, remaining=qty, price=price, fees=fees,
                            opened_at=r.get("trade_date")))
            continue

        # ---- 按 fifo/lifo 配对，算已实现盈亏 ----
        need = qty
        entry_value = 0.0
        entry_qty = 0
        entry_fees = 0.0
        entry_time: datetime | None = None

        while need > 0 and lots:
            lot = lots[0] if method == "fifo" else lots[-1]
            take = min(need, lot.remaining)
            if take <= 0:
                lots.remove(lot)
                continue
            entry_value += lot.price * take
            entry_qty += take
            if lot.qty:
                entry_fees += lot.fees * (take / lot.qty)
            if lot.opened_at and (entry_time is None or lot.opened_at < entry_time):
                entry_time = lot.opened_at
            lot.remaining -= take
            need -= take
            if lot.remaining <= 0:
                lots.remove(lot)

        if entry_qty == 0:
            continue    # 没有可配对的买入，跳过

        avg_entry = entry_value / entry_qty
        exit_price = float(r.get("price") or 0)
        sell_fees = float(r.get("fees") or 0)
        exit_fees = sell_fees * (entry_qty / qty) if qty else 0.0
        total_fees = entry_fees + exit_fees

        pnl = (exit_price - avg_entry) * entry_qty - total_fees
        cost_base = entry_value + total_fees
        pnl_pct = (pnl / cost_base * 100) if cost_base else 0.0

        sell_time = r.get("trade_date")
        hold_days = 0
        if entry_time and sell_time:
            hold_days = max(0, (sell_time - entry_time).days)

        trades.append({
            "stock_symbol": r.get("stock_symbol"),
            "stock_market": r.get("stock_market") or "CN",
            "stock_name": r.get("stock_name") or "",
            "quantity": entry_qty,
            "entry_price": round(avg_entry, 4),
            "exit_price": round(exit_price, 4),
            "fees": round(total_fees, 4),
            "pnl": round(pnl, 4),
            "pnl_pct": round(pnl_pct, 4),
            "holding_days": hold_days,
            "opened_at": entry_time,
            "closed_at": sell_time,
            "exit_reason": "import",
        })

    # ---- 剩余持仓 ----
    # 成本必须和已实现盈亏用同一套批次口径：
    # 卖出按 fifo/lifo 结转了哪些批次，剩下的就是另外那些批次。
    # 如果这里改用移动加权平均，会导致「卖出的成本」+「剩余的成本」≠ 买入总额，
    # 累计盈亏就会凭空多出一块亏损。
    left = [l for l in lots if l.remaining > 0]
    open_pos = None
    if left:
        qty = sum(l.remaining for l in left)
        cost = sum(
            l.price * l.remaining + (l.fees * l.remaining / l.qty if l.qty else 0.0)
            for l in left
        )
        opens = [l.opened_at for l in left if l.opened_at]
        open_pos = {
            "quantity": qty,
            "cost_price": round(cost / qty, 4) if qty else 0.0,
            "opened_at": min(opens) if opens else None,
        }
    return trades, open_pos


def match_all(rows: Iterable[dict[str, Any]], method: str) -> tuple[list[dict], list[dict]]:
    """
    对整个账户的流水做配对。

    rows: 全部流水（可跨股票），字段同 match_symbol
    返回 (交易列表, 持仓列表)，持仓里 status 为 open
    """
    method = normalize_method(method)

    grouped: dict[tuple[str, str], list[dict]] = {}
    for r in rows:
        key = (r.get("stock_symbol") or "", r.get("stock_market") or "CN")
        grouped.setdefault(key, []).append(r)

    all_trades: list[dict] = []
    all_positions: list[dict] = []

    for (symbol, market), items in grouped.items():
        items = sorted(items, key=lambda x: x.get("trade_date") or datetime.min)
        trades, open_pos = match_symbol(items, method)
        all_trades.extend(trades)
        if open_pos:
            name = next((x.get("stock_name") for x in reversed(items) if x.get("stock_name")), "")
            all_positions.append({
                "stock_symbol": symbol,
                "stock_market": market,
                "stock_name": name,
                "quantity": open_pos["quantity"],
                "cost_price": open_pos["cost_price"],
                "opened_at": open_pos["opened_at"],
                "status": "open",
            })
    return all_trades, all_positions
