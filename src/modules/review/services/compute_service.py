"""复盘计算编排：回测 21 条序列并写入数据库。

单标的为一个事务单元；默认只追加「未计算日期」，历史点逐值不变。

Example:
    results = compute_stock("600000", bars, events, quotes, signals, session, run_id)
"""

# region imports
from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import delete, func, insert, select
from sqlalchemy.orm import Session

from src.modules.review.parsers.day import DayBar
from src.modules.review.parsers.gbbq import DividendEvent
from src.modules.review.strategies.engine import (
    STOP_MODES,
    STOP_RATIOS,
    STRATEGY_CODES,
    Quote,
    Signal,
    _ema,
    _rsi,
    _sma,
)
from src.platform.analytics.kline_score import (
    KlineScoreInput,
    ScoreSuggestion,
    build_kline_score,
)
from src.platform.persistence.models import (
    ReviewStrategyResult,
    ReviewStrategySummary,
    ReviewStrategyTrade,
)
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)


def _lot_size(stock_type: str, code: str) -> int:
    """科创板 200 股起，其余 100 股；指数不持股。"""
    if stock_type == "index":
        return 0
    return 200 if code.startswith(("688", "689")) else 100
# endregion


# 个股回测的名义本金：A 股按整手（100 股）买入，若直接用「现金 1.0」做
# floor(1 / (10 元 × 100 股)) 会得到 0 手，所有真实价位的股票都买不进、收益恒为 0。
# 因此用 100 万本金做整手取整，收益曲线再除以本金归一到 1.0（首日 0%）。
INITIAL_CAPITAL = 1_000_000.0


def window_anchor(quotes: list[Quote]) -> str:
    """返回固定区间起点：上一年最后一个有行情的交易日。

    锚点只在跨年时变化，日常新增交易日不会让整段净值基准滑动。
    """
    if not quotes:
        return ""
    end_year = quotes[-1].trade_date[:4]
    prior_year = [
        quote.trade_date for quote in quotes if quote.trade_date[:4] < end_year
    ]
    return prior_year[-1] if prior_year else quotes[0].trade_date


@dataclass(frozen=True)
class DailyPoint:
    """一条日结果。"""

    trade_date: str
    strategy_pct: float
    stock_pct: float
    position: int
    score: int | None


@dataclass(frozen=True)
class TradeRecord:
    """一笔成交。"""

    trade_date: str
    direction: str
    price: float
    price_adj: float
    shares: int
    reason: str
    holding_days: int | None = None
    return_pct: float | None = None
    equity_after: float | None = None
    entry_score: int | None = None
    exit_score: int | None = None
    score_peak: int | None = None
    score_trough: int | None = None


@dataclass(frozen=True)
class SequenceResult:
    """一条序列（标的 × 策略 × 止损档）的计算结果。"""

    strategy_code: str
    stop_mode: str
    summary: dict
    points: list[DailyPoint] = field(default_factory=list)
    trades: list[TradeRecord] = field(default_factory=list)


