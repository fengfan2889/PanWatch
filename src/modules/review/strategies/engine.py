"""7 个复盘策略的信号计算与等比前复权。

信号只依赖价格序列，不访问数据库；同一份输入必须得到同一份输出，
这样策略结果可以按标的单独重算。

Example:
    signals = compute_signals(bars, scores)
    signals["score_total"][-1]
"""

# region imports
from __future__ import annotations

import logging
from dataclasses import dataclass
from enum import Enum

from src.modules.review.parsers.day import DayBar
from src.modules.review.parsers.gbbq import DividendEvent
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)

STRATEGY_CODES = (
    "dual_ma", "long_ma", "short_ma", "boll", "macd", "kdj", "score_total",
)
STOP_MODES = ("strict", "normal", "none")
STOP_RATIOS = {"strict": 0.05, "normal": 0.10, "none": None}
BUY_SCORE = 3
SELL_SCORE = -3
# endregion


class Signal(str, Enum):
    """策略在某一日的动作。"""

    BUY = "buy"
    SELL = "sell"
    NONE = "none"


@dataclass(frozen=True)
class Quote:
    """带复权价与评分的一日行情。"""

    trade_date: str
    close: float
    close_adj: float
    open_adj: float
    score: int = 0
    open: float = 0.0
    limit_status: str = ""


def apply_qfq(bars: list[DayBar], events: list[DividendEvent]) -> list[Quote]:
    """按事件日倒序累乘因子，生成前复权序列。

    除权因子只依赖前一交易日收盘价；事件无对应行情时跳过并告警，
    不中断整只票的计算。

    Args:
        bars (list[DayBar]): 不复权日线。
        events (list[DividendEvent]): 除权除息事件。

    Returns:
        list[Quote]: 含复权价与原始价的行情序列。
    """
    close_by_date = {bar.trade_date: bar.close for bar in bars}
    factor_by_date: dict[str, float] = {}
    for event in sorted(events, key=lambda item: item.ex_date, reverse=True):
        dates_before = [date for date in close_by_date if date < event.ex_date]
        if not dates_before:
            LOGGER.warning("事件 %s 之前无行情，跳过", event.ex_date)
            continue
        p0 = close_by_date[max(dates_before)]
        if p0 <= 0:
            LOGGER.warning("事件 %s 的前收 %s 非法，跳过", event.ex_date, p0)
            continue
        numerator = p0 - event.cash_per_share + event.rights_price * event.rights_ratio
        denominator = 1 + event.bonus_ratio + event.rights_ratio
        if denominator <= 0:
            continue
        factor_by_date[event.ex_date] = numerator / (p0 * denominator)

    ordered = sorted(bars, key=lambda item: item.trade_date)

    # 一字板判定只用于成交顺延；没有逐笔涨跌停价文件时，以「四价合一 + 相对前收
    # 达到约涨跌停幅度」为准。阈值放宽到 9.5% 是为了兼容主板 10% 与小数舍入。
    limit_statuses = [""] * len(ordered)
    prior_close = 0.0
    for index, bar in enumerate(ordered):
        one_word = bar.high == bar.low == bar.open == bar.close
        if one_word and prior_close > 0 and bar.close >= prior_close * 1.095:
            limit_statuses[index] = "up"
        elif one_word and prior_close > 0 and bar.close <= prior_close * 0.905:
            limit_statuses[index] = "down"
        prior_close = bar.close

    quotes: list[Quote] = []
    cumulative = 1.0
    # 前复权锚定最新价：某日的因子只作用于它之前的交易日，
    # 因此必须倒序累乘，除权日当天及其后才保持原始价。
    for index in range(len(ordered) - 1, -1, -1):
        bar = ordered[index]
        quotes.append(
            Quote(
                trade_date=bar.trade_date,
                close=bar.close,
                close_adj=bar.close * cumulative,
                open_adj=bar.open * cumulative,
                open=bar.open,
                limit_status=limit_statuses[index],
            )
        )
        cumulative *= factor_by_date.get(bar.trade_date, 1.0)
    quotes.reverse()
    return quotes


def _sma(values: list[float], window: int) -> list[float | None]:
    """简单均线，窗口不足处为 None。"""
    result: list[float | None] = []
    running = 0.0
    for index, value in enumerate(values):
        running += value
        if index >= window:
            running -= values[index - window]
        result.append(running / window if index >= window - 1 else None)
    return result


def _ema(values: list[float], window: int) -> list[float]:
    """指数均线。"""
    alpha = 2 / (window + 1)
    previous = values[0] if values else 0.0
    result: list[float] = []
    for value in values:
        previous = alpha * value + (1 - alpha) * previous
        result.append(previous)
    return result


