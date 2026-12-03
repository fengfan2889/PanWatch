# -*- coding: utf-8 -*-
"""
把招商证券交易流水导入 PanWatch 实盘模块
==================================================

数据来源：cms_flow_export 导出的 `交易流水_合并.xlsx`（全量；去零版会漏掉红股入账等增股记录）
去向：PanWatch 的 live_trading_* 三张表

做的事：
    1. 备份数据库（sqlite backup API，保证拿到一致快照）
    2. 确保有一个实盘账户
    3. 从流水里挑出「证券买入 / 证券卖出」，转成导入器认识的格式
    4. 交给项目自带的 TradeImporter 做 FIFO 配对
       → 已平仓的写入 live_trading_trades + closed 持仓
       → 未平完的写入 open 持仓（当前持仓）
    5. 导入后做交叉校验，把结果打印出来

用法：
    python scripts/import_history.py                    # 正式导入
    python scripts/import_history.py --dry-run          # 只看不写
    python scripts/import_history.py --initial-capital 100000
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

# 让脚本能 import 到项目内的模块
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import pandas as pd  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402

from src.platform.persistence.models import (  # noqa: E402
    LiveTradingAccount,
    LiveTradingPosition,
    LiveTradingTrade,
)
from src.modules.live_trading.importer import TradeImporter  # noqa: E402

DB_PATH = ROOT / "data" / "panwatch.db"
DEFAULT_SOURCE = Path(r"F:\jyw\study\python\cms_flow_export\data\交易流水_合并.xlsx")

# 真正形成持仓的"买入"类业务。
# 注意：不能只看「证券买入」——打新中签、送股、配股都不走买入通道，
# 但它们实实在在增加了持股。漏掉它们会有两个后果：
#   1) 持仓数量偏少（如中金岭南少了 300 股红股）
#   2) 卖出时找不到成本，这笔盈亏直接被丢掉（N长联卖出 5.2 万却没有成本）
BUY_TYPES = ("证券买入", "市值申购中签", "新股入账", "红股入账", "配股入账")
SELL_TYPES = ("证券卖出",)

# 手续费由这几项加总（只有真正的买卖才有）
FEE_COLS = ["印花税", "佣金", "经手费", "证管费", "结算费", "过户费", "其他费用"]

# 可转债面值：没有中签记录、只在上市后卖出的转债，按面值推算成本
CB_FACE_VALUE = 100.0

# 券商资金流水里"漏记"的送转股。
#
# 背景：送股/转增通常会有「红股入账」记录（本账户 600010/603077/000060/002117
# 都有），但下面这两只没有，导致"卖出量 > 买入量"：
#   600626 申达股份：2010年报 10送2转3（2011-06-03 除权），100 股 → 150 股
#   000506 中润投资：2012年报 10送2  （2013-05-17 除权），300 股 → 360 股
#
# 这两条都经过官方分红方案 + 股息反推持股数双重核对，不是猜的：
#   600626：2011-06-09 股息 6.00 元 ÷ 0.06 元/股 = 100 股，卖出 150 股 → 差 50
#   000506：2013-05-16 股息 11.25 ÷ 0.0375（10派0.5扣25%税）= 300 股，
#           2014-08-21 股息 8.55 ÷ 0.02375（10派0.25扣5%税）= 360 股 → 送 60 股
#
# 格式：(代码, 名称, 除权日, 每10股送转股数)
# 送转股按除权日的实际持股数计算，成本为 0（和「红股入账」口径一致）。
CORPORATE_ACTIONS = [
    ("600626", "申达股份", "2011-06-03", 5.0),   # 10送2 + 转增3
    ("000506", "中润投资", "2013-05-17", 2.0),   # 10送2
]


def is_real_code(code: str) -> bool:
    """
    区分真实证券代码和"申购配号"。

    申购配号长得像 070723 / 370059 / 733388 / 754185 / 783006，
    这些是打新时的配号，不是持仓。它们的"中签"和"卖出"会成对出现，
    一起剔掉不影响结果；留在库里则会凭空多出一堆假持仓。
    """
    c = str(code)
    if len(c) != 6 or not c.isdigit():
        return False
    # 股票：沪市 60x/68x，深市 00x/30x，北交所 43/83/87/88
    if c[:3] in {"600", "601", "603", "605", "688", "689",
                 "000", "001", "002", "003", "300", "301"}:
        return True
    if c[:2] in {"43", "83", "87", "88"}:
        return True
    # 可转债：110/111/113/118/123/127/128
    if c[:2] in {"11", "12"}:
        return True
    return False


def is_convertible_bond(code: str) -> bool:
    c = str(code)
    return len(c) == 6 and c.isdigit() and c[:2] in {"11", "12"}


# ============================================================
# 备份
# ============================================================

def backup_db() -> Path:
    """
    用 sqlite 的 backup API 做备份（比直接复制文件可靠：
    能拿到包含 WAL 已提交内容的一致快照）。
    命名沿用项目自身约定：panwatch.db.bak.<时间戳>
    """
    if not DB_PATH.exists():
        raise SystemExit(f"数据库不存在：{DB_PATH}")

    ts = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    dst = DB_PATH.with_name(f"{DB_PATH.name}.bak.{ts}")
    with sqlite3.connect(str(DB_PATH), timeout=10) as src, \
            sqlite3.connect(str(dst)) as tgt:
        src.backup(tgt)
    size = dst.stat().st_size
    print(f"[备份] {dst.name}  ({size:,} 字节)")
    return dst


# ============================================================
# 数据准备
# ============================================================

def load_trades(source: Path) -> list[dict]:
    """
    从流水 Excel 里抽出所有"形成持仓"的记录，转成导入器认识的字段名。

    买入侧不只「证券买入」，还包括中签/送股/配股；卖出侧只有「证券卖出」。
    """
    df = pd.read_excel(source, sheet_name="明细", dtype=str)

    for c in ["成交价格", "成交数量", "发生金额", "流水号"] + FEE_COLS:
        if c in df.columns:
            df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0)

    df = df[df["业务名称"].isin(BUY_TYPES + SELL_TYPES)].copy()
    df["_code"] = df["证券代码"].astype(str).str.strip()
    df = df[df["_code"].map(is_real_code)]

    # 按 日期+流水号+业务名称 排序。导出里没有具体成交时间，只能精确到日；
    # 同日多笔靠这个顺序还原，导入器排序是稳定的，会保持这个顺序。
    df = df.sort_values(["成交日期", "流水号", "业务名称"], kind="mergesort")

    records = []
    for _, r in df.iterrows():
        qty = abs(int(r["成交数量"]))
        if qty <= 0:
            continue
        is_trade = r["业务名称"] in ("证券买入", "证券卖出")
        # 分项一并带过去：导入器按中文列名识别，落库后流水详情能逐项展示
        fee_parts = {
            c: (round(float(r[c] or 0), 4) if is_trade else 0.0) for c in FEE_COLS
        }
        fees = float(sum(fee_parts.values()))

        price = round(float(r["成交价格"]), 4)
        # 转债的"新股入账/配股入账"价格是 0，按面值 100 补，否则成本为 0、盈亏会被高估
        if price == 0 and is_convertible_bond(r["_code"]):
            price = CB_FACE_VALUE

        records.append({
            "日期": f"{r['成交日期'][:4]}-{r['成交日期'][4:6]}-{r['成交日期'][6:]}",
            "证券代码": r["_code"],
            "证券名称": str(r["证券名称"]).strip(),
            "交易方向": "卖出" if r["业务名称"] in SELL_TYPES else "买入",
            "成交价格": price,
            "成交数量": qty,
            "成交金额": round(abs(float(r["发生金额"])), 2),
            "手续费": round(fees, 4),
            **fee_parts,
            # 流水号要补零成定长，否则按字符串排序 "100" 会排在 "26" 前面，
            # 同一天的成交顺序就乱了，FIFO 配对跟着错
            "_流水号": f"{int(float(r['流水号'] or 0)):012d}",
            "_来源": r["业务名称"],
        })

    return _apply_corporate_actions(_fill_bond_cost(records))


def _apply_corporate_actions(records: list[dict]) -> list[dict]:
    """
    补录券商漏记的送转股。

    按除权日当天的实际持股数算送转数量（每10股送X股），成本记 0，
    和「红股入账」的口径一致——送来的股份本来就没有成本。
    """
    added = []
    for code, name, ex_date, per10 in CORPORATE_ACTIONS:
        held = sum(
            r["成交数量"] if r["交易方向"] == "买入" else -r["成交数量"]
            for r in records
            if r["证券代码"] == code and r["日期"] < ex_date
        )
        if held <= 0:
            print(f"  [送转补录] {code} {name} 除权日 {ex_date} 前无持股，跳过")
            continue
        qty = int(round(held * per10 / 10))
        if qty <= 0:
            continue
        added.append({
            "日期": ex_date,
            "证券代码": code,
            "证券名称": name,
            "交易方向": "买入",
            "成交价格": 0.0,
            "成交数量": qty,
            "成交金额": 0.0,
            "手续费": 0.0,
            "_流水号": "000000000000",
            "_来源": "送转补录",
        })
        print(f"  [送转补录] {code} {name} {ex_date} 持有 {held} 股 × 每10股送{per10:g}股 → +{qty} 股")

    if added:
        records = records + added
        records.sort(key=lambda x: (x["日期"], x["_流水号"]))
    return records


def _fill_bond_cost(records: list[dict]) -> list[dict]:
    """
    给"只有卖出、没有买入"的可转债补一条成本记录（按面值 100 元/张）。

    这类转债是打新中的，中签记录在配号名下（已被剔除），
    不补的话卖出找不到成本，盈亏会被整笔丢掉。
    """
    from collections import defaultdict

    holding: dict[str, list] = defaultdict(list)
    injected = []

    for r in records:
        code = r["证券代码"]
        if r["交易方向"] == "买入":
            holding[code].append([r["成交数量"], r["成交价格"]])
        else:
            need = r["成交数量"]
            while need > 0 and holding[code]:
                take = min(need, holding[code][0][0])
                holding[code][0][0] -= take
                need -= take
                if holding[code][0][0] == 0:
                    holding[code].pop(0)
            if need > 0 and is_convertible_bond(code):
                injected.append({
                    "日期": r["日期"],
                    "证券代码": code,
                    "证券名称": r["证券名称"],
                    "交易方向": "买入",
                    "成交价格": CB_FACE_VALUE,
                    "成交数量": need,
                    "成交金额": round(need * CB_FACE_VALUE, 2),
                    "手续费": 0.0,
                    "_流水号": "000000000000",   # 排到当天最前
                    "_来源": "转债面值补成本",
                })
                holding[code].append([need, CB_FACE_VALUE])
                need = 0

    if injected:
        records = records + injected
        records.sort(key=lambda x: (x["日期"], x["_流水号"]))
    return records


def ensure_account(db, name: str, broker: str, initial_capital: float) -> LiveTradingAccount:
    """没有实盘账户就建一个；已有就复用第一个。"""
    acc = db.query(LiveTradingAccount).order_by(LiveTradingAccount.id).first()
    if acc:
        print(f"[账户] 复用已有账户 #{acc.id} {acc.name}")
        return acc

    acc = LiveTradingAccount(
        name=name,
        broker=broker,
        initial_capital=initial_capital,
        enabled=True,
        notes="由历史交易流水导入生成",
    )
    db.add(acc)
    db.commit()
    print(f"[账户] 新建账户 #{acc.id} {acc.name}（初始资金 {initial_capital:,.2f}）")
    return acc


# ============================================================
# 成本价修正
# ============================================================

def moving_weighted_cost(rows: list[dict]) -> float:
    """
    移动加权平均成本（A股券商通用口径）。

    规则：
      买入 → 成本总额 += 成交金额 + 手续费，数量 += 买入量，均价 = 成本总额 / 数量
      卖出 → 数量 -= 卖出量，成本总额按"卖出前的均价"等比减少，均价不变

    注意：importer 自带的 _build_open_positions 用的是"所有买入的简单均价"，
    把已经卖掉的那部分也摊进去了，持仓成本会算错（工业富联能差 14 元/股）。
    """
    qty = 0
    cost = 0.0
    for r in rows:
        if r["交易方向"] == "买入":
            cost += r["成交价格"] * r["成交数量"] + r["手续费"]
            qty += r["成交数量"]
        else:
            if qty <= 0:
                continue
            avg = cost / qty
            qty -= r["成交数量"]
            cost = avg * qty if qty > 0 else 0.0
    return round(cost / qty, 4) if qty > 0 else 0.0


def fix_open_costs(db, account_id: int, records: list[dict]) -> None:
    """把当前持仓的成本价改成移动加权平均。"""
    by_symbol: dict[str, list] = {}
    for r in records:
        by_symbol.setdefault(r["证券代码"], []).append(r)

    fixed = 0
    for p in db.query(LiveTradingPosition).filter(
            LiveTradingPosition.account_id == account_id,
            LiveTradingPosition.status == "open").all():
        rows = by_symbol.get(p.stock_symbol)
        if not rows:
            continue
        cost = moving_weighted_cost(rows)
        if cost <= 0:
            continue
        if abs((p.avg_cost or 0) - cost) > 0.005:
            p.cost_price = cost
            p.avg_cost = cost
            p.highest_price = cost
            fixed += 1
    db.commit()
    print(f"[成本] 已按移动加权平均修正 {fixed} 只持仓的成本价")


# ============================================================
# 校验
# ============================================================

def verify(db, account_id: int, records: list[dict]) -> None:
    """导入后交叉校验：数据库结果 vs 源数据"""
    print("\n" + "=" * 72)
    print("导入结果校验")
    print("=" * 72)

    trades = db.query(LiveTradingTrade).filter(
        LiveTradingTrade.account_id == account_id).all()
    opens = db.query(LiveTradingPosition).filter(
        LiveTradingPosition.account_id == account_id,
        LiveTradingPosition.status == "open").all()
    closed = db.query(LiveTradingPosition).filter(
        LiveTradingPosition.account_id == account_id,
        LiveTradingPosition.status == "closed").all()

    print(f"已平仓交易 {len(trades)} 笔 / 平仓持仓 {len(closed)} 条 / 当前持仓 {len(opens)} 只")

    # --- 逐只股票核对净持仓 ---
    src: dict[str, list] = {}
    for r in records:
        src.setdefault(r["证券代码"], []).append(r)

    db_qty = {p.stock_symbol: p.quantity for p in opens}
    print(f"\n{'代码':<8}{'名称':<10}{'买入':>8}{'卖出':>8}{'净持仓':>8}{'库内':>8}  校验")
    print("-" * 72)
    bad = 0
    for code, rows in sorted(src.items()):
        buy = sum(r["成交数量"] for r in rows if r["交易方向"] == "买入")
        sell = sum(r["成交数量"] for r in rows if r["交易方向"] == "卖出")
        net = buy - sell
        got = db_qty.get(code, 0)
        ok = (net == got) if net > 0 else (got == 0)
        if not ok:
            bad += 1
        name = rows[0]["证券名称"]
        print(f"{code:<8}{name:<10}{buy:>8}{sell:>8}{net:>8}{got:>8}  {'OK' if ok else '不一致!'}")

    print("-" * 72)
    print(f"净持仓核对：{'全部一致' if bad == 0 else f'{bad} 只不一致'}")

    # --- 盈亏合计 ---
    total_pnl = sum(t.pnl for t in trades)
    wins = sum(1 for t in trades if t.pnl > 0)
    print(f"\n已实现盈亏合计 {total_pnl:,.2f} 元，盈利 {wins} 笔 / 亏损 {len(trades) - wins} 笔")

    # --- 成本价口径对比 ---
    print("\n持仓成本价（三种口径对照）：")
    print(f"{'代码':<8}{'名称':<10}{'数量':>7}{'库内成本价':>15}{'移动加权平均':>14}{'FIFO剩余':>12}")
    print("-" * 72)
    for code, rows in sorted(src.items()):
        net = sum(r["成交数量"] if r["交易方向"] == "买入" else -r["成交数量"] for r in rows)
        if net <= 0:
            continue
        # FIFO 剩余成本
        queue = []
        for r in rows:
            if r["交易方向"] == "买入":
                queue.append([r["成交数量"], r["成交价格"]])
            else:
                need = r["成交数量"]
                while need > 0 and queue:
                    take = min(need, queue[0][0])
                    queue[0][0] -= take
                    need -= take
                    if queue[0][0] == 0:
                        queue.pop(0)
        left = sum(q for q, _ in queue)
        fifo_cost = sum(q * p for q, p in queue) / left if left else 0
        mwc = moving_weighted_cost(rows)
        p = next((x for x in opens if x.stock_symbol == code), None)
        db_cost = p.avg_cost if p else 0
        print(f"{code:<8}{rows[0]['证券名称']:<10}{net:>7}{db_cost:>15.4f}"
              f"{mwc:>14.4f}{fifo_cost:>12.4f}")


# ============================================================
# 主流程
# ============================================================

def main():
    ap = argparse.ArgumentParser(description="导入招商证券历史交易到 PanWatch")
    ap.add_argument("--source", default=str(DEFAULT_SOURCE), help="流水 Excel 路径")
    ap.add_argument("--account-name", default="招商证券", help="实盘账户名")
    ap.add_argument("--broker", default="招商证券", help="券商")
    ap.add_argument("--initial-capital", type=float, default=0.0, help="初始资金")
    ap.add_argument("--dry-run", action="store_true", help="只解析不写库")
    ap.add_argument("--replace", action="store_true",
                    help="清空该账户已有的交易/持仓/原始流水后重新导入")
    ap.add_argument("--fix-cost", action="store_true",
                    help="只修正已有持仓的成本价（按移动加权平均），不重新导入")
    args = ap.parse_args()

    src = Path(args.source)
    if not src.exists():
        raise SystemExit(f"流水文件不存在：{src}")

    print("=" * 72)
    print("招商证券历史交易导入 PanWatch")
    print("=" * 72)
    print(f"数据源：{src}")

    records = load_trades(src)
    buys = sum(1 for r in records if r["交易方向"] == "买入")
    sells = len(records) - buys
    print(f"解析到买卖记录 {len(records)} 条（买入 {buys} / 卖出 {sells}）")
    if not records:
        raise SystemExit("没有可导入的买卖记录")

    d0, d1 = records[0]["日期"], records[-1]["日期"]
    print(f"日期范围：{d0} ~ {d1}")

    if args.dry_run:
        print("\n[DRY-RUN] 不写数据库，前 5 条预览：")
        for r in records[:5]:
            print("  ", r)
        return

    # --- 只修成本价，不重新导入 ---
    if args.fix_cost:
        engine = create_engine(f"sqlite:///{DB_PATH.as_posix()}")
        db = sessionmaker(bind=engine)()
        try:
            acc = db.query(LiveTradingAccount).order_by(LiveTradingAccount.id).first()
            if not acc:
                raise SystemExit("还没有实盘账户，先跑一次完整导入")
            print("[提示] 成本已由配对算法维护，这里改为按当前方式重算一遍")
            TradeImporter(db, acc.id).rebuild()
            verify(db, acc.id, records)
        finally:
            db.close()
        return

    # --- 备份 ---
    backup_db()

    # 建表 + 迁移（新增 live_trading_transactions 表、cost_method 列）
    from src.platform.persistence.database import init_db
    init_db()

    # --- 连库 ---
    engine = create_engine(f"sqlite:///{DB_PATH.as_posix()}")
    Session = sessionmaker(bind=engine)
    db = Session()

    try:
        acc = ensure_account(db, args.account_name, args.broker, args.initial_capital)

        # 防重复导入。加 --replace 可以清空重来。
        exists = (
            db.query(LiveTradingTrade).filter(LiveTradingTrade.account_id == acc.id).count()
            + db.query(LiveTradingPosition).filter(LiveTradingPosition.account_id == acc.id).count()
        )
        if exists and not args.replace:
            raise SystemExit(
                f"账户 #{acc.id} 已有 {exists} 条交易/持仓数据，为避免重复导入已中止。\n"
                "如需重来，请先恢复备份的数据库。"
            )

        # --- 交给项目自带的导入器（JSON 通道）---
        # 下划线开头的是内部辅助字段，不传给导入器
        payload_records = [{k: v for k, v in r.items() if not k.startswith("_")}
                           for r in records]
        payload = json.dumps(payload_records, ensure_ascii=False).encode("utf-8")
        importer = TradeImporter(db, acc.id)
        result = importer.import_records(payload, "history.json",
                                         mode="replace" if args.replace else "insert")
        db.commit()

        # 持仓成本由 matching.py 按剩余批次算，和已实现盈亏同一口径，
        # 这里不要再覆盖成移动加权平均，否则累计盈亏会对不上现金流

        print("\n[导入] 完成")
        print(f"  batch_id        : {result['batch_id']}")
        print(f"  解析条数        : {result['records_parsed']}")
        print(f"  成功导入        : {result['records_imported']}")
        print(f"  生成持仓        : {result['positions_created']}")
        print(f"  生成已平仓交易  : {result['trades_created']}")
        print(f"  已实现盈亏合计  : {result['total_pnl']:,.2f}")
        if result["errors"]:
            print(f"  异常行          : {len(result['errors'])}")
            for e in result["errors"][:5]:
                print("    ", e)

        verify(db, acc.id, records)
    finally:
        db.close()


if __name__ == "__main__":
    main()
