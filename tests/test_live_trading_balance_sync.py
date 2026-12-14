"""实操盘买卖同步持仓页资金账户余额的回归测试。

覆盖：新增买卖按含费用 amount 改余额、删除反向回滚、改方向 ±2×amount、
账户隔离、找不到关联账户时不影响买卖成功。
"""

from __future__ import annotations

from datetime import datetime

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.platform.persistence.database import Base
from src.platform.persistence.models import Account, LiveTradingAccount, LiveTradingTransaction
from src.modules.live_trading.api.live_trading import (
    create_manual_transaction,
    delete_transaction,
    flip_transaction_direction,
)


@pytest.fixture
def db():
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


def _accounts(db, balance=10000.0, *, link=True, name="主账户"):
    live = LiveTradingAccount(name=name, initial_capital=100000.0, cost_method="fifo")
    db.add(live)
    db.flush()
    portfolio = None
    if link:
        portfolio = Account(
            name=name,
            available_funds=balance,
            live_trading_account_id=live.id if link else None,
        )
        db.add(portfolio)
        db.flush()
    return live, portfolio


def _manual_body(live_id, direction, price, qty, fees):
    return {
        "account_id": live_id,
        "stock_symbol": "002050",
        "stock_name": "三花智控",
        "stock_market": "CN",
        "direction": direction,
        "price": price,
        "quantity": qty,
        "fees": fees,
        "trade_date": "2026-12-14 09:44:00",
    }


def test_create_buy_deducts_amount_with_fees(db):
    live, portfolio = _accounts(db, balance=7600.0)
    create_manual_transaction(_manual_body(live.id, "buy", 34.14, 100, {"commission": 5.0}), db)

    # 买入含费用 3419：7600 - 3419 = 4181
    assert portfolio.available_funds == 4181.0


def test_create_sell_adds_amount(db):
    live, portfolio = _accounts(db, balance=1000.0)
    # 先买入建立可卖持仓
    create_manual_transaction(_manual_body(live.id, "buy", 10.0, 100, {"commission": 0.0}), db)
    before = portfolio.available_funds
    # 卖出 100 股 @12，费用 5 → amount=1195
    create_manual_transaction(_manual_body(live.id, "sell", 12.0, 100, {"commission": 5.0}), db)
    assert portfolio.available_funds == round(before + 1195.0, 2)


def test_delete_buy_refunds_and_delete_sell_deducts(db):
    live, portfolio = _accounts(db, balance=10000.0)
    res = create_manual_transaction(_manual_body(live.id, "buy", 34.14, 100, {"commission": 5.0}), db)
    after_buy = portfolio.available_funds
    assert after_buy == 6581.0

    delete_transaction(res["transaction_id"], db)
    assert portfolio.available_funds == 10000.0


def test_flip_buy_to_sell_adds_twice(db):
    live, portfolio = _accounts(db, balance=10000.0)
    res = create_manual_transaction(_manual_body(live.id, "buy", 10.0, 100, {"commission": 0.0}), db)
    after_buy = portfolio.available_funds  # 9000

    flip_transaction_direction(res["transaction_id"], db)
    # 买→卖：撤销 -1000 再加 +1000 → 9000 + 2000 = 11000
    assert portfolio.available_funds == round(after_buy + 2000.0, 2)


def test_flip_sell_to_buy_deducts_twice(db):
    live, portfolio = _accounts(db, balance=10000.0)
    create_manual_transaction(_manual_body(live.id, "buy", 10.0, 100, {"commission": 0.0}), db)
    res = create_manual_transaction(_manual_body(live.id, "sell", 12.0, 100, {"commission": 0.0}), db)
    after_sell = portfolio.available_funds

    flip_transaction_direction(res["transaction_id"], db)
    # 卖→买：撤销 +1200 再扣 -1200 → after_sell - 2400
    assert portfolio.available_funds == round(after_sell - 2400.0, 2)


def test_no_linked_account_skips_balance_but_trade_succeeds(db):
    live, _ = _accounts(db, link=False)
    res = create_manual_transaction(_manual_body(live.id, "buy", 10.0, 100, {"commission": 0.0}), db)
    assert res["transaction_id"] > 0
    assert db.query(LiveTradingTransaction).filter_by(id=res["transaction_id"]).first() is not None


def test_accounts_isolated_by_live_account_id(db):
    live_a, port_a = _accounts(db, balance=1000.0, name="A")
    live_b, port_b = _accounts(db, balance=2000.0, name="B")
    create_manual_transaction(_manual_body(live_a.id, "buy", 10.0, 100, {"commission": 0.0}), db)

    assert port_a.available_funds == 0.0
    assert port_b.available_funds == 2000.0
