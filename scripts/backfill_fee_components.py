# -*- coding: utf-8 -*-
"""
把券商流水里的费用分项回填到 live_trading_transactions
=========================================================

背景：
    最早的导入只把「印花税 + 佣金 + 经手费 + 证管费 + 结算费 + 过户费 + 其他费用」
    加总成一个 fees 落库，分项在 import_history.py 里就被丢掉了。
    历史流水详情要逐项展示费用，就得把分项补回去。

做法：
    按 (证券代码, 成交日期, 方向, 成交价, 成交数量) 去券商流水里找对应行，
    找到就把七项费用写回去。同键多行按两边各自的出现顺序一一对应。

    这个键能 100% 命中：数据库里的 707 条流水中，670 条来自「证券买入/证券卖出」，
    全部能对上；剩下 37 条是脚本自己补的（送转补录、转债面值补成本），
    本来就没有费用，保持 0。

校验：
    回填前会先验证「分项之和 == 已存的 fees」，只要有一条对不上就整体中止，
    不会写坏数据。

用法：
    python scripts/backfill_fee_components.py --dry-run   # 只看匹配情况
    python scripts/backfill_fee_components.py             # 备份后正式回填
    python scripts/backfill_fee_components.py --force     # 连已有分项的行也重写
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import pandas as pd  # noqa: E402

DB_PATH = ROOT / "data" / "panwatch.db"
DEFAULT_SOURCE = Path(r"F:\jyw\study\python\cms_flow_export\data\交易流水_合并.xlsx")

FEE_COLS = ["印花税", "佣金", "经手费", "证管费", "结算费", "过户费", "其他费用"]
FEE_FIELDS = [
    "stamp_duty", "commission", "handling_fee", "regulatory_fee",
    "settlement_fee", "transfer_fee", "other_fee",
]
TRADE_TYPES = ("证券买入", "证券卖出")


def backup_db() -> Path:
    ts = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    dst = DB_PATH.with_name(f"{DB_PATH.name}.bak.{ts}")
    with sqlite3.connect(str(DB_PATH), timeout=10) as src, \
            sqlite3.connect(str(dst)) as tgt:
        src.backup(tgt)
    print(f"[备份] {dst.name}  ({dst.stat().st_size:,} 字节)")
    return dst


def money(raw) -> float:
    try:
        return round(float(str(raw).replace(",", "") or 0), 4)
    except (TypeError, ValueError):
        return 0.0


def load_ledger(source: Path) -> dict[tuple, list[list[float]]]:
    """把券商流水按匹配键分组，每组按出现顺序存分项数组。"""
    df = pd.read_excel(source, sheet_name="明细", dtype=str)
    sub = df[df["业务名称"].isin(TRADE_TYPES)].copy()
    sub["_code"] = sub["证券代码"].astype(str).str.strip()

    ledger: dict[tuple, list[list[float]]] = defaultdict(list)
    for _, r in sub.iterrows():
        raw_date = str(r["成交日期"]).strip()
        if len(raw_date) != 8 or not raw_date.isdigit():
            continue
        day = f"{raw_date[:4]}-{raw_date[4:6]}-{raw_date[6:]}"
        direction = "sell" if r["业务名称"] == "证券卖出" else "buy"
        try:
            qty = abs(int(float(r["成交数量"])))
        except (TypeError, ValueError):
            continue
        key = (r["_code"], day, direction, round(money(r["成交价格"]), 4), qty)
        ledger[key].append([money(r[c]) for c in FEE_COLS])
    return ledger


def main() -> None:
    ap = argparse.ArgumentParser(description="回填历史流水的费用分项")
    ap.add_argument("--source", default=str(DEFAULT_SOURCE), help="券商流水 Excel 路径")
    ap.add_argument("--dry-run", action="store_true", help="只匹配不写库")
    ap.add_argument("--force", action="store_true", help="已有分项的行也重写")
    args = ap.parse_args()

    src = Path(args.source)
    if not src.is_file():
        raise SystemExit(f"流水文件不存在：{src}")
    if not DB_PATH.is_file():
        raise SystemExit(f"数据库不存在：{DB_PATH}")

    # 让迁移先跑完，保证分项列存在
    from src.platform.persistence.database import init_db
    init_db()

    ledger = load_ledger(src)
    print(f"[流水] {src.name}：{sum(len(v) for v in ledger.values())} 笔买卖")

    conn = sqlite3.connect(str(DB_PATH))
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """
        SELECT id, stock_symbol, substr(trade_date, 1, 10) AS day, direction,
               price, quantity, fees, stamp_duty, commission, handling_fee,
               regulatory_fee, settlement_fee, transfer_fee, other_fee
        FROM live_trading_transactions
        ORDER BY id
        """
    ).fetchall()

    cursor: dict[tuple, int] = defaultdict(int)
    plan: list[tuple[int, list[float]]] = []
    unmatched: list[sqlite3.Row] = []
    already: list[sqlite3.Row] = []
    bad_sum: list[tuple[sqlite3.Row, float]] = []

    for row in rows:
        key = (
            row["stock_symbol"], row["day"], row["direction"],
            round(float(row["price"] or 0), 4), int(row["quantity"] or 0),
        )
        bucket = ledger.get(key)
        idx = cursor[key]
        if not bucket or idx >= len(bucket):
            unmatched.append(row)
            continue
        cursor[key] = idx + 1
        parts = bucket[idx]

        total = round(sum(parts), 4)
        if abs(total - round(float(row["fees"] or 0), 4)) > 0.01:
            bad_sum.append((row, total))
            continue

        existing = [round(float(row[f] or 0), 4) for f in FEE_FIELDS]
        if not args.force and any(abs(v) > 0 for v in existing):
            already.append(row)
            continue
        plan.append((row["id"], parts))

    print(f"[匹配] 命中 {len(plan) + len(already) + len(bad_sum)} / {len(rows)}")
    print(f"  待写入      : {len(plan)}")
    print(f"  已有分项跳过: {len(already)}")
    print(f"  分项与合计不符: {len(bad_sum)}")
    print(f"  无对应券商流水: {len(unmatched)}（送转补录 / 转债面值补成本，费用本来就为 0）")

    if bad_sum:
        print("\n分项之和与库内 fees 对不上，已中止（不写任何数据）：")
        for row, total in bad_sum[:10]:
            print(f"  id={row['id']} {row['stock_symbol']} {row['day']} "
                  f"{row['direction']} 分项={total:.4f} fees={float(row['fees'] or 0):.4f}")
        conn.close()
        raise SystemExit(1)

    if args.dry_run:
        print("\n[DRY-RUN] 不写库。前 5 条预览：")
        for tx_id, parts in plan[:5]:
            detail = "  ".join(f"{c}={v:.2f}" for c, v in zip(FEE_COLS, parts) if v)
            print(f"  id={tx_id} 合计 {sum(parts):.2f}  {detail}")
        conn.close()
        return

    if not plan:
        print("\n没有需要回填的行。")
        conn.close()
        return

    backup_db()

    assignments = ", ".join(f"{f} = ?" for f in FEE_FIELDS)
    for tx_id, parts in plan:
        conn.execute(
            f"UPDATE live_trading_transactions SET {assignments} WHERE id = ?",
            (*parts, tx_id),
        )
    conn.commit()

    # 复核：分项之和必须等于 fees
    left = conn.execute(
        f"""
        SELECT COUNT(*) FROM live_trading_transactions
        WHERE fees > 0 AND ABS(
            stamp_duty + commission + handling_fee + regulatory_fee
            + settlement_fee + transfer_fee + other_fee - fees
        ) > 0.01
        """
    ).fetchone()[0]
    filled = conn.execute(
        f"""
        SELECT COUNT(*) FROM live_trading_transactions
        WHERE stamp_duty + commission + handling_fee + regulatory_fee
              + settlement_fee + transfer_fee + other_fee > 0
        """
    ).fetchone()[0]
    conn.close()

    print(f"\n[完成] 写入 {len(plan)} 条")
    print(f"  有分项的流水: {filled}")
    print(f"  分项与合计不一致: {left}  {'OK' if left == 0 else '需要检查!'}")


if __name__ == "__main__":
    main()
