"""模拟盘平仓记录的后端分页上限回归测试。"""

from __future__ import annotations

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.modules.paper_trading.api.paper_trading import list_trades
from src.platform.persistence.database import Base
from src.platform.persistence.models import PaperTradingTrade


def test_list_trades_allows_page_size_1000():
    """平仓记录弹窗默认每页 1000 行，后端上限需与前端一致。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    try:
        session.add_all(
            PaperTradingTrade(
                stock_symbol=f"T{i:04d}",
                stock_market="CN",
                quantity=100,
                entry_price=10.0,
                exit_price=11.0,
            )
            for i in range(1001)
        )
        session.commit()

        page = list_trades(limit=1000, offset=0, db=session)
        assert page["total"] == 1001
        assert len(page["items"]) == 1000
    finally:
        session.close()
        engine.dispose()