def backtest_sequence(
    quotes: list[Quote],
    signals: list[Signal],
    *,
    strategy_code: str,
    stop_mode: str,
    stock_key: str,
    stock_code: str,
    market: str,
    stock_type: str,
    version: str,
    scores: list[int] | None = None,
    window_start: str | None = None,
) -> SequenceResult:
    """回测一条序列，成交价为信号次日开盘（涨跌停顺延到下一个可交易日）。

    Args:
        quotes (list[Quote]): 复权行情。
        signals (list[Signal]): 每日信号。
        strategy_code (str): 策略码。
        stop_mode (str): strict / normal / none。
        stock_key (str): 统一键。
        stock_code (str): 6 位代码。
        market (str): sh / sz / bj。
        stock_type (str): stock / index。
        version (str): 策略口径版本。
        scores (list[int] | None): 每日综合评分。
        window_start (str | None): 固定窗口起点；None 时取上一年最后一个交易日。

    Returns:
        SequenceResult: 汇总、日结果与交易明细。
    """
    if not quotes:
        raise ValueError("回测需要至少一根 K 线")

    start = window_start or window_anchor(quotes)
    active_indexes = [index for index, quote in enumerate(quotes) if quote.trade_date >= start]
    if not active_indexes:
        active_indexes = [len(quotes) - 1]
    quotes = [quotes[index] for index in active_indexes]
    signals = [
        signals[index] if index < len(signals) else Signal.NONE
        for index in active_indexes
    ]
    if scores:
        scores = [scores[index] if index < len(scores) else 0 for index in active_indexes]
    scores = scores or [0] * len(quotes)
    ratio = STOP_RATIOS[stop_mode]
    lot = _lot_size(stock_type, stock_code)
    raw_by_date = {quote.trade_date: quote.close for quote in quotes}

    is_index = stock_type == "index"
    # 个股用 100 万名义本金按整手买入，净值再除以本金归一到 1.0；
    # 指数不可交易，按「1 份 = 1 / 建仓点位」的单位份额回放：cash 初始 1.0，建仓时换成分额、清零现金。
    cash = 1.0 if is_index else INITIAL_CAPITAL
    shares = 0
    units = 0.0
    entry_adj = 0.0
    entry_date = ""
    entry_index = -1
    entry_score: int | None = None
    score_peak: int | None = None
    score_trough: int | None = None
    pending: str | None = None
    deferred_days = 0
    skipped_signals = 0
    points: list[DailyPoint] = []
    trades: list[TradeRecord] = []
    base_close = quotes[0].close_adj

    def _holding() -> bool:
        """是否持仓：个股看股数，指数看份额（指数 shares 恒为 0）。"""
        return shares > 0 or units > 0

    def _net_equity(close_adj: float) -> float:
        """归一化净值，区间首日为 1.0。"""
        if is_index:
            return cash + units * close_adj
        return (cash + shares * close_adj) / INITIAL_CAPITAL

    def _net_cash() -> float:
        """归一化后的现金（清仓后的净值）。"""
        return cash if is_index else cash / INITIAL_CAPITAL

    for index, quote in enumerate(quotes):
        if pending and index > 0:
            execution = quotes[index]
            blocked = (
                (pending == "buy" and execution.limit_status == "up")
                or (pending == "sell" and execution.limit_status == "down")
            )
            if blocked and deferred_days < 10:
                # 一字涨停买不进、一字跌停卖不出，顺延到下一个可成交交易日。
                deferred_days += 1
                LOGGER.debug("%s 在 %s 一字板，%s 顺延第 %d 天", stock_key, execution.trade_date, pending, deferred_days)
            elif blocked:
                skipped_signals += 1
                LOGGER.warning("%s 的 %s 信号顺延超过 10 个交易日，已作废", stock_key, pending)
                pending = None
                deferred_days = 0
            else:
                price = execution.open_adj
                if price > 0:
                    if pending == "buy" and not _holding():
                        if is_index:
                            # 指数：1 份 = 1 / 建仓点位，现金全部换成份额。
                            units = cash / price
                            cash = 0.0
                        else:
                            lots = math.floor(cash / (price * lot)) if price * lot > 0 else 0
                            shares = lots * lot
                            if shares:
                                cash -= shares * price
                        if _holding():
                            entry_adj = price
                            entry_date = execution.trade_date
                            entry_index = index
                            entry_score = scores[index]
                            score_peak = scores[index]
                            score_trough = scores[index]
                            trades.append(
                                TradeRecord(
                                    trade_date=execution.trade_date,
                                    direction="buy",
                                    price=raw_by_date[execution.trade_date],
                                    price_adj=price,
                                    shares=shares,
                                    reason="signal",
                                    equity_after=_net_equity(execution.close_adj),
                                    entry_score=entry_score,
                                )
                            )
                    elif pending == "sell" and _holding():
                        sold_shares = shares
                        if is_index:
                            # 指数：卖出时现金记当时净值、不清零，净值曲线保持连续。
                            cash = units * price
                            units = 0.0
                        else:
                            cash += shares * price
                            shares = 0
                        trades.append(
                            TradeRecord(
                                trade_date=execution.trade_date,
                                direction="sell",
                                price=raw_by_date[execution.trade_date],
                                price_adj=price,
                                shares=sold_shares,
                                reason="signal",
                                holding_days=index - entry_index if entry_index >= 0 else None,
                                return_pct=(price / entry_adj - 1) * 100 if entry_adj else 0.0,
                                equity_after=_net_cash(),
                                exit_score=scores[index],
                                entry_score=entry_score,
                                score_peak=score_peak,
                                score_trough=score_trough,
                            )
                        )
                        entry_adj = 0.0
                        entry_date = ""
                        entry_index = -1
                pending = None
                deferred_days = 0

        if pending is None:
            if signals[index] is Signal.BUY and not _holding():
                pending = "buy"
                deferred_days = 0
            elif signals[index] is Signal.SELL and _holding():
                pending = "sell"
                deferred_days = 0

        if _holding() and scores[index]:
            score_peak = max(score_peak or scores[index], scores[index])
            score_trough = min(score_trough or scores[index], scores[index])

        # 止损按收盘价判定，顺延到次日开盘；指数点位同样适用。
        if (
            _holding()
            and ratio is not None
            and entry_adj > 0
            and quote.close_adj <= entry_adj * (1 - ratio)
            and pending is None
        ):
            pending = "sell"

        points.append(
            DailyPoint(
                trade_date=quote.trade_date,
                strategy_pct=(_net_equity(quote.close_adj) - 1) * 100,
                stock_pct=(quote.close_adj / base_close - 1) * 100 if base_close else 0.0,
                position=1 if _holding() else 0,
                score=scores[index] if strategy_code == "score_total" else None,
            )
        )

    held_at_end = _holding()
    if held_at_end:
        last = quotes[-1]
        if is_index:
            liquidated_equity = units * last.close_adj
            cash = liquidated_equity
            units = 0.0
        else:
            liquidated_equity = (cash + shares * last.close_adj) / INITIAL_CAPITAL
        trades.append(
            TradeRecord(
                trade_date=last.trade_date,
                direction="sell",
                price=raw_by_date[last.trade_date],
                price_adj=last.close_adj,
                shares=shares,
                reason="final_liquidation",
                holding_days=len(quotes) - 1 - entry_index if entry_index >= 0 else None,
                return_pct=(last.close_adj / entry_adj - 1) * 100 if entry_adj else 0.0,
                equity_after=liquidated_equity,
                exit_score=scores[-1],
                entry_score=entry_score,
                score_peak=score_peak,
                score_trough=score_trough,
            )
        )

    peak = 1.0
    stock_peak = 1.0
    max_drawdown = 0.0
    stock_max_drawdown = 0.0
    daily_returns: list[float] = []
    previous_equity: float | None = None
    for point in points:
        equity = 1 + point.strategy_pct / 100
        stock_equity = 1 + point.stock_pct / 100
        peak = max(peak, equity)
        stock_peak = max(stock_peak, stock_equity)
        max_drawdown = max(max_drawdown, (peak - equity) / peak * 100)
        stock_max_drawdown = max(stock_max_drawdown, (stock_peak - stock_equity) / stock_peak * 100)
        if previous_equity is not None and previous_equity:
            daily_returns.append(equity / previous_equity - 1)
        previous_equity = equity
    mean_return = sum(daily_returns) / len(daily_returns) if daily_returns else 0.0
    variance = sum((value - mean_return) ** 2 for value in daily_returns) / len(daily_returns) if daily_returns else 0.0
    stddev = variance**0.5
    sharpe = mean_return / stddev * (252**0.5) if stddev else 0.0

    sells = [trade for trade in trades if trade.direction == "sell"]
    wins = [trade for trade in sells if (trade.return_pct or 0) > 0]

    summary = {
        "stock_code": stock_code,
        "market": market,
        "stock_type": stock_type,
        "stock_key": stock_key,
        "strategy_code": strategy_code,
        "strategy_version": version,
        "stop_mode": stop_mode,
        "window_start": quotes[0].trade_date,
        "window_end": quotes[-1].trade_date,
        "trade_date_count": len(points),
        "strategy_return_pct": points[-1].strategy_pct if points else 0.0,
        "stock_return_pct": points[-1].stock_pct if points else 0.0,
        "max_drawdown_pct": max_drawdown,
        "stock_max_drawdown_pct": stock_max_drawdown,
        "sharpe": sharpe,
        "trade_count": len(sells),
        "win_count": len(wins),
        "win_rate": len(wins) / len(sells) if sells else 0.0,
        "current_status": "holding" if held_at_end else "flat",
        "current_entry_date": entry_date,
        "current_entry_price": raw_by_date.get(entry_date) if entry_date else None,
        "entry_price_adj": entry_adj if entry_date else None,
        "score_peak": score_peak if strategy_code == "score_total" else None,
        "score_trough": score_trough if strategy_code == "score_total" else None,
        "data_quality": "ok",
        "params_snapshot": {
            "stop_mode": stop_mode,
            "adjustMode": "qfq",
            "lotRule": "科创板200起，其余100",
            "skipped_signals": skipped_signals,
        },
    }
    return SequenceResult(
        strategy_code=strategy_code,
        stop_mode=stop_mode,
        summary=summary,
        points=points,
        trades=trades,
    )


