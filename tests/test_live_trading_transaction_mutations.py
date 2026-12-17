"""实操盘明细流水：分页/过滤、删除、买卖方向翻转的回归测试。

覆盖用户“记错了一笔想删除/改方向”的核心场景，以及两条硬约束：
  1) 删除/改方向只重算本股票，绝不触发全量重算，其它股票数据零影响；
  2) 删掉某股票最后一笔流水不再因 rebuild 的“无流水”校验报错。
"""

from __future__ import annotations

from datetime import datetime

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.platform.persistence.database import Base
from src.platform.persistence.models import (
    Account,
    LiveTradingAccount,
    LiveTradingPosition,
    LiveTradingTrade,
    LiveTradingTransaction,
)
from src.modules.live_trading.api.live_trading import (
    delete_transaction,
    flip_transaction_direction,
    list_transactions,
)


@pytest.fixture
def db():
    """内存 SQLite：每个测试独立建表，不碰开发/线上数据库。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


def _account(db, name="主账户", cost_method="fifo"):
    acc = LiveTradingAccount(name=name, initial_capital=100000.0, cost_method=cost_method)
    db.add(acc)
    db.flush()
    return acc


def _linked_portfolio(db, live_account):
    """实操盘账户关联的持仓页账户，供 sync_positions_to_portfolio 使用。"""
    acc = Account(name=live_account.name, live_trading_account_id=live_account.id)
    db.add(acc)
    db.flush()
    return acc


def _tx(db, account_id, symbol, direction, price, qty, *, when=None, name=""):
    tx = LiveTradingTransaction(
        account_id=account_id,
        stock_symbol=symbol,
        stock_market="CN",
        stock_name=name or symbol,
        trade_date=when or datetime(2026, 1, 5, 10, 0, 0),
        direction=direction,
        price=price,
        quantity=qty,
        amount=round(price * qty, 4),
        fees=1.0,
        source="manual",
        import_batch="manual",
    )
    db.add(tx)
    db.flush()
    return tx


def test_list_transactions_pagination_and_symbol_filter(db):
    """按股票过滤 + 分页：total 为过滤后总数，只返回当前页，明细按时间倒序。"""
    acc = _account(db)
    _tx(db, acc.id, "600519", "buy", 10, 100, when=datetime(2026, 1, 1))
    _tx(db, acc.id, "600519", "sell", 12, 100, when=datetime(2026, 1, 2))
    _tx(db, acc.id, "000001", "buy", 20, 200, when=datetime(2026, 1, 3))
    db.commit()

    page1 = list_transactions(account_id=acc.id, limit=2, offset=0, db=db)
    page2 = list_transactions(account_id=acc.id, limit=2, offset=2, db=db)
    assert page1["total"] == 3
    assert len(page1["transactions"]) == 2
    assert len(page2["transactions"]) == 1
    # 时间倒序：最近的一笔（000001 / 1-3）在第一页最前，最早的一笔在最后一页
    assert [t["stock_symbol"] for t in page1["transactions"]] == ["000001", "600519"]
    assert page2["transactions"][0]["stock_symbol"] == "600519"
    assert page1["limit"] == 2 and page1["offset"] == 0

    filtered = list_transactions(account_id=acc.id, symbol="000001", db=db)
    assert filtered["total"] == 1
    assert filtered["transactions"][0]["direction"] == "buy"

    # 前端「交易档案」统计平仓次数时用 limit=100000 请求全量，
    # 后端不能把上限卡在 200 导致统计漏数据
    full = list_transactions(account_id=acc.id, limit=100000, db=db)
    assert full["limit"] == 100000
    assert len(full["transactions"]) == 3


def test_delete_transaction_rebuilds_only_that_symbol(db):
    """删除一笔流水后只重算该股票，另一只股票的持仓与交易完全不变。"""
    acc = _account(db)
    _linked_portfolio(db, acc)
    # 600519：买入 100@10，卖出 100@12 → 一条平仓交易
    buy = _tx(db, acc.id, "600519", "buy", 10, 100)
    _tx(db, acc.id, "600519", "sell", 12, 100, when=datetime(2026, 1, 2))
    # 000001：只买入 200@20 → 一条 open 持仓
    _tx(db, acc.id, "000001", "buy", 20, 200, when=datetime(2026, 1, 3))
    db.commit()

    # 先按全量重算生成基线结果
    from src.modules.live_trading.importer import TradeImporter

    TradeImporter(db, acc.id).rebuild()
    other_pos_before = [
        (p.stock_symbol, p.quantity, p.cost_price)
        for p in db.query(LiveTradingPosition).filter(
            LiveTradingPosition.stock_symbol == "000001"
        ).all()
    ]
    other_trades_before = db.query(LiveTradingTrade).filter(
        LiveTradingTrade.stock_symbol == "000001"
    ).count()
    assert len(other_pos_before) == 1 and other_trades_before == 0

    # 删掉 600519 的买入 → 卖出成孤儿单被跳过，600519 不应再有交易/持仓
    res = delete_transaction(buy.id, db)
    assert res["ok"] is True
    assert db.query(LiveTradingTransaction).filter_by(id=buy.id).first() is None
    assert db.query(LiveTradingTrade).filter_by(stock_symbol="600519").count() == 0
    assert db.query(LiveTradingPosition).filter_by(stock_symbol="600519").count() == 0

    other_pos_after = [
        (p.stock_symbol, p.quantity, p.cost_price)
        for p in db.query(LiveTradingPosition).filter(
            LiveTradingPosition.stock_symbol == "000001"
        ).all()
    ]
    assert other_pos_after == other_pos_before
    assert db.query(LiveTradingTrade).filter_by(stock_symbol="000001").count() == 0


def test_delete_last_transaction_of_symbol_clears_only_that_symbol(db):
    """删掉某股票最后一笔：走 allow_empty_symbol 单票路径，不报错、不碰其它股票。"""
    acc = _account(db)
    _linked_portfolio(db, acc)
    only = _tx(db, acc.id, "600519", "buy", 10, 100)
    other = _tx(db, acc.id, "000001", "buy", 20, 200, when=datetime(2026, 1, 3))
    db.commit()

    from src.modules.live_trading.importer import TradeImporter

    TradeImporter(db, acc.id).rebuild()
    assert db.query(LiveTradingPosition).filter_by(stock_symbol="600519").count() == 1

    res = delete_transaction(only.id, db)
    assert res["ok"] is True
    assert db.query(LiveTradingPosition).filter_by(stock_symbol="600519").count() == 0
    assert db.query(LiveTradingTrade).filter_by(stock_symbol="600519").count() == 0
    # 另一只股票原样保留
    assert db.query(LiveTradingPosition).filter_by(stock_symbol="000001").count() == 1
    assert db.get(LiveTradingTransaction, other.id) is not None


def test_flip_direction_rebuilds_only_that_symbol(db):
    """买↔卖翻转：价格/数量/费用不变，amount 按新方向重算，只重算本股票。"""
    acc = _account(db)
    _linked_portfolio(db, acc)
    buy = _tx(db, acc.id, "600519", "buy", 10, 100)
    other = _tx(db, acc.id, "000001", "buy", 20, 200, when=datetime(2026, 1, 3))
    db.commit()

    # 先生成基线：600519 与 000001 各有一条 open 持仓
    from src.modules.live_trading.importer import TradeImporter

    TradeImporter(db, acc.id).rebuild()
    other_pos_before = [
        (p.stock_symbol, p.quantity, p.cost_price)
        for p in db.query(LiveTradingPosition).filter_by(stock_symbol="000001").all()
    ]
    assert len(other_pos_before) == 1

    res = flip_transaction_direction(buy.id, db)
    assert res["ok"] is True
    flipped = db.get(LiveTradingTransaction, buy.id)
    assert flipped.direction == "sell"
    # 卖出净额 = 10 × 100 - 费用 1 = 999
    assert flipped.price == 10 and flipped.quantity == 100 and flipped.amount == 999.0
    # 翻成卖出但无买入可配 → 孤儿卖单跳过，600519 无持仓无交易
    assert db.query(LiveTradingPosition).filter_by(stock_symbol="600519").count() == 0
    assert db.query(LiveTradingTrade).filter_by(stock_symbol="600519").count() == 0
    # 另一只股票的持仓与流水不变
    other_pos_after = [
        (p.stock_symbol, p.quantity, p.cost_price)
        for p in db.query(LiveTradingPosition).filter_by(stock_symbol="000001").all()
    ]
    assert other_pos_after == other_pos_before
    assert db.get(LiveTradingTransaction, other.id).direction == "buy"


def test_rebuild_still_rejects_empty_symbol_by_default(db):
    """默认 rebuild 仍保留“无流水”防护，只有显式开关才放行。"""
    acc = _account(db)
    from src.modules.live_trading.importer import TradeImporter

    with pytest.raises(ValueError, match="没有 600519 的成交流水"):
        TradeImporter(db, acc.id).rebuild(symbol="600519")
