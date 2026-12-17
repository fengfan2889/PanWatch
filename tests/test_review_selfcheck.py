"""复盘写后自检测试。

覆盖 docs/stock-review-design-04-strategy.md §5.7 的五条写后自检：
窗口边界、日结果条数、末日收益、复算回撤、卖出笔数与胜率，
以及自检失败时只回滚该标的、旧结果保留并标 stale。

Example:
    python -m pytest tests/test_review_selfcheck.py -v
"""

# region imports
from __future__ import annotations

import struct
from datetime import datetime

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, update
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from src.modules.review import api_extra
from src.modules.review.api import router
from src.modules.review.parsers.day import DayBar
from src.modules.review.services.compute_service import (
    ReviewSelfCheckError,
    backtest_sequence,
    persist_sequences,
    verify_persisted_stock,
)
from src.modules.review.strategies.engine import (
    STOP_MODES,
    STRATEGY_CODES,
    apply_qfq,
    compute_signals,
)
from src.platform.persistence.database import Base, get_db
from src.platform.persistence.migrations import run_versioned_migrations
from src.platform.persistence.models import (
    ReviewRun,
    ReviewStrategyResult,
    ReviewStrategySummary,
    ReviewStrategyTrade,
)
# endregion


def _engine():
    """构造内存库，建表并跑迁移。"""
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    run_versioned_migrations(engine)
    return engine


def _oscillating_bars() -> list[DayBar]:
    """造一段有涨有跌的日线，确保多个策略产生买卖与止损交易。"""
    closes = [
        10.0, 10.2, 10.1, 9.8, 9.5, 9.9, 10.4, 10.8, 11.2, 11.0,
        10.6, 10.1, 9.7, 9.6, 10.0, 10.5, 11.0, 11.4, 11.1, 10.7,
        10.2, 9.9, 10.3, 10.8, 11.3, 11.6, 11.2, 10.9, 11.1, 11.5,
    ]
    return [
        DayBar(f"2026-01-{index + 1:02d}", close, close, close, close, 1e6, 100_000)
        for index, close in enumerate(closes)
    ]


def _seed_stock(session: Session, stock_key: str = "600000") -> ReviewRun:
    """写入一只票的 21 条序列并提交，返回 run。"""
    quotes = apply_qfq(_oscillating_bars(), [])
    signals = compute_signals(quotes, [1] * len(quotes))
    results = [
        backtest_sequence(
            quotes,
            signals[code],
            strategy_code=code,
            stop_mode=mode,
            stock_key=stock_key,
            stock_code=stock_key,
            market="sh",
            stock_type="stock",
            version="v1",
            scores=[1] * len(quotes),
        )
        for code in STRATEGY_CODES
        for mode in STOP_MODES
    ]
    run = ReviewRun(trigger_type="manual", status="running")
    session.add(run)
    session.flush()
    persist_sequences(session, run.id, (stock_key, stock_key, "sh", "stock"), results)
    session.commit()
    return run


def _client() -> tuple[TestClient, sessionmaker]:
    """构造挂载复盘路由的测试客户端。"""
    engine = _engine()
    factory = sessionmaker(bind=engine)
    app = FastAPI()
    app.include_router(router, prefix="/api/review")
    app.dependency_overrides[get_db] = lambda: factory()
    return TestClient(app), factory


def test_正常写入后五条写后自检全部通过():
    """真实回测写入 21 条序列（含买卖交易）后自检不报错。"""
    engine = _engine()
    with Session(engine) as session:
        _seed_stock(session)

        checked = verify_persisted_stock(session, "600000")

        assert checked == 21
        # 数据里确实存在卖出交易，五条检查中的笔数与胜率不是空跑。
        sells = session.scalar(
            select(func.count()).select_from(ReviewStrategyTrade).where(
                ReviewStrategyTrade.direction == "sell"
            )
        )
        assert sells and sells > 0


def test_日结果条数被改动时自检失败():
    """删掉一条日结果后，count(日结果) != trade_date_count 必须报错。"""
    engine = _engine()
    with Session(engine) as session:
        _seed_stock(session)
        summary = session.query(ReviewStrategySummary).first()
        session.execute(
            ReviewStrategyResult.__table__.delete().where(
                ReviewStrategyResult.id == session.scalar(
                    select(ReviewStrategyResult.id)
                    .where(ReviewStrategyResult.summary_id == summary.id)
                    .limit(1)
                )
            )
        )
        session.flush()

        try:
            verify_persisted_stock(session, "600000")
        except ReviewSelfCheckError as exc:
            assert "条数" in str(exc)
        else:
            raise AssertionError("日结果缺一条时应抛 ReviewSelfCheckError")


def test_末日收益与汇总不一致时自检失败():
    """篡改汇总收益率后，末日 strategy_pct 与汇总不再相等。"""
    engine = _engine()
    with Session(engine) as session:
        _seed_stock(session)
        summary = session.query(ReviewStrategySummary).first()
        summary.strategy_return_pct += 1.0
        session.flush()

        try:
            verify_persisted_stock(session, "600000")
        except ReviewSelfCheckError as exc:
            assert "strategy_pct" in str(exc)
        else:
            raise AssertionError("末日收益与汇总不一致时应抛 ReviewSelfCheckError")


