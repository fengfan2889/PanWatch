# -*- coding: utf-8 -*-
"""
把实盘持仓同步到「持仓」模块
==================================================

PanWatch 里有两套持仓，彼此独立：

    实操盘（live_trading_positions）  ← import_history.py 写这里
    持仓模块（accounts / stocks / positions）  ← 本脚本写这里

本脚本从实操盘里取出当前持仓，在持仓模块里建账户、建股票、建持仓记录。

用法：
    python scripts/import_portfolio.py --dry-run
    python scripts/import_portfolio.py
    python scripts/import_portfolio.py --account-name 招商证券 --funds 8521.50
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402

from src.platform.persistence.models import (  # noqa: E402
    Account,
    LiveTradingPosition,
    Position,
    Stock,
)

DB_PATH = ROOT / "data" / "panwatch.db"


def backup_db() -> Path:
    ts = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    dst = DB_PATH.with_name(f"{DB_PATH.name}.bak.{ts}")
    with sqlite3.connect(str(DB_PATH), timeout=10) as src, \
            sqlite3.connect(str(dst)) as tgt:
        src.backup(tgt)
    print(f"[备份] {dst.name}  ({dst.stat().st_size:,} 字节)")
    return dst


def main():
    ap = argparse.ArgumentParser(description="把实盘持仓同步到持仓模块")
    ap.add_argument("--account-name", default="招商证券", help="持仓模块里的账户名")
    ap.add_argument("--funds", type=float, default=None,
                    help="可用资金，不填则保持 0")
    ap.add_argument("--dry-run", action="store_true", help="只看不写")
    args = ap.parse_args()

    # connect_args 里设 timeout：数据库被后端占用时等 30 秒再报错
    engine = create_engine(
        f"sqlite:///{DB_PATH.as_posix()}",
        connect_args={"timeout": 30},
    )
    db = sessionmaker(bind=engine)()

    try:
        # ---------- 取实操盘的当前持仓 ----------
        live = db.query(LiveTradingPosition).filter(
            LiveTradingPosition.status == "open"
        ).order_by(LiveTradingPosition.stock_symbol).all()

        if not live:
            raise SystemExit("实操盘里没有 open 持仓，先跑 import_history.py")

        print(f"实操盘当前持仓 {len(live)} 只：")
        for p in live:
            print(f"  {p.stock_symbol} {p.stock_name:<8s} {p.quantity:>6d} 股 "
                  f"成本 {p.avg_cost or p.cost_price:.4f}")

        if args.dry_run:
            print("\n[DRY-RUN] 不写数据库")
            return

        backup_db()

        # ---------- 账户 ----------
        acc = db.query(Account).filter(Account.name == args.account_name).first()
        if acc is None:
            acc = Account(name=args.account_name, available_funds=args.funds or 0.0,
                          enabled=True)
            db.add(acc)
            db.flush()
            print(f"\n[账户] 新建 #{acc.id} {acc.name}")
        else:
            print(f"\n[账户] 已存在 #{acc.id} {acc.name}")
            if args.funds is not None:
                acc.available_funds = args.funds

        # ---------- 股票 + 持仓 ----------
        created_stock = 0
        created_pos = 0
        updated_pos = 0

        for p in live:
            stock = db.query(Stock).filter(
                Stock.symbol == p.stock_symbol,
                Stock.market == (p.stock_market or "CN"),
            ).first()
            if stock is None:
                stock = Stock(
                    symbol=p.stock_symbol,
                    name=p.stock_name or p.stock_symbol,
                    market=p.stock_market or "CN",
                    asset_type="stock",
                )
                db.add(stock)
                db.flush()
                created_stock += 1

            cost = p.avg_cost or p.cost_price or 0.0
            qty = p.quantity or 0
            pos = db.query(Position).filter(
                Position.account_id == acc.id,
                Position.stock_id == stock.id,
            ).first()

            if pos is None:
                pos = Position(
                    account_id=acc.id,
                    stock_id=stock.id,
                    cost_price=round(cost, 4),
                    quantity=qty,
                    invested_amount=round(cost * qty, 2),
                    trading_style="swing",
                )
                db.add(pos)
                created_pos += 1
            else:
                pos.cost_price = round(cost, 4)
                pos.quantity = qty
                pos.invested_amount = round(cost * qty, 2)
                updated_pos += 1

        db.commit()

        print(f"\n[完成] 新建股票 {created_stock} 只 / 新建持仓 {created_pos} 条 / 更新 {updated_pos} 条")

        # ---------- 复核 ----------
        total = db.query(Position).filter(Position.account_id == acc.id).count()
        amount = sum((x.cost_price or 0) * (x.quantity or 0)
                     for x in db.query(Position).filter(Position.account_id == acc.id))
        print(f"[复核] 账户 {acc.name} 共 {total} 条持仓，成本市值 {amount:,.2f}")
        for pos in db.query(Position).filter(Position.account_id == acc.id).all():
            s = db.get(Stock, pos.stock_id)
            print(f"  {s.symbol} {s.name:<8s} {pos.quantity:>6d} 股 "
                  f"成本 {pos.cost_price:.4f} 投入 {pos.invested_amount:,.2f}")

    finally:
        db.close()


if __name__ == "__main__":
    main()