def pending_days(file_last_date: str, db_last_date: str) -> int:
    """计算文件比结果多出的自然日数，用来决定追加还是重建。

    Args:
        file_last_date (str): 本地文件末条交易日 `YYYY-MM-DD`。
        db_last_date (str): 结果表最大交易日；空串表示从未计算。

    Returns:
        int: 差值；`db_last_date` 为空时返回 -1 表示全量重建。
    """
    if not db_last_date:
        return -1
    try:
        file_day = datetime.strptime(file_last_date, "%Y-%m-%d")
        db_day = datetime.strptime(db_last_date, "%Y-%m-%d")
    except ValueError:
        return -1
    return (file_day - db_day).days


def score_suggestions_for_quotes(quotes: list[Quote]) -> list[ScoreSuggestion]:
    """从复权行情生成每日评分建议与七组依据。

    Args:
        quotes (list[Quote]): 按日期升序的复权行情。

    Returns:
        list[ScoreSuggestion]: 与 `quotes` 等长的评分结果。
    """
    closes = [quote.close_adj for quote in quotes]
    if not closes:
        return []

    ma5, ma20, ma60 = (_sma(closes, window) for window in (5, 20, 60))
    ema12, ema26 = _ema(closes, 12), _ema(closes, 26)
    dif = [fast - slow for fast, slow in zip(ema12, ema26)]
    dea = _ema(dif, 9)
    rsi = _rsi(closes)

    k_values: list[float] = []
    d_values: list[float] = []
    kdj_cross: list[str] = []
    for index, close in enumerate(closes):
        window = closes[max(0, index - 8) : index + 1]
        high, low = max(window), min(window)
        rsv = 50.0 if high == low else (close - low) / (high - low) * 100
        k = (2 * k_values[-1] + rsv) / 3 if k_values else rsv
        d = (2 * d_values[-1] + k) / 3 if d_values else k
        cross = ""
        if k_values:
            if k_values[-1] <= d_values[-1] and k > d:
                cross = "金叉"
            elif k_values[-1] >= d_values[-1] and k < d:
                cross = "死叉"
        kdj_cross.append(cross)
        k_values.append(k)
        d_values.append(d)

    result: list[ScoreSuggestion] = []
    for index, close in enumerate(closes):
        fast, middle, slow = ma5[index], ma20[index], ma60[index]
        if fast is not None and middle is not None and slow is not None:
            trend = "多头排列" if fast > middle > slow else "空头排列" if fast < middle < slow else "均线交织"
        else:
            trend = ""

        macd_status = ""
        if index > 0:
            if dif[index - 1] <= dea[index - 1] and dif[index] > dea[index]:
                macd_status = "金叉"
            elif dif[index - 1] >= dea[index - 1] and dif[index] < dea[index]:
                macd_status = "死叉"
        if not macd_status:
            macd_status = "柱体上行" if index > 0 and dif[index] > dif[index - 1] else "柱体下行"

        rsi_value = rsi[index]
        if rsi_value is None:
            rsi_status = ""
        elif rsi_value < 30:
            rsi_status = "超卖"
        elif rsi_value > 70:
            rsi_status = "超买"
        elif rsi_value > 55:
            rsi_status = "偏强"
        elif rsi_value < 45:
            rsi_status = "偏弱"
        else:
            rsi_status = "中性"

        window = closes[max(0, index - 19) : index + 1]
        mean = sum(window) / len(window)
        sigma = (sum((value - mean) ** 2 for value in window) / len(window)) ** 0.5
        upper, lower = mean + 2 * sigma, mean - 2 * sigma
        boll_status = "上轨上方" if close > upper else "下轨下方" if close < lower else "中轨附近"
        boll_trend = "上行" if index > 0 and close > closes[index - 1] else "下行"

        input_data = KlineScoreInput(
            trend=trend,
            macd_status=macd_status,
            macd_hist_trend="上行" if "上行" in macd_status else "下行" if "下行" in macd_status else "",
            rsi_status=rsi_status,
            kdj_cross=kdj_cross[index],
            kdj_spread=k_values[index] - d_values[index],
            boll_status=boll_status,
            boll_trend=boll_trend,
            last_close=close,
            support=min(window),
            resistance=max(window),
        )
        result.append(build_kline_score(input_data, holding=False))
    return result


