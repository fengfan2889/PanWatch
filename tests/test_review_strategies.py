"""策略引擎与总分策略测试。

覆盖前复权、信号、21 条序列、评分前后端一致性与落库。

Example:
    python -m pytest tests/test_review_strategies.py -v
"""

# region imports
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import Session

from src.modules.review.parsers.day import DayBar
from src.modules.review.parsers.gbbq import DividendEvent
from src.modules.review.services.compute_service import (
    backtest_sequence,
    pending_days,
    persist_sequences,
    window_anchor,
)
from src.modules.review.strategies.engine import (
    STOP_MODES,
    STRATEGY_CODES,
    Quote,
    Signal,
    apply_qfq,
    compute_signals,
)
from src.platform.analytics.kline_score import KlineScoreInput, build_kline_score
from src.platform.persistence.database import Base
from src.platform.persistence.migrations import run_versioned_migrations
from src.platform.persistence.models import (
    ReviewRun,
    ReviewStrategyResult,
    ReviewStrategySummary,
    ReviewStrategyTrade,
)
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
DATES = [f"2026-01-{day:02d}" for day in range(1, 21)]
# endregion


def _bars(closes: list[float]) -> list[DayBar]:
    """按收盘价序列构造日线。"""
    return [
        DayBar(DATES[index], close, close, close, close, 1e6, 100_000)
        for index, close in enumerate(closes)
    ]


def test_前复权按因子向前累乘():
    """除权前的价格被调低，除权日之后保持原始价。"""
    bars = _bars([10.0, 11.0, 12.0, 6.0, 6.5])
    events = [DividendEvent("2026-01-04", cash_per_share=6.0, rights_price=0.0, bonus_ratio=0.0, rights_ratio=0.0)]

    quotes = apply_qfq(bars, events)

    assert quotes[-1].close_adj == 6.5
    assert quotes[0].close_adj < 10.0


def test_七策略均产出21条序列():
    """策略数 7 × 止损档 3 = 21，单标的点数一致。"""
    bars = _bars([10 + index * 0.3 for index in range(20)])
    quotes = apply_qfq(bars, [])
    signals = compute_signals(quotes)
    assert set(signals) == set(STRATEGY_CODES)

    results = [
        backtest_sequence(
            quotes,
            signals[code],
            strategy_code=code,
            stop_mode=mode,
            stock_key="600000",
            stock_code="600000",
            market="sh",
            stock_type="stock",
            version="v1",
        )
        for code in STRATEGY_CODES
        for mode in STOP_MODES
    ]

    assert len(results) == 21
    assert all(len(result.points) == len(bars) for result in results)
    assert {result.stop_mode for result in results} == set(STOP_MODES)


def test_总分策略只在阈值处切换():
    """评分 -2~+2 不动，达到 ±3 才给买卖信号。"""
    quotes = apply_qfq(_bars([10.0] * 20), [])
    scores = [0] * 20
    scores[5] = 3
    scores[10] = -3
    scores[15] = 2

    signals = compute_signals(quotes, scores)["score_total"]

    assert signals[5] is Signal.BUY
    assert signals[10] is Signal.SELL
    assert signals[15] is Signal.NONE


def test_评分规则与前端口径一致():
    """多头+金叉+放量应得 5 分且未持仓为 buy。"""
    suggestion = build_kline_score(
        KlineScoreInput(trend="多头排列", macd_status="金叉", volume_trend="放量"),
        holding=False,
    )

    assert suggestion.score == 5
    assert suggestion.action == "buy"
    assert [item.key for item in suggestion.evidence] == ["trendBull", "macdGolden", "volumeUp"]


def test_21条序列可落库且日结果只给总分策略写评分():
    """数据库写入后行数与策略/档位组合数一致。"""
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    run_versioned_migrations(engine)

    bars = _bars([10 + index * 0.2 for index in range(20)])
    quotes = apply_qfq(bars, [])
    signals = compute_signals(quotes)
    results = [
        backtest_sequence(
            quotes,
            signals[code],
            strategy_code=code,
            stop_mode=mode,
            stock_key="600000",
            stock_code="600000",
            market="sh",
            stock_type="stock",
            version="v1",
            scores=[1] * len(quotes),
        )
        for code in STRATEGY_CODES
        for mode in STOP_MODES
    ]

    with Session(engine) as session:
        run = ReviewRun(trigger_type="manual", status="running")
        session.add(run)
        session.flush()
        count = persist_sequences(session, run.id, ("600000", "600000", "sh", "stock"), results)
        session.commit()

        assert count == 21
        assert session.scalar(select(func.count()).select_from(ReviewStrategySummary)) == 21
        assert session.scalar(select(func.count()).select_from(ReviewStrategyResult)) == 21 * 20
        scored = session.execute(
            text(
                "SELECT COUNT(*) FROM review_strategy_results WHERE score IS NOT NULL"
            )
        ).scalar_one()
        assert scored == 3 * 20  # 只有 score_total 的 3 个档位写评分