def _rsi(values: list[float], window: int = 14) -> list[float | None]:
    """RSI，窗口不足处为 None。"""
    result: list[float | None] = [None] * len(values)
    if len(values) <= window:
        return result
    gains = [max(values[i] - values[i - 1], 0.0) for i in range(1, len(values))]
    losses = [max(values[i - 1] - values[i], 0.0) for i in range(1, len(values))]
    avg_gain = sum(gains[:window]) / window
    avg_loss = sum(losses[:window]) / window
    for index in range(window, len(values)):
        if index > window:
            avg_gain = (avg_gain * (window - 1) + gains[index - 1]) / window
            avg_loss = (avg_loss * (window - 1) + losses[index - 1]) / window
        result[index] = 100.0 if avg_loss == 0 else 100 - 100 / (1 + avg_gain / avg_loss)
    return result


def _cross(fast: list[float | None], slow: list[float | None]) -> list[Signal]:
    """均线金叉 / 死叉。"""
    result = [Signal.NONE] * len(fast)
    for index in range(1, len(fast)):
        if None in (fast[index], slow[index], fast[index - 1], slow[index - 1]):
            continue
        previous = fast[index - 1] - slow[index - 1]  # type: ignore[operator]
        current = fast[index] - slow[index]  # type: ignore[operator]
        if previous <= 0 < current:
            result[index] = Signal.BUY
        elif previous >= 0 > current:
            result[index] = Signal.SELL
    return result


def compute_signals(
    quotes: list[Quote],
    scores: list[int] | None = None,
) -> dict[str, list[Signal]]:
    """计算 7 个策略在每一日的信号。

    Args:
        quotes (list[Quote]): 按日期升序的复权行情。
        scores (list[int] | None): 每日综合评分；缺省用 0。

    Returns:
        dict[str, list[Signal]]: `{策略码: 每日信号}`。
    """
    closes = [quote.close_adj for quote in quotes]
    if not closes:
        return {code: [] for code in STRATEGY_CODES}

    scores = scores or [0] * len(quotes)
    ma5, ma20, ma60, ma120 = (_sma(closes, window) for window in (5, 20, 60, 120))
    ema12, ema26 = _ema(closes, 12), _ema(closes, 26)
    dif = [fast - slow for fast, slow in zip(ema12, ema26)]
    dea = _ema(dif, 9)
    macd_hist = [(fast - slow) * 2 for fast, slow in zip(dif, dea)]

    rsi = _rsi(closes)
    signals: dict[str, list[Signal]] = {
        "dual_ma": _cross(ma5, ma60),
        "long_ma": _cross(ma20, ma120),
        "short_ma": _cross(ma5, ma20),
        "macd": _cross(dif, dea),
    }

    boll = [Signal.NONE] * len(quotes)
    for index in range(20, len(quotes)):
        window = closes[index - 19 : index + 1]
        mean = sum(window) / len(window)
        variance = sum((value - mean) ** 2 for value in window) / len(window)
        sigma = variance**0.5
        if closes[index] < mean - 2 * sigma:
            boll[index] = Signal.BUY
        elif closes[index] > mean + 2 * sigma:
            boll[index] = Signal.SELL
        if mean > 0 and closes[index - 1] / mean < 1 and closes[index] / mean >= 1:
            boll[index] = Signal.SELL
    signals["boll"] = boll

    kdj = [Signal.NONE] * len(quotes)
    k_values: list[float] = []
    d_values: list[float] = []
    for index, quote in enumerate(quotes):
        start = max(0, index - 8)
        window_high = max(item.close_adj for item in quotes[start : index + 1])
        window_low = min(item.close_adj for item in quotes[start : index + 1])
        rsv = 50.0 if window_high == window_low else (quote.close_adj - window_low) / (window_high - window_low) * 100
        k = (2 * k_values[-1] + rsv) / 3 if k_values else rsv
        d = (2 * d_values[-1] + k) / 3 if d_values else k
        if k_values and ((k_values[-1] <= d_values[-1] and k > d) or (k_values[-1] >= d_values[-1] and k < d)):
            kdj[index] = Signal.BUY if k > d else Signal.SELL
        k_values.append(k)
        d_values.append(d)
    signals["kdj"] = kdj

    score_signals = [Signal.NONE] * len(quotes)
    for index, score in enumerate(scores):
        if score >= BUY_SCORE:
            score_signals[index] = Signal.BUY
        elif score <= SELL_SCORE:
            score_signals[index] = Signal.SELL
    signals["score_total"] = score_signals

    LOGGER.debug("计算 %d 个策略 × %d 日信号", len(STRATEGY_CODES), len(quotes))
    return signals