def scores_for_quotes(quotes: list[Quote]) -> list[int]:
    """只取每日评分分值，供策略引擎使用。"""
    return [suggestion.score for suggestion in score_suggestions_for_quotes(quotes)]


MAX_APPEND_DAYS = 20
# 写后自检的浮点容差：日结果存的是双精度，复算回撤与收益时的舍入误差远小于该值。
SELF_CHECK_TOLERANCE = 1e-6


class ReviewSelfCheckError(ValueError):
    """写后自检不通过；调用方应回滚该标的的事务并保留旧结果。"""


def _point_rows(summary_id: int, points: list[DailyPoint], stamp: datetime) -> list[dict]:
    """把日结果转成 executemany 用的字典列表。"""
    return [
        {
            "summary_id": summary_id,
            "trade_date": point.trade_date,
            "strategy_pct": point.strategy_pct,
            "stock_pct": point.stock_pct,
            "position": point.position,
            "score": point.score,
            "computed_at": stamp,
        }
        for point in points
    ]


def _trade_rows(
    summary_id: int,
    trade: TradeRecord,
    stock: tuple[str, str, str, str],
    result: SequenceResult,
) -> dict:
    """把交易明细转成 executemany 用的一行。"""
    stock_key, code, market, stock_type = stock
    return {
        "summary_id": summary_id,
        "stock_code": code,
        "market": market,
        "stock_type": stock_type,
        "stock_key": stock_key,
        "strategy_code": result.strategy_code,
        "stop_mode": result.stop_mode,
        "trade_date": trade.trade_date,
        "direction": trade.direction,
        "price": trade.price,
        "price_adj": trade.price_adj,
        "shares": trade.shares,
        "reason": trade.reason,
        "holding_days": trade.holding_days,
        "return_pct": trade.return_pct,
        "equity_after": trade.equity_after,
        "entry_score": trade.entry_score,
        "exit_score": trade.exit_score,
        "score_peak": trade.score_peak,
        "score_trough": trade.score_trough,
    }