def test_增量天数判定():
    """文件末日比库内晚 1 天返回 1，从未计算返回 -1。"""
    assert pending_days("2026-12-10", "2026-12-09") == 1
    assert pending_days("2026-12-10", "") == -1


def test_窗口锚点取上一年最后交易日():
    """固定锚点跨年才变化，避免日常前移整段净值基准。"""
    quotes = [
        Quote("2025-12-29", 10, 10, 10),
        Quote("2025-12-31", 11, 11, 11),
        Quote("2026-01-05", 12, 12, 12),
        Quote("2026-01-06", 13, 13, 13),
    ]

    assert window_anchor(quotes) == "2025-12-31"


def _sequence_set(bars: list[DayBar], window_start: str | None = None) -> list:
    """按给定日线生成 21 条序列，测试用。"""
    quotes = apply_qfq(bars, [])
    signals = compute_signals(quotes)
    return [
        backtest_sequence(
            quotes,
            signals[code],
            strategy_code=code,
            stop_mode=mode,
            stock_key="600000",
            stock_code="600000",
            market="sh",
            stock_type="stock",
            version="v1",
            window_start=window_start,
        )
        for code in STRATEGY_CODES
        for mode in STOP_MODES
    ]


def test_小间隙只追加且历史点逐值不变():
    """新增 1 天时旧日结果和汇总 id 不变，只追加新日期。"""
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    run_versioned_migrations(engine)
    first_bars = _bars([10 + index * 0.2 for index in range(20)])
    anchor = "2026-01-01"

    with Session(engine) as session:
        run = ReviewRun(trigger_type="manual", status="running")
        session.add(run)
        session.flush()
        persist_sequences(session, run.id, ("600000", "600000", "sh", "stock"), _sequence_set(first_bars, anchor))
        session.commit()

        before = {
            (row.summary_id, row.trade_date): (row.strategy_pct, row.stock_pct, row.position, row.score)
            for row in session.execute(select(ReviewStrategyResult)).scalars()
        }
        summary_ids = {
            (row.strategy_code, row.stop_mode): row.id
            for row in session.execute(select(ReviewStrategySummary)).scalars()
        }

        second_bars = first_bars + [
            DayBar("2026-01-21", 14.0, 14.0, 14.0, 14.0, 1e6, 100_000)
        ]
        persist_sequences(session, run.id, ("600000", "600000", "sh", "stock"), _sequence_set(second_bars, anchor))
        session.commit()

        after = {
            (row.summary_id, row.trade_date): (row.strategy_pct, row.stock_pct, row.position, row.score)
            for row in session.execute(select(ReviewStrategyResult)).scalars()
        }
        ids_after = {
            (row.strategy_code, row.stop_mode): row.id
            for row in session.execute(select(ReviewStrategySummary)).scalars()
        }
        assert ids_after == summary_ids
        assert all(after[key] == value for key, value in before.items())
        assert len(after) == len(before) + 21
        assert sum(1 for _sid, date in after if date == "2026-01-21") == 21


def test_策略口径升版时整段重建而非追加():
    """strategy_version 从 v1 升到 v2 时即使只多 1 天也要整段重建，不把旧口径点拼进来。"""
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    run_versioned_migrations(engine)
    first_bars = _bars([10 + index * 0.2 for index in range(20)])
    anchor = "2026-01-01"

    with Session(engine) as session:
        run = ReviewRun(trigger_type="manual", status="running")
        session.add(run)
        session.flush()
        persist_sequences(session, run.id, ("600000", "600000", "sh", "stock"), _sequence_set(first_bars, anchor))
        session.commit()
        old_ids = {row.id for row in session.execute(select(ReviewStrategySummary)).scalars()}

        second_bars = first_bars + [
            DayBar("2026-01-21", 14.0, 14.0, 14.0, 14.0, 1e6, 100_000)
        ]
        upgraded = _sequence_set(second_bars, anchor)
        for result in upgraded:
            result.summary["strategy_version"] = "v2"
        persist_sequences(session, run.id, ("600000", "600000", "sh", "stock"), upgraded)
        session.commit()

        rows = list(session.execute(select(ReviewStrategySummary)).scalars())
        assert {row.strategy_version for row in rows} == {"v2"}
        assert {row.id for row in rows}.isdisjoint(old_ids)


def test_跨年锚点变化触发整段重建():
    """锚点前移后旧点被删除，不能和新基准拼在同一条曲线上。"""
    engine = create_engine("sqlite://")
    Base.metadata.create_all(bind=engine)
    run_versioned_migrations(engine)
    bars_2025 = [
        DayBar("2025-12-29", 10.0, 10.0, 10.0, 10.0, 1e6, 100_000),
        DayBar("2025-12-30", 10.2, 10.2, 10.2, 10.2, 1e6, 100_000),
        DayBar("2025-12-31", 10.4, 10.4, 10.4, 10.4, 1e6, 100_000),
    ]

    with Session(engine) as session:
        run = ReviewRun(trigger_type="manual", status="running")
        session.add(run)
        session.flush()
        persist_sequences(
            session, run.id, ("600000", "600000", "sh", "stock"),
            _sequence_set(bars_2025, "2025-12-29"),
        )
        session.commit()

        bars_2026 = bars_2025 + [
            DayBar("2026-01-05", 10.6, 10.6, 10.6, 10.6, 1e6, 100_000),
            DayBar("2026-01-06", 10.8, 10.8, 10.8, 10.8, 1e6, 100_000),
        ]
        persist_sequences(
            session, run.id, ("600000", "600000", "sh", "stock"),
            _sequence_set(bars_2026, "2025-12-31"),
        )
        session.commit()

        dates = {row.trade_date for row in session.execute(select(ReviewStrategyResult)).scalars()}
        windows = {
            (row.window_start, row.window_end)
            for row in session.execute(select(ReviewStrategySummary)).scalars()
        }
        assert "2025-12-29" not in dates
        assert windows == {("2025-12-31", "2026-01-06")}


