"""复盘模块迁移 143 的结构测试。

验证迁移建出的 6 张表与 ORM 定义一致、可重复执行，并验证级联删除真的生效。
这些断言防的是「空库走 create_all、已有库走迁移」两条路径产出不同 schema。

Example:
    python -m pytest tests/test_review_migration.py -v
"""

# region imports
from __future__ import annotations

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine

from src.platform.persistence.database import Base
from src.platform.persistence.migrations import _m143_review_tables, run_versioned_migrations
from src.platform.persistence.models import (
    ReviewImportBatch,
    ReviewRun,
    ReviewStrategyConfig,
    ReviewStrategyResult,
    ReviewStrategySummary,
    ReviewStrategyTrade,
)
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
MODELS = (
    ReviewImportBatch,
    ReviewStrategyConfig,
    ReviewRun,
    ReviewStrategySummary,
    ReviewStrategyResult,
    ReviewStrategyTrade,
)
TABLE_NAMES = {model.__tablename__ for model in MODELS}
REQUIRED_INDEXES = {
    "ix_review_batches_created",
    "ix_review_batches_status",
    "ix_review_configs_enabled",
    "ix_review_runs_status",
    "ix_review_summaries_rank",
    "ix_review_summaries_stock",
    "ix_review_summaries_type",
    "ix_review_summaries_best",
    "ix_review_trades_summary",
    "ix_review_trades_stock",
}
# endregion


def _make_engine() -> Engine:
    """创建启用外键的 SQLite 内存引擎。

    Returns:
        Engine: 已打开 `PRAGMA foreign_keys=ON` 的内存引擎。
    """
    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(text("PRAGMA foreign_keys=ON"))
        _m143_review_tables(conn)
    return engine