def test_复算回撤与汇总不一致时自检失败():
    """改动中间日点制造更深回撤，复算回撤与 max_drawdown_pct 不再一致。"""
    engine = _engine()
    with Session(engine) as session:
        _seed_stock(session)
        summary = session.query(ReviewStrategySummary).first()
        middle = session.scalar(
            select(ReviewStrategyResult.trade_date)
            .where(ReviewStrategyResult.summary_id == summary.id)
            .order_by(ReviewStrategyResult.trade_date)
            .offset(10)
            .limit(1)
        )
        session.execute(
            update(ReviewStrategyResult)
            .where(
                ReviewStrategyResult.summary_id == summary.id,
                ReviewStrategyResult.trade_date == middle,
            )
            .values(strategy_pct=-50.0)
        )
        session.flush()

        try:
            verify_persisted_stock(session, "600000")
        except ReviewSelfCheckError as exc:
            assert "回撤" in str(exc)
        else:
            raise AssertionError("回撤不一致时应抛 ReviewSelfCheckError")


def test_胜率与卖出笔数不一致时自检失败():
    """篡改 win_rate 后 win_count/trade_count 与 win_rate 不再相等。"""
    engine = _engine()
    with Session(engine) as session:
        _seed_stock(session)
        summary = session.query(ReviewStrategySummary).first()
        summary.win_rate = summary.win_rate + 0.25
        session.flush()

        try:
            verify_persisted_stock(session, "600000")
        except ReviewSelfCheckError as exc:
            assert "win_rate" in str(exc)
        else:
            raise AssertionError("胜率不一致时应抛 ReviewSelfCheckError")


def test_自检失败只回滚该标的并保留旧结果(monkeypatch, tmp_path):
    """重算写入后自检不通过：该标的回滚并标 stale，其它标的与旧结果保留。"""
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    client, factory = _client()
    record = struct.Struct("<IIIIIfII")
    closes = [1000 + index for index in range(15)]

    # 先落两只票的日线（只落数据不计算）
    for code, prefix in (("600000", "sh"), ("000001", "sz")):
        raw = b"".join(
            record.pack(20260101 + index, close, close, close, close, 1e6, 1000, 0)
            for index, close in enumerate(closes)
        )
        client.post(
            "/api/review/imports",
            params={"trigger": "agent", "compute": "false"},
            files=[("files", (f"{prefix}{code}.day", raw, "application/octet-stream"))],
        )

    # 首次正常重算：两只票各 21 条汇总
    first = client.post(
        "/api/review/recompute", params={"scope": "all"}
    ).json()
    assert first["failedStockKeys"] == []
    assert first["resultCount"] == 42

    with factory() as snapshot:
        before = {
            (row.stock_key, row.strategy_code, row.stop_mode): (row.id, row.strategy_return_pct)
            for row in snapshot.query(ReviewStrategySummary).all()
        }
        point_counts = {
            row.id: snapshot.scalar(
                select(func.count()).select_from(ReviewStrategyResult).where(
                    ReviewStrategyResult.summary_id == row.id
                )
            )
            for row in snapshot.query(ReviewStrategySummary).all()
        }

    # 篡改写库结果：让 600000 的汇总收益与日结果末点不一致
    original = api_extra.persist_sequences

    def corrupt(session, run_id, stock, results, **kwargs):
        count = original(session, run_id, stock, results, **kwargs)
        if stock[0] == "600000":
            row = (
                session.query(ReviewStrategySummary)
                .filter(ReviewStrategySummary.stock_key == "600000")
                .first()
            )
            row.strategy_return_pct = 999.0
        return count

    monkeypatch.setattr(api_extra, "persist_sequences", corrupt)
    second = client.post(
        "/api/review/recompute", params={"scope": "all"}
    ).json()

    assert second["failedStockKeys"] == ["600000"]
    assert second["resultCount"] == 21

    with factory() as verify:
        rows = verify.query(ReviewStrategySummary).all()
        # 600000：旧结果保留（id 与收益未变），标 stale；没有留下脏写
        for key in ("600000",):
            for row in [item for item in rows if item.stock_key == key]:
                assert row.strategy_return_pct == before[(row.stock_key, row.strategy_code, row.stop_mode)][1]
                assert row.strategy_return_pct != 999.0
                assert row.data_quality == "stale"
                assert point_counts[row.id] == verify.scalar(
                    select(func.count()).select_from(ReviewStrategyResult).where(
                        ReviewStrategyResult.summary_id == row.id
                    )
                )
        # 000001：未受影响，正常重算成功且不是 stale
        other_rows = [item for item in rows if item.stock_key == "000001"]
        assert len(other_rows) == 21
        assert all(row.data_quality == "ok" for row in other_rows)