def test_一字涨停买入顺延到下一个可交易日():
    """涨停日不买入，顺延后按次日开盘成交。"""
    bars = _bars([0.005, 0.005, 0.0055, 0.0056])
    quotes = apply_qfq(bars, [])
    assert quotes[2].limit_status == "up"
    signals = [Signal.NONE] * len(quotes)
    signals[1] = Signal.BUY

    result = backtest_sequence(
        quotes,
        signals,
        strategy_code="dual_ma",
        stop_mode="none",
        stock_key="600000",
        stock_code="600000",
        market="sh",
        stock_type="stock",
        version="v1",
    )

    assert result.trades[0].trade_date == DATES[3]


def test_真实价位下按整手买入并产生非零收益():
    """10 元价位也能整手买入：买在 10.2、卖在 11.2，收益 9.8%，而不是恒为 0。"""
    bars = _bars([10.0, 10.1, 10.2, 10.5, 11.0, 11.2])
    quotes = apply_qfq(bars, [])
    signals = [Signal.NONE] * len(quotes)
    signals[1] = Signal.BUY
    signals[4] = Signal.SELL

    result = backtest_sequence(
        quotes,
        signals,
        strategy_code="dual_ma",
        stop_mode="none",
        stock_key="600000",
        stock_code="600000",
        market="sh",
        stock_type="stock",
        version="v1",
    )

    assert [trade.direction for trade in result.trades] == ["buy", "sell"]
    assert result.trades[0].trade_date == DATES[2]
    assert result.trades[0].shares == 98000
    assert result.trades[0].shares % 100 == 0
    assert abs(result.summary["strategy_return_pct"] - 9.8) < 1e-6
    assert result.summary["trade_count"] == 1
    assert result.summary["win_count"] == 1
    assert result.summary["win_rate"] == 1.0
    assert [point.position for point in result.points] == [0, 0, 1, 1, 1, 0]


def test_科创板按200股整手买入():
    """688 开头科创板最少 200 股一手：10.6 元只能买 471 手 = 94,200 股。"""
    bars = _bars([10.0, 10.1, 10.6, 11.0])
    quotes = apply_qfq(bars, [])
    signals = [Signal.NONE] * len(quotes)
    signals[1] = Signal.BUY

    result = backtest_sequence(
        quotes,
        signals,
        strategy_code="dual_ma",
        stop_mode="none",
        stock_key="688001",
        stock_code="688001",
        market="sh",
        stock_type="stock",
        version="v1",
    )

    assert result.trades[0].shares == 94200
    assert result.trades[0].shares % 200 == 0


def test_指数按单位份额回放且卖出后净值连续():
    """指数不可交易：shares 恒 0，净值按 点位/建仓点位，卖出不清零。"""
    bars = _bars([1000.0, 1000.0, 1000.0, 1000.0, 1100.0, 1100.0])
    quotes = apply_qfq(bars, [])
    signals = [Signal.NONE] * len(quotes)
    signals[1] = Signal.BUY
    signals[4] = Signal.SELL

    result = backtest_sequence(
        quotes,
        signals,
        strategy_code="dual_ma",
        stop_mode="none",
        stock_key="sh000001",
        stock_code="000001",
        market="sh",
        stock_type="index",
        version="v1",
    )

    assert [trade.direction for trade in result.trades] == ["buy", "sell"]
    assert all(trade.shares == 0 for trade in result.trades)
    assert abs(result.trades[1].return_pct - 10.0) < 1e-6
    # 卖出后净值停在 1.10，而不是回到 1.0
    assert abs(result.points[-1].strategy_pct - 10.0) < 1e-6
    assert result.points[-1].position == 0
    assert result.summary["current_status"] == "flat"


def test_共享评分fixture前后端一致() -> None:
    """同一份 JSON 驱动前端与后端评分断言，避免口径漂移。"""
    fixture = Path(__file__).parent / "fixtures" / "kline_score_shared.json"
    cases = json.loads(fixture.read_text(encoding="utf-8"))

    for case in cases:
        suggestion = build_kline_score(KlineScoreInput(**case["input"]), holding=False)
        assert suggestion.score == case["score"]
        assert suggestion.action == case["action"]
        assert [
            {"key": item.key, "delta": item.delta}
            for item in suggestion.evidence
        ] == case["evidence"]