def persist_sequences(
    session: Session,
    run_id: int,
    stock: tuple[str, str, str, str],
    results: list[SequenceResult],
    computed_at: datetime | None = None,
    strategy_codes: set[str] | None = None,
) -> int:
    """把一条标的的序列写入库；小间隙只追加日结果，其余情形整段重建。

    自然日差 ≤ 20 且窗口锚点不变时走追加路径，历史行一行不动；跨年锚点变化、
    缺口过大或首次计算时删除后重建。全部批量写入用 `executemany`。

    Args:
        session (Session): 数据库会话，调用方负责事务边界。
        run_id (int): 运行 id。
        stock (tuple[str, str, str, str]): `(stock_key, code, market, type)`。
        results (list[SequenceResult]): 待写入序列。
        computed_at (datetime | None): 统一写入时间。
        strategy_codes (set[str] | None): 仅替换这些策略；None 表示整只标的重建。

    Returns:
        int: 写入的汇总条数。
    """
    stock_key, code, market, stock_type = stock
    old_rows = (
        session.query(ReviewStrategySummary)
        .filter(ReviewStrategySummary.stock_key == stock_key)
        .all()
    )
    if strategy_codes is not None:
        old_rows = [row for row in old_rows if row.strategy_code in strategy_codes]
    old_by_sequence = {
        (row.strategy_code, row.stop_mode): row for row in old_rows
    }

    stamp = computed_at or datetime.now()
    for result in results:
        old = old_by_sequence.get((result.strategy_code, result.stop_mode))
        new_dates = [point.trade_date for point in result.points]
        db_last = ""
        can_append = False
        # 策略口径升版（strategy_version 变化）时必须整段重建，不能把旧口径的历史点
        # 和新区间的点拼在一起，否则汇总（新口径）与日结果（旧口径）会对不上。
        same_version = bool(old) and old.strategy_version == result.summary["strategy_version"]
        if old and same_version and old.window_start == result.summary["window_start"] and new_dates:
            db_last = (
                session.scalar(
                    select(func.max(ReviewStrategyResult.trade_date)).where(
                        ReviewStrategyResult.summary_id == old.id
                    )
                )
                or ""
            )
            gap = pending_days(new_dates[-1], db_last)
            can_append = 0 < gap <= MAX_APPEND_DAYS and db_last >= old.window_start

        if can_append:
            appended = [point for point in result.points if point.trade_date > db_last]
            if not appended:
                continue
            session.execute(
                delete(ReviewStrategyResult).where(
                    ReviewStrategyResult.summary_id == old.id,
                    ReviewStrategyResult.trade_date >= appended[0].trade_date,
                )
            )
            session.execute(
                insert(ReviewStrategyResult),
                _point_rows(old.id, appended, stamp),
            )
            session.execute(
                delete(ReviewStrategyTrade).where(ReviewStrategyTrade.summary_id == old.id)
            )
            if result.trades:
                session.execute(
                    insert(ReviewStrategyTrade),
                    [
                        _trade_rows(old.id, trade, stock, result)
                        for trade in result.trades
                    ],
                )
            for field, value in result.summary.items():
                setattr(old, field, value)
            old.run_id = run_id
            old.computed_at = stamp
            continue

        if old is not None:
            session.execute(
                delete(ReviewStrategyResult).where(ReviewStrategyResult.summary_id == old.id)
            )
            session.execute(
                delete(ReviewStrategyTrade).where(ReviewStrategyTrade.summary_id == old.id)
            )
            session.delete(old)
            session.flush()

        summary = ReviewStrategySummary(
            run_id=run_id,
            **result.summary,
            computed_at=stamp,
        )
        session.add(summary)
        session.flush()
        if result.points:
            session.execute(
                insert(ReviewStrategyResult),
                _point_rows(summary.id, result.points, stamp),
            )
        if result.trades:
            session.execute(
                insert(ReviewStrategyTrade),
                [
                    _trade_rows(summary.id, trade, stock, result)
                    for trade in result.trades
                ],
            )

    # 最优策略必须在「各策略 × 默认档位」切片里选，不能用全档位最大值，
    # 否则列表第一与排行第一会指向不同的行。配置表尚未播种，暂以 normal 为默认档。
    default_slice = [
        row for row in session.query(ReviewStrategySummary)
        .filter(
            ReviewStrategySummary.stock_key == stock_key,
            ReviewStrategySummary.stop_mode == "normal",
        )
        .all()
    ]
    if default_slice:
        best = max(default_slice, key=lambda row: row.strategy_return_pct)
        for row in default_slice:
            row.is_best = row.id == best.id
    return len(results)