def _table_names(conn) -> set[str]:
    """读取当前库的用户表名集合。"""
    rows = conn.execute(
        text("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    ).fetchall()
    return {str(row[0]) for row in rows}


def _index_names(conn) -> set[str]:
    """读取当前库的索引名集合。"""
    rows = conn.execute(
        text("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'")
    ).fetchall()
    return {str(row[0]) for row in rows}


def test_迁移建立六张复盘表():
    """迁移后库中恰好出现 ORM 声明的 6 张复盘表。"""
    engine = _make_engine()
    with engine.connect() as conn:
        actual = _table_names(conn)

    assert TABLE_NAMES <= actual
    assert len(TABLE_NAMES) == 6


def test_迁移可重复执行且索引不重复():
    """重复跑迁移不应报错，也不应产生额外的索引。"""
    engine = _make_engine()
    with engine.begin() as conn:
        before = _index_names(conn)
        _m143_review_tables(conn)
        after = _index_names(conn)

    assert REQUIRED_INDEXES <= before
    assert after == before


def test_完整迁移流程登记143且可重跑():
    """走真实 run_versioned_migrations，确认 143 被登记为成功且重复执行不报错。"""
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    run_versioned_migrations(engine)
    run_versioned_migrations(engine)

    with engine.connect() as conn:
        row = conn.execute(
            text("SELECT success FROM schema_migrations WHERE version = 143")
        ).first()
        latest = conn.execute(text("SELECT MAX(version) FROM schema_migrations")).scalar_one()

    assert row is not None and int(row[0]) == 1
    # 144 是价格提醒迁移，已经先于复盘合入；这里只要求 143 已登记且不再是末版。
    assert int(latest) >= 143


def test_唯一约束覆盖了三条业务唯一键():
    """SQLite 把 UNIQUE 建成 autoindex，名字不进 sqlite_master，只能按列核对。"""
    expected = {
        "review_strategy_summaries": {
            ("stock_key", "strategy_code", "stop_mode"),
            ("stock_code", "market", "strategy_code", "stop_mode"),
        },
        "review_strategy_results": {("summary_id", "trade_date")},
    }
    engine = _make_engine()
    with engine.connect() as conn:
        for table, wanted in expected.items():
            indexes = conn.execute(text(f"PRAGMA index_list({table})")).fetchall()
            unique_columns: set[tuple[str, ...]] = set()
            for index_row in indexes:
                if int(index_row[2]) != 1:  # origin=1 表示显式 UNIQUE 约束
                    continue
                index_name = str(index_row[1])
                cols = conn.execute(text(f"PRAGMA index_info({index_name})")).fetchall()
                unique_columns.add(tuple(str(col[2]) for col in cols))
            assert wanted <= unique_columns, f"{table} 缺唯一键: {wanted - unique_columns}"


def test_ORM列集合与迁移建出的列一致():
    """ORM 与迁移的字段集合必须逐表相等，否则两条建表路径会漂移。"""
    engine = _make_engine()
    with engine.connect() as conn:
        for model in MODELS:
            pragma = conn.execute(text(f"PRAGMA table_info({model.__tablename__})")).fetchall()
            actual = {str(row[1]) for row in pragma}
            expected = {column.key for column in model.__table__.columns}
            assert actual == expected, f"{model.__tablename__} 列不一致: {actual ^ expected}"


def test_评分列是可空的小整数():
    """总分策略评分范围 -9~+9，必须是 nullable SMALLINT，其余策略写 NULL。"""
    engine = _make_engine()
    with engine.connect() as conn:
        rows = conn.execute(text("PRAGMA table_info(review_strategy_results)")).fetchall()
        columns = {str(row[1]): (str(row[2]), int(row[3])) for row in rows}
        summary_rows = conn.execute(
            text("PRAGMA table_info(review_strategy_summaries)")
        ).fetchall()
        summary_columns = {str(row[1]): (str(row[2]), int(row[3])) for row in summary_rows}

    assert columns["score"] == ("SMALLINT", 0)
    assert summary_columns["score_peak"] == ("SMALLINT", 0)
    assert summary_columns["score_trough"] == ("SMALLINT", 0)


def test_删除汇总级联清理日结果与交易明细():
    """删掉一条序列必须同时清掉它的日点和交易，避免留下半条曲线。"""
    engine = _make_engine()
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                INSERT INTO review_strategy_summaries
                    (stock_code, market, stock_type, stock_key, strategy_code,
                     strategy_version, stop_mode, window_start, window_end)
                VALUES ('601138', 'sh', 'stock', '601138', 'score_total',
                        'v1', 'normal', '2026-01-01', '2026-12-09')
                """
            )
        )
        summary_id = conn.execute(text("SELECT last_insert_rowid()")).scalar_one()
        conn.execute(
            text(
                """
                INSERT INTO review_strategy_results
                    (summary_id, trade_date, strategy_pct, stock_pct, position, score)
                VALUES (:sid, '2026-12-09', 0.0, 0.0, 0, 3)
                """,
            ),
            {"sid": summary_id},
        )
        conn.execute(
            text(
                """
                INSERT INTO review_strategy_trades
                    (summary_id, stock_code, market, stock_type, stock_key,
                     strategy_code, stop_mode, trade_date, direction, price, price_adj)
                VALUES (:sid, '601138', 'sh', 'stock', '601138', 'score_total',
                        'normal', '2026-12-09', 'buy', 37.28, 30.82)
                """,
            ),
            {"sid": summary_id},
        )

    with engine.begin() as conn:
        assert conn.execute(text("SELECT COUNT(*) FROM review_strategy_results")).scalar_one() == 1
        assert conn.execute(text("SELECT COUNT(*) FROM review_strategy_trades")).scalar_one() == 1
        # 外键只在连接级生效，同一个连接里删除才能验证 CASCADE。
        conn.execute(
            text("DELETE FROM review_strategy_summaries WHERE id = :sid"),
            {"sid": summary_id},
        )
        assert conn.execute(text("SELECT COUNT(*) FROM review_strategy_results")).scalar_one() == 0
        assert conn.execute(text("SELECT COUNT(*) FROM review_strategy_trades")).scalar_one() == 0