def _max_drawdown_from_pct(pct_values: list[float]) -> float:
    """用收益率序列复算最大回撤（正数百分比）。

    与 backtest_sequence 内部口径一致：净值 = 1 + pct/100，峰值从 1.0 起。
    """
    peak = 1.0
    worst = 0.0
    for pct in pct_values:
        equity = 1 + pct / 100
        if equity > peak:
            peak = equity
        if peak > 0:
            worst = max(worst, (peak - equity) / peak * 100)
    return worst


def verify_persisted_stock(
    session: Session,
    stock_key: str,
    strategy_codes: set[str] | None = None,
) -> int:
    """在写入后、提交前对一只标的的汇总/日结果/交易明细做 5 条自检。

    规则见 docs/stock-review-design-04-strategy.md §5.7：
    1. 日结果首末交易日等于汇总的 window_start / window_end；
    2. 日结果条数等于 trade_date_count；
    3. 末日 strategy_pct / stock_pct 等于汇总的 strategy_return_pct / stock_return_pct；
    4. 用日结果复算的最大回撤等于 max_drawdown_pct / stock_max_drawdown_pct（容差 1e-6）；
    5. 卖出交易笔数等于 trade_count，win_count / trade_count 等于 win_rate。

    调用方必须在同一事务内写入后立即调用；任一条不通过抛 ReviewSelfCheckError，
    由调用方回滚该标的的事务（旧结果保持原样）。

    Args:
        session (Session): 已写入当前标的的数据库会话。
        stock_key (str): 标的键。
        strategy_codes (set[str] | None): 只校验这些策略；None 表示该校验标的全部策略。

    Returns:
        int: 通过自检的汇总行数。

    Raises:
        ReviewSelfCheckError: 任一条自检不通过。
    """
    query = session.query(ReviewStrategySummary).filter(
        ReviewStrategySummary.stock_key == stock_key
    )
    if strategy_codes is not None:
        query = query.filter(ReviewStrategySummary.strategy_code.in_(strategy_codes))
    rows = query.all()

    for summary in rows:
        label = f"{stock_key} {summary.strategy_code}/{summary.stop_mode}"
        points = session.execute(
            select(
                ReviewStrategyResult.trade_date,
                ReviewStrategyResult.strategy_pct,
                ReviewStrategyResult.stock_pct,
            )
            .where(ReviewStrategyResult.summary_id == summary.id)
            .order_by(ReviewStrategyResult.trade_date)
        ).all()
        dates = [point.trade_date for point in points]

        # 2. 日结果条数 = trade_date_count
        if len(points) != summary.trade_date_count:
            raise ReviewSelfCheckError(
                f"{label} 日结果条数 {len(points)} 与 trade_date_count {summary.trade_date_count} 不一致"
            )

        if dates:
            # 1. window_start / window_end = 日结果最小 / 最大交易日（且不得重复）
            if len(set(dates)) != len(dates):
                raise ReviewSelfCheckError(f"{label} 日结果存在重复交易日")
            if dates[0] != summary.window_start or dates[-1] != summary.window_end:
                raise ReviewSelfCheckError(
                    f"{label} 窗口 [{summary.window_start}, {summary.window_end}] "
                    f"与日结果 [{dates[0]}, {dates[-1]}] 不一致"
                )

        # 3. 末日收益率 = 汇总收益率
        last_strategy = points[-1].strategy_pct if points else 0.0
        last_stock = points[-1].stock_pct if points else 0.0
        if abs(last_strategy - summary.strategy_return_pct) > SELF_CHECK_TOLERANCE:
            raise ReviewSelfCheckError(
                f"{label} 末日 strategy_pct {last_strategy} "
                f"与汇总 strategy_return_pct {summary.strategy_return_pct} 不一致"
            )
        if abs(last_stock - summary.stock_return_pct) > SELF_CHECK_TOLERANCE:
            raise ReviewSelfCheckError(
                f"{label} 末日 stock_pct {last_stock} "
                f"与汇总 stock_return_pct {summary.stock_return_pct} 不一致"
            )

        # 4. 复算最大回撤 = 汇总最大回撤
        strategy_drawdown = _max_drawdown_from_pct([point.strategy_pct for point in points])
        stock_drawdown = _max_drawdown_from_pct([point.stock_pct for point in points])
        if abs(strategy_drawdown - summary.max_drawdown_pct) > SELF_CHECK_TOLERANCE:
            raise ReviewSelfCheckError(
                f"{label} 复算回撤 {strategy_drawdown} "
                f"与汇总 max_drawdown_pct {summary.max_drawdown_pct} 不一致"
            )
        if abs(stock_drawdown - summary.stock_max_drawdown_pct) > SELF_CHECK_TOLERANCE:
            raise ReviewSelfCheckError(
                f"{label} 复算股票回撤 {stock_drawdown} "
                f"与汇总 stock_max_drawdown_pct {summary.stock_max_drawdown_pct} 不一致"
            )

        # 5. 卖出笔数与胜率
        trades = session.execute(
            select(ReviewStrategyTrade.direction, ReviewStrategyTrade.return_pct).where(
                ReviewStrategyTrade.summary_id == summary.id
            )
        ).all()
        sells = [trade for trade in trades if trade.direction == "sell"]
        wins = [trade for trade in sells if (trade.return_pct or 0) > 0]
        if len(sells) != summary.trade_count:
            raise ReviewSelfCheckError(
                f"{label} 卖出交易 {len(sells)} 笔与 trade_count {summary.trade_count} 不一致"
            )
        if len(wins) != summary.win_count:
            raise ReviewSelfCheckError(
                f"{label} 盈利卖出 {len(wins)} 笔与 win_count {summary.win_count} 不一致"
            )
        expected_rate = summary.win_count / summary.trade_count if summary.trade_count else 0.0
        if abs(expected_rate - summary.win_rate) > SELF_CHECK_TOLERANCE:
            raise ReviewSelfCheckError(
                f"{label} win_count/trade_count={expected_rate} 与 win_rate {summary.win_rate} 不一致"
            )

    return len(rows)
