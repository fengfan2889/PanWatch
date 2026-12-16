"""K线和技术指标采集器 - 基于腾讯 API（更稳定）"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import threading
import time

from src.platform.marketdata.collectors.market_http import fetch_source
from src.platform.marketdata.models import MARKETS, MarketCode

logger = logging.getLogger(__name__)


def get_market_data():
    """惰性 import,避免包未装/循环 import 影响本模块加载。"""
    from src.platform.marketdata.marketdata_client import get_market_data as _g
    return _g()


# 调用来源标记统一在 market_http(全项目共享一个 contextvar)。
# 保留 kline_source 名称,兼容已有调用方(schedulers 等)。
kline_source = fetch_source


# ── K线按市场状态缓存 ──────────────────────────────────────────────────────
# 日K一天只定稿一次,但调度任务每轮都逐只重新联网拉,批量突发很容易触发限流。
# 缓存按市场状态分三档:盘中短 TTL、收盘后 30 分钟观察期短 TTL、观察期后活到下一开盘。
# 缓存只在本进程内存,服务重启会清空;这是为了削峰,不是持久化日K存储。
_KLINE_CACHE: dict[str, tuple[float, int, list["KlineData"]]] = {}

# 180 秒(3 分钟):盘中最后一根 K 线仍会随成交变化,太短会打爆源,太长会明显滞后。
_KLINE_TTL_TRADING_S = 180

# 收盘后 30 分钟内供应商可能修正最后一根K线或结算价,先沿用盘中短 TTL 观察;
# 30 分钟后数据视为定稿,改用「下一开盘」作为失效点,避免整夜反复请求。
_POST_CLOSE_GRACE_S = 30 * 60

# 1800 秒(30 分钟):仅作兜底。交易日历不可用时不能无限缓存,否则停牌复牌/节假日可能用到陈旧数据。
_KLINE_TTL_CLOSED_S = 1800

# 失败负缓存:源短暂故障(Server disconnected/限流)时,冷却窗口内不再联网。
# 复活的批量消费者(entry_candidates/strategy_engine/backtest/组合归因)会并发地
# 对同一批标的取数,空结果若不缓存则每个消费者每轮都重复打爆数据源。
_FAIL_UNTIL: dict[str, float] = {}

# 60 秒(1 分钟):交易时段短冷却,便于尽快重试瞬时故障。
_FAIL_COOLDOWN_S = 60.0

# 900 秒(15 分钟):收盘后数据已定稿,失败/不足时拉长冷却,避免批量任务反复刷屏。
_FAIL_COOLDOWN_CLOSED_S = 900.0


def _fail_cooldown(market: MarketCode) -> float:
    """取数失败/不足时的冷却时长:交易时段短(尽快重试),收盘后长(重试无意义且易刷屏)。"""
    try:
        md = MARKETS.get(market)
        if md and md.is_trading_time():
            return _FAIL_COOLDOWN_S
    except Exception:
        pass
    return _FAIL_COOLDOWN_CLOSED_S


# 同标的并发合并:同一 cache_key 的并发取数串行化,只联网一次,其余复用缓存。
_FETCH_LOCKS: dict[str, threading.Lock] = {}
_FETCH_LOCKS_GUARD = threading.Lock()


def _get_fetch_lock(cache_key: str) -> threading.Lock:
    """返回某 cache_key 的取数锁(进程内复用),用于合并同标的并发请求。"""
    with _FETCH_LOCKS_GUARD:
        lk = _FETCH_LOCKS.get(cache_key)
        if lk is None:
            lk = threading.Lock()
            _FETCH_LOCKS[cache_key] = lk
        return lk


def _utc_now() -> datetime:
    """统一取 UTC 时钟，便于测试固定时间。"""
    return datetime.now(timezone.utc)


def _kline_cache_ttl(market: MarketCode) -> float:
    """按市场状态返回 K 线缓存秒数。

    盘中及收盘后 30 分钟观察期用短 TTL；观察期结束后到下一开盘前用长 TTL。

    Args:
        market (MarketCode): 市场代码，用于取本地时区和交易时段。

    Returns:
        float: 缓存有效秒数。交易日历不可用时使用兜底 TTL。
    """
    try:
        md = MARKETS.get(market)
        if md and md.is_trading_time():
            return _KLINE_TTL_TRADING_S

        from src.platform.scheduling.trading_calendar import (
            market_status,
            next_eligible_time,
            trading_sessions,
        )

        now = _utc_now()

        # 收盘后 30 分钟内仍可能修正最后一根 K 线，不能立刻切到长缓存。
        # 午间休市不算「收盘后」，trade_calendar 会返回 break，直接进入下一开盘逻辑。
        if market_status(market, now) == "after_hours":
            local = now.astimezone(md.get_tz()) if md is not None else now
            sessions = trading_sessions(market, local.date())
            if sessions:
                close_at = datetime.combine(local.date(), sessions[-1].end, tzinfo=local.tzinfo)
                if local < close_at + timedelta(seconds=_POST_CLOSE_GRACE_S):
                    return _KLINE_TTL_TRADING_S

        opening = next_eligible_time(market, now, trading_hours_only=True)
        if opening is not None:
            # 1 秒下限：恰好卡在开盘边界时不能返回 0，否则每个消费者都会重新打数据源。
            return max(1.0, (opening - now).total_seconds())
    except Exception as exc:
        logger.debug("计算下一开盘时间失败，K线缓存走兜底 TTL market=%s: %s", market, exc)
    return _KLINE_TTL_CLOSED_S


def clear_kline_cache() -> None:
    """清空 K线内存缓存与失败冷却标记(测试隔离用)。"""
    _KLINE_CACHE.clear()
    _FAIL_UNTIL.clear()


def get_index_klines(index_code: str, market: MarketCode, days: int = 120) -> list[KlineData]:
    """取大盘/指数日K:走 marketdata 包 index_klines(INDEX_SECID 显式映射,未映射如美股指数
    → 空列表,fail-soft;见 packages/marketdata/src/marketdata/client.py)。
    """
    try:
        bars = get_market_data().index_klines(index_code, market=market.value, days=days)
    except Exception as e:
        logger.debug(f"指数K线获取失败 {index_code}: {e}")
        return []
    return [
        KlineData(date=b.date, open=b.open, close=b.close, high=b.high, low=b.low, volume=b.volume)
        for b in bars
    ]


@dataclass
class KlineData:
    """K线数据"""

    date: str
    open: float
    close: float
    high: float
    low: float
    volume: float


@dataclass
class TechnicalIndicators:
    """技术指标"""

    # 均线
    ma5: float | None = None
    ma10: float | None = None
    ma20: float | None = None
    ma60: float | None = None
    # MACD
    macd_dif: float | None = None
    macd_dea: float | None = None
    macd_hist: float | None = None
    macd_cross: str | None = None  # 仅交叉事件窗口内为金叉/死叉，不再表示长期状态
    macd_cross_days: int | None = None  # 距离最近一次交叉的交易日数，交叉当日计为 1
    macd_alignment: str | None = None  # DIF在DEA上方/下方，窗口外的状态描述
    macd_hist_trend: str | None = None  # MACD柱体最近 3 日方向：上行/下行/持平
    macd_hist_reversal: str | None = None  # MACD柱体最近 5 日局部反转
    # RSI
    rsi6: float | None = None
    rsi12: float | None = None
    rsi24: float | None = None
    # KDJ
    kdj_k: float | None = None
    kdj_d: float | None = None
    kdj_j: float | None = None
    kdj_cross: str | None = None  # 仅在交叉当日与次日为金叉/死叉
    kdj_cross_days: int | None = None  # 距离最近一次 K/D 穿越的交易日数
    kdj_alignment: str | None = None  # K在D上方/下方，交叉窗口外的状态描述
    kdj_spread: float | None = None  # K-D 差值，正负表示当前多头/空头排列
    kdj_spread_trend: str | None = None  # 开口扩大/开口收缩
    kdj_spread_reversal: str | None = None  # 开口最近 5 日局部反转：顶部反转/底部反转
    # 布林带
    boll_upper: float | None = None
    boll_mid: float | None = None
    boll_lower: float | None = None
    boll_width: float | None = None  # 带宽百分比
    boll_trend: str | None = None  # 上行趋势/下行趋势
    # 量能
    volume_ratio: float | None = None  # 量比（今日成交量/5日均量）
    volume_ma5: float | None = None
    volume_ma10: float | None = None
    volume_trend: str | None = None  # 放量/缩量/平量
    # 涨跌幅
    change_5d: float | None = None
    change_20d: float | None = None
    # 振幅
    amplitude: float | None = None  # 今日振幅
    amplitude_avg5: float | None = None  # 5日平均振幅
    # 波动率(ATR)
    atr: float | None = None  # 平均真实波幅(绝对值)
    atr_pct: float | None = None  # ATR / 最新收盘 * 100(相对波动率%)
    # 支撑压力（多级别）
    support_s: float | None = None  # 短期支撑（5日）
    support_m: float | None = None  # 中期支撑（20日）
    support_l: float | None = None  # 长期支撑（60日）
    resistance_s: float | None = None  # 短期压力
    resistance_m: float | None = None  # 中期压力
    resistance_l: float | None = None  # 长期压力
    # 兼容旧字段
    support: float | None = None
    resistance: float | None = None
    # K线形态
    kline_pattern: str | None = None  # 十字星/锤子线/吞没等


def _calculate_ma(closes: list[float], period: int) -> float | None:
    if len(closes) < period:
        return None
    return sum(closes[-period:]) / period


def _ema(data: list[float], period: int) -> list[float]:
    """计算 EMA"""
    if not data:
        return []
    result = [data[0]]
    multiplier = 2 / (period + 1)
    for price in data[1:]:
        result.append((price - result[-1]) * multiplier + result[-1])
    return result


def _calculate_atr(klines: list[KlineData], period: int = 14) -> float | None:
    """计算 ATR(平均真实波幅)。

    TR = max(high-low, |high-prevClose|, |low-prevClose|)。
    与本模块其它指标一致,取最近 period 个 TR 的简单均值(非 Wilder 递归平滑),
    便于复现与手算校验。

    需要至少 period+1 根 K 线(才能算出 period 个含前收的 TR);
    数据不足或异常一律返回 None,不抛异常(fail-soft)。
    """
    try:
        if not klines or len(klines) < period + 1:
            return None
        trs: list[float] = []
        for i in range(1, len(klines)):
            cur = klines[i]
            prev_close = klines[i - 1].close
            tr = max(
                cur.high - cur.low,
                abs(cur.high - prev_close),
                abs(cur.low - prev_close),
            )
            trs.append(tr)
        if len(trs) < period:
            return None
        return sum(trs[-period:]) / period
    except Exception:
        return None


def _calculate_macd(
    closes: list[float], fast: int = 12, slow: int = 26, signal: int = 9
) -> tuple[list[float], list[float], list[float]] | None:
    """计算 MACD，返回完整序列用于判断交叉"""
    if len(closes) < slow + signal:
        return None

    ema_fast = _ema(closes, fast)
    ema_slow = _ema(closes, slow)
    dif = [f - s for f, s in zip(ema_fast, ema_slow)]
    dea = _ema(dif, signal)
    macd_hist = [(d - e) * 2 for d, e in zip(dif, dea)]
    return dif, dea, macd_hist


def _calculate_rsi(closes: list[float], period: int) -> float | None:
    """计算 RSI"""
    if len(closes) < period + 1:
        return None

    gains = []
    losses = []
    for i in range(1, len(closes)):
        change = closes[i] - closes[i - 1]
        if change > 0:
            gains.append(change)
            losses.append(0)
        else:
            gains.append(0)
            losses.append(abs(change))

    # 使用最近 period 天计算
    avg_gain = sum(gains[-period:]) / period
    avg_loss = sum(losses[-period:]) / period

    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100 - (100 / (1 + rs))


def _calculate_kdj(
    klines: list[KlineData], n: int = 9, m1: int = 3, m2: int = 3
) -> tuple[list[float], list[float], list[float]] | None:
    """计算 KDJ，返回完整序列"""
    if len(klines) < n:
        return None

    k_values = []
    d_values = []
    j_values = []

    for i in range(n - 1, len(klines)):
        period_klines = klines[i - n + 1 : i + 1]
        highest = max(k.high for k in period_klines)
        lowest = min(k.low for k in period_klines)
        close = klines[i].close

        if highest == lowest:
            rsv = 50
        else:
            rsv = (close - lowest) / (highest - lowest) * 100

        if not k_values:
            k = 50
            d = 50
        else:
            k = (2 / 3) * k_values[-1] + (1 / 3) * rsv
            d = (2 / 3) * d_values[-1] + (1 / 3) * k

        j = 3 * k - 2 * d

        k_values.append(k)
        d_values.append(d)
        j_values.append(j)

    return k_values, d_values, j_values


def _calculate_boll(
    closes: list[float], period: int = 20, num_std: int = 2
) -> tuple[float, float, float, float] | None:
    """计算布林带：上轨、中轨、下轨、带宽"""
    if len(closes) < period:
        return None

    recent = closes[-period:]
    mid = sum(recent) / period
    variance = sum((x - mid) ** 2 for x in recent) / period
    std = variance**0.5

    upper = mid + num_std * std
    lower = mid - num_std * std
    width = (upper - lower) / mid * 100 if mid > 0 else 0

    return upper, mid, lower, width


def _kdj_spread_trend(
    k_values: list[float],
    d_values: list[float],
    lookback: int = 3,
    min_gap: float = 5.0,
) -> str | None:
    """判断 K/D 线间距最近是否持续放大或收缩。

    只比较绝对值，方向由 kdj_spread 的正负单独表达。用窗口内峰值与整体
    变化幅度过滤噪声，这样从大开口收敛到贴近零轴仍能识别为收缩；只要求
    最新间距足够大时会漏掉这类收敛末段。

    Args:
        k_values (list[float]): K 值序列，按时间从旧到新排列。
        d_values (list[float]): D 值序列，与 k_values 等长。
        lookback (int): 参与判断的交易日数，默认 3。
        min_gap (float): 窗口内有效开口及整体变化的阈值，默认 5。
    Returns:
        str | None: "开口扩大"、"开口收缩"，不成立时为 None。
    """
    if lookback < 2 or len(k_values) < lookback or len(d_values) < lookback:
        return None

    gaps = [abs(k - d) for k, d in zip(k_values[-lookback:], d_values[-lookback:])]
    if max(gaps) < min_gap or abs(gaps[-1] - gaps[0]) < min_gap:
        return None
    if all(b > a for a, b in zip(gaps, gaps[1:])):
        return "开口扩大"
    if all(b < a for a, b in zip(gaps, gaps[1:])):
        return "开口收缩"
    return None


def _kdj_spread_reversal(
    k_values: list[float],
    d_values: list[float],
    window: int = 5,
    min_gap: float = 5.0,
) -> str | None:
    """按最近五根 K/D 间距识别严格的两扩两缩 / 两缩两扩局部反转。

    与 ``_hist_reversal`` 同构，但作用在 ``|K-D|`` 上：间距冲到局部高点后
    连续收缩意味着动能衰减，触底后连续放大意味着动能重新聚集。任一相邻
    相等都不构成反转；只要求窗口峰值足够大，不要求首末差值，否则一个
    完整反转（首末高度接近）会被误过滤掉。

    Args:
        k_values (list[float]): K 值序列，按时间从旧到新排列。
        d_values (list[float]): D 值序列，与 k_values 等长。
        window (int): 参与判断的交易日数，默认 5，必须为不小于 5 的奇数。
        min_gap (float): 窗口内峰值阈值，默认 5。
    Returns:
        str | None: "顶部反转"（两扩两缩）、"底部反转"（两缩两扩），不成立时为 None。
    """
    if window < 5 or window % 2 == 0 or len(k_values) < window or len(d_values) < window:
        return None
    gaps = [abs(k - d) for k, d in zip(k_values[-window:], d_values[-window:])]
    if max(gaps) < min_gap:
        return None
    center = window // 2
    expanding = all(b > a for a, b in zip(gaps[: center + 1], gaps[1 : center + 1]))
    contracting = all(b < a for a, b in zip(gaps[center:], gaps[center + 1 :]))
    if expanding and contracting:
        return "顶部反转"
    contracting_first = all(b < a for a, b in zip(gaps[: center + 1], gaps[1 : center + 1]))
    expanding_after = all(b > a for a, b in zip(gaps[center:], gaps[center + 1 :]))
    if contracting_first and expanding_after:
        return "底部反转"
    return None


def _boll_trend(closes: list[float], period: int = 20, lookback: int = 3) -> str | None:
    """按中轨斜率与收盘价的反向位置判断布林带趋势。

    中轨斜率提供趋势信息，收盘价相对中轨的位置提供均值回归信息。
    上行趋势但价格仍在中轨下方视为回踩，下行趋势但价格仍在中轨上方视为反弹，
    两者组合才给出趋势标签，避免与均线排列评分同向重复。

    Args:
        closes (list[float]): 收盘价序列，按时间从旧到新排列。
        period (int): 中轨周期，默认 20。
        lookback (int): 中轨斜率的观察交易日数，默认 3。
    Returns:
        str | None: "上行趋势"、"下行趋势"，不一致或数据不足时为 None。
    """
    if period <= 1 or lookback < 2 or len(closes) < period + lookback - 1:
        return None

    mids = [
        sum(closes[i - period + 1 : i + 1]) / period
        for i in range(period - 1, len(closes))
    ]
    trail = mids[-lookback:]
    if all(b > a for a, b in zip(trail, trail[1:])) and closes[-1] < mids[-1]:
        return "上行趋势"
    if all(b < a for a, b in zip(trail, trail[1:])) and closes[-1] > mids[-1]:
        return "下行趋势"
    return None


def _detect_kline_pattern(klines: list[KlineData]) -> str | None:
    """检测 K 线形态"""
    if len(klines) < 2:
        return None

    curr = klines[-1]
    prev = klines[-2]

    body = abs(curr.close - curr.open)
    upper_shadow = curr.high - max(curr.close, curr.open)
    lower_shadow = min(curr.close, curr.open) - curr.low
    total_range = curr.high - curr.low

    if total_range == 0:
        return None

    body_ratio = body / total_range

    # 十字星：实体很小
    if body_ratio < 0.1:
        if upper_shadow > body * 2 and lower_shadow > body * 2:
            return "十字星"
        elif upper_shadow > body * 3:
            return "倒T字"
        elif lower_shadow > body * 3:
            return "T字线"

    # 锤子线：下影线很长，实体在上方
    if lower_shadow > body * 2 and upper_shadow < body * 0.5:
        if curr.close > curr.open:
            return "锤子线(阳)"
        else:
            return "锤子线(阴)"

    # 倒锤子：上影线很长
    if upper_shadow > body * 2 and lower_shadow < body * 0.5:
        if curr.close > curr.open:
            return "倒锤子(阳)"
        else:
            return "射击之星"

    # 吞没形态
    prev_body = abs(prev.close - prev.open)
    if body > prev_body * 1.5:
        if prev.close < prev.open and curr.close > curr.open:  # 前阴后阳
            if curr.close > prev.open and curr.open < prev.close:
                return "看涨吞没"
        elif prev.close > prev.open and curr.close < curr.open:  # 前阳后阴
            if curr.open > prev.close and curr.close < prev.open:
                return "看跌吞没"

    # 大阳线/大阴线
    if body_ratio > 0.7:
        change_pct = (curr.close - curr.open) / curr.open * 100 if curr.open > 0 else 0
        if change_pct > 3:
            return "大阳线"
        elif change_pct < -3:
            return "大阴线"

    return None


def _find_cross_days(
    series1: list[float], series2: list[float], cross_type: str
) -> int | None:
    """找到最近一次交叉距今的天数"""
    if len(series1) < 2 or len(series2) < 2:
        return None

    for i in range(len(series1) - 2, -1, -1):
        if cross_type == "金叉":
            # 金叉：series1 从下方穿越 series2
            if series1[i] <= series2[i] and series1[i + 1] > series2[i + 1]:
                return len(series1) - 1 - i
        else:
            # 死叉：series1 从上方穿越 series2
            if series1[i] >= series2[i] and series1[i + 1] < series2[i + 1]:
                return len(series1) - 1 - i

    return None


def _detect_cross_within_window(
    dif: list[float], dea: list[float], window: int = 2
) -> tuple[str | None, int | None]:
    """判断最新一根 K 线是否仍处在交叉事件窗口内。

    金叉 / 死叉只在 DIF 真正穿越 DEA 时成立，交叉当日及之后 window 根 K 线
    算作窗口；窗口外返回 None，避免长期状态被反复当成新信号。
    天数沿用 _find_cross_days 的口径：交叉当日为 1，之后每根 +1。

    Args:
        dif: DIF 序列，按时间从旧到新排列。
        dea: DEA 序列，与 dif 等长。
        window: 交叉后继续计入信号的交易日数，默认 2。
    Returns:
        (交叉类型, 距今交易日数)。无交叉时两项均为 None；
        最近交叉在窗口外时交叉类型为 None、天数仍有值。
    """
    if len(dif) < 2 or len(dea) < 2:
        return None, None

    for i in range(len(dif) - 2, -1, -1):
        golden = dif[i] <= dea[i] and dif[i + 1] > dea[i + 1]
        death = dif[i] >= dea[i] and dif[i + 1] < dea[i + 1]
        if not (golden or death):
            continue
        days = len(dif) - 1 - i
        kind = "金叉" if golden else "死叉"
        return (kind, days) if days - 1 <= window else (None, days)

    return None, None


def _kdj_cross(k_values: list[float], d_values: list[float]) -> tuple[str | None, int | None]:
    """KDJ 金叉/死叉:只在交叉当日(k)与次日(k+1)有效。

    K/D 是平滑序列,交叉后第三根起两线已经明显分离,继续计分等于把旧事件
    当成新信号反复加分。MACD 仍沿用 2 日窗口(_detect_cross_within_window 默认值)。

    Args:
        k_values: K 值序列,按时间从旧到新排列。
        d_values: D 值序列,与 k_values 等长。
    Returns:
        (交叉类型, 距今交易日数)。交叉当日为 1、次日为 2;第三根起类型为
        None,天数仍保留供调用方展示。
    """
    return _detect_cross_within_window(k_values, d_values, window=1)


def _hist_trend(hist: list[float], lookback: int = 3) -> str | None:
    """按最近三根 MACD柱体判定严格趋势方向。

    只看数值增减，不看零轴位置：负值区递增同样是上行，正值区递减同样是下行。
    相等或非严格单调归为持平，数据不足返回 None。

    Args:
        hist: MACD柱体序列，按时间从旧到新排列。
        lookback: 参与判断的交易日数，默认 3。
    Returns:
        "上行"、"下行"、"持平"，数据不足时为 None。
    """
    if lookback < 2 or len(hist) < lookback:
        return None
    values = hist[-lookback:]
    if all(b > a for a, b in zip(values, values[1:])):
        return "上行"
    if all(b < a for a, b in zip(values, values[1:])):
        return "下行"
    return "持平"


def _hist_reversal(hist: list[float], window: int = 5) -> str | None:
    """按最近五根 MACD柱体识别严格的两上两下 / 两下两上局部反转。

    这是柱体自身的局部形态，不比较价格是否创新高/新低，因此不等同于
    顶部背离或底部背离。任一相邻相等都不构成反转。

    Args:
        hist: MACD柱体序列，按时间从旧到新排列。
        window: 参与判断的交易日数，默认 5。
    Returns:
        "上行反转"（局部顶）、"下行反转"（局部底），不成立时为 None。
    """
    if window < 5 or window % 2 == 0 or len(hist) < window:
        return None
    values = hist[-window:]
    center = window // 2
    rising = all(b > a for a, b in zip(values[: center + 1], values[1 : center + 1]))
    falling = all(b < a for a, b in zip(values[center:], values[center + 1 :]))
    if rising and falling:
        return "上行反转"
    falling_first = all(b < a for a, b in zip(values[: center + 1], values[1 : center + 1]))
    rising_after = all(b > a for a, b in zip(values[center:], values[center + 1 :]))
    if falling_first and rising_after:
        return "下行反转"
    return None


class KlineCollector:
    """K线数据采集器（腾讯 API）"""

    def __init__(self, market: MarketCode):
        self.market = market

    def get_klines(self, symbol: str, days: int = 60) -> list[KlineData]:
        """获取日K线数据。

        正缓存(按市场状态 TTL)+ 同标的并发合并(只联网一次)+ 失败负缓存
        (源短暂故障时冷却窗口内不再联网),避免多消费者并发把数据源打爆。
        """
        cache_key = f"{self.market.value}:{symbol}"
        need = max(1, int(days or 1))

        # 1) 快路径:命中新鲜正缓存,无需加锁
        hit = self._cache_hit(cache_key, need)
        if hit is not None:
            return hit

        # 2) 同标的并发合并:仅一个线程实际联网,其余等待后复用结果
        with _get_fetch_lock(cache_key):
            hit = self._cache_hit(cache_key, need)
            if hit is not None:
                return hit

            now = time.time()
            # 3) 负缓存:刚失败过的标的,冷却窗口内返回陈旧/空,不再联网
            if now < _FAIL_UNTIL.get(cache_key, 0.0):
                stale = _KLINE_CACHE.get(cache_key)
                bars = stale[2] if stale else []
                return bars[-need:] if len(bars) > need else bars

            klines = self._fetch_all_sources(symbol, days)
            if klines and len(klines) >= need:
                # 成功且条数足够:固化正缓存并清除冷却标记
                _KLINE_CACHE[cache_key] = (now, len(klines), list(klines))
                _FAIL_UNTIL.pop(cache_key, None)
            else:
                # 空 或 拿到部分但不足 need(常见:HK 腾讯不足 + eastmoney 补全失败,
                # 正缓存因 count<need 永不命中 → 每轮重打补全源刷屏)→ 固化冷却。
                # 部分结果仍缓存下来,冷却窗口内直接服务,避免反复联网。
                if klines:
                    _KLINE_CACHE[cache_key] = (now, len(klines), list(klines))
                _FAIL_UNTIL[cache_key] = now + _fail_cooldown(self.market)
            return klines[-need:] if len(klines) > need else klines

    def _cache_hit(self, cache_key: str, need: int) -> list[KlineData] | None:
        """命中新鲜正缓存(TTL 内且条数足够)则返回切片,否则 None。"""
        cached = _KLINE_CACHE.get(cache_key)
        if (
            cached
            and (time.time() - cached[0]) < _kline_cache_ttl(self.market)
            and cached[1] >= need
        ):
            bars = cached[2]
            return bars[-need:] if len(bars) > need else bars
        return None

    def _fetch_all_sources(self, symbol: str, days: int) -> list[KlineData]:
        """走 marketdata 包取数(不含缓存/合并逻辑):Engine 按 DataSource 优先级 +
        min_count 取数(条数不足则换源/取最长,tencent → stooq(US) / eastmoney(CN/HK))。
        """
        need = (max(10, min(days, 30)) if self.market == MarketCode.US
                else (max(120, int(days * 0.6)) if self.market in (MarketCode.CN, MarketCode.HK) else 1))
        want = min(max(days, 3000), 20000) if self.market in (MarketCode.CN, MarketCode.HK) else days
        bars = get_market_data().klines(symbol, market=self.market.value, days=want, min_count=need)
        return [KlineData(date=b.date, open=b.open, close=b.close, high=b.high,
                          low=b.low, volume=b.volume) for b in bars]

    def get_technical_indicators(
        self, symbol: str = "", klines: list[KlineData] | None = None
    ) -> TechnicalIndicators:
        """计算技术指标(可传入已取的 klines 复用,避免重复联网)。"""
        if klines is None:
            klines = self.get_klines(symbol, days=120)

        if not klines:
            return TechnicalIndicators()

        closes = [k.close for k in klines]
        volumes = [k.volume for k in klines]

        # 均线
        ma5 = _calculate_ma(closes, 5)
        ma10 = _calculate_ma(closes, 10)
        ma20 = _calculate_ma(closes, 20)
        ma60 = _calculate_ma(closes, 60)

        # MACD
        macd_result = _calculate_macd(closes)
        macd_dif, macd_dea, macd_hist = None, None, None
        macd_cross, macd_cross_days = None, None
        macd_alignment, macd_hist_trend, macd_hist_reversal = None, None, None
        if macd_result:
            dif_list, dea_list, hist_list = macd_result
            macd_dif = dif_list[-1]
            macd_dea = dea_list[-1]
            macd_hist = hist_list[-1]
            # 金叉/死叉按真实穿越事件判断，仅最近两日内有效
            macd_cross, macd_cross_days = _detect_cross_within_window(dif_list, dea_list)
            # 相对位置只用于窗口外的状态描述，不参与交叉评分
            if macd_dif > macd_dea:
                macd_alignment = "DIF在DEA上方"
            elif macd_dif < macd_dea:
                macd_alignment = "DIF在DEA下方"
            macd_hist_trend = _hist_trend(hist_list)
            macd_hist_reversal = _hist_reversal(hist_list)

        # RSI
        rsi6 = _calculate_rsi(closes, 6)
        rsi12 = _calculate_rsi(closes, 12)
        rsi24 = _calculate_rsi(closes, 24)

        # KDJ
        kdj_k, kdj_d, kdj_j = None, None, None
        kdj_cross, kdj_cross_days = None, None
        kdj_alignment = None
        kdj_spread, kdj_spread_trend, kdj_spread_reversal = None, None, None
        kdj_result = _calculate_kdj(klines)
        if kdj_result:
            k_list, d_list, j_list = kdj_result
            kdj_k = k_list[-1]
            kdj_d = d_list[-1]
            kdj_j = j_list[-1]
            kdj_spread = kdj_k - kdj_d
            kdj_spread_trend = _kdj_spread_trend(k_list, d_list)
            kdj_spread_reversal = _kdj_spread_reversal(k_list, d_list)
            # 与 MACD 同为事件口径，但 KDJ 只在交叉当日与次日计分
            kdj_cross, kdj_cross_days = _kdj_cross(k_list, d_list)
            kdj_alignment = "K在D上方" if kdj_k > kdj_d else "K在D下方"

        # 布林带
        boll_upper, boll_mid, boll_lower, boll_width = None, None, None, None
        boll_trend = None
        boll_result = _calculate_boll(closes)
        if boll_result:
            boll_upper, boll_mid, boll_lower, boll_width = boll_result
            boll_trend = _boll_trend(closes)

        # 量能分析
        volume_ma5 = _calculate_ma(volumes, 5) if volumes else None
        volume_ma10 = _calculate_ma(volumes, 10) if volumes else None
        volume_ratio = None
        volume_trend = None
        if volumes and volume_ma5 and volume_ma5 > 0:
            volume_ratio = volumes[-1] / volume_ma5
            if volume_ratio > 1.5:
                volume_trend = "放量"
            elif volume_ratio < 0.7:
                volume_trend = "缩量"
            else:
                volume_trend = "平量"

        # 涨跌幅
        change_5d = None
        change_20d = None
        if len(closes) >= 6:
            change_5d = (closes[-1] - closes[-6]) / closes[-6] * 100
        if len(closes) >= 21:
            change_20d = (closes[-1] - closes[-21]) / closes[-21] * 100

        # 振幅
        amplitude = None
        amplitude_avg5 = None
        if klines:
            curr = klines[-1]
            if curr.low > 0:
                amplitude = (curr.high - curr.low) / curr.low * 100
            if len(klines) >= 5:
                amps = []
                for k in klines[-5:]:
                    if k.low > 0:
                        amps.append((k.high - k.low) / k.low * 100)
                if amps:
                    amplitude_avg5 = sum(amps) / len(amps)

        # ATR(波动率):个股自身波动基准,供自适应异动判定使用
        atr = _calculate_atr(klines, period=14)
        atr_pct = None
        if atr is not None and closes and closes[-1]:
            atr_pct = round(atr / closes[-1] * 100, 2)

        # 多级支撑压力位
        support_s, support_m, support_l = None, None, None
        resistance_s, resistance_m, resistance_l = None, None, None
        if len(klines) >= 5:
            support_s = min(k.low for k in klines[-5:])
            resistance_s = max(k.high for k in klines[-5:])
        if len(klines) >= 20:
            support_m = min(k.low for k in klines[-20:])
            resistance_m = max(k.high for k in klines[-20:])
        if len(klines) >= 60:
            support_l = min(k.low for k in klines[-60:])
            resistance_l = max(k.high for k in klines[-60:])

        # 兼容旧字段
        support = support_m
        resistance = resistance_m

        # K线形态
        kline_pattern = _detect_kline_pattern(klines)

        return TechnicalIndicators(
            ma5=ma5,
            ma10=ma10,
            ma20=ma20,
            ma60=ma60,
            macd_dif=macd_dif,
            macd_dea=macd_dea,
            macd_hist=macd_hist,
            macd_cross=macd_cross,
            macd_cross_days=macd_cross_days,
            macd_alignment=macd_alignment,
            macd_hist_trend=macd_hist_trend,
            macd_hist_reversal=macd_hist_reversal,
            rsi6=rsi6,
            rsi12=rsi12,
            rsi24=rsi24,
            kdj_k=kdj_k,
            kdj_d=kdj_d,
            kdj_j=kdj_j,
            kdj_cross=kdj_cross,
            kdj_cross_days=kdj_cross_days,
            kdj_alignment=kdj_alignment,
            kdj_spread=kdj_spread,
            kdj_spread_trend=kdj_spread_trend,
            kdj_spread_reversal=kdj_spread_reversal,
            boll_upper=boll_upper,
            boll_mid=boll_mid,
            boll_lower=boll_lower,
            boll_width=boll_width,
            boll_trend=boll_trend,
            volume_ratio=volume_ratio,
            volume_ma5=volume_ma5,
            volume_ma10=volume_ma10,
            volume_trend=volume_trend,
            change_5d=change_5d,
            change_20d=change_20d,
            amplitude=amplitude,
            amplitude_avg5=amplitude_avg5,
            atr=atr,
            atr_pct=atr_pct,
            support_s=support_s,
            support_m=support_m,
            support_l=support_l,
            resistance_s=resistance_s,
            resistance_m=resistance_m,
            resistance_l=resistance_l,
            support=support,
            resistance=resistance,
            kline_pattern=kline_pattern,
        )

    def get_kline_summary(self, symbol: str) -> dict:
        """获取 K 线摘要（用于 prompt 和前端展示）"""
        klines = self.get_klines(symbol, days=120)
        if not klines:
            return {"error": "无K线数据"}
        indicators = self.get_technical_indicators(klines=klines)

        # 最近5日表现
        recent_5 = klines[-5:] if len(klines) >= 5 else klines
        up_days = sum(
            1
            for i, k in enumerate(recent_5)
            if i > 0 and k.close > recent_5[i - 1].close
        )

        # 趋势判断
        trend = "数据不足"
        if indicators.ma5 and indicators.ma10 and indicators.ma20:
            if indicators.ma5 > indicators.ma10 > indicators.ma20:
                trend = "多头排列"
            elif indicators.ma5 < indicators.ma10 < indicators.ma20:
                trend = "空头排列"
            else:
                trend = "均线交织"

        # MACD 状态：只展示交叉事件或当前相对位置，不回填“金叉(N日)”避免重复计分
        macd_status = indicators.macd_cross or indicators.macd_alignment or "无数据"

        # RSI 状态
        rsi_status = None
        if indicators.rsi6 is not None:
            if indicators.rsi6 > 80:
                rsi_status = "超买"
            elif indicators.rsi6 > 70:
                rsi_status = "偏强"
            elif indicators.rsi6 < 20:
                rsi_status = "超卖"
            elif indicators.rsi6 < 30:
                rsi_status = "偏弱"
            else:
                rsi_status = "中性"

        # KDJ 状态
        kdj_status = None
        kdj_state = indicators.kdj_cross or indicators.kdj_alignment
        if kdj_state:
            if indicators.kdj_j is not None and indicators.kdj_j > 100:
                kdj_status = f"{kdj_state}/超买"
            elif indicators.kdj_j is not None and indicators.kdj_j < 0:
                kdj_status = f"{kdj_state}/超卖"
            else:
                kdj_status = kdj_state

        # 布林带状态
        boll_status = None
        last_close = klines[-1].close if klines else None
        if last_close and indicators.boll_upper and indicators.boll_lower:
            if last_close > indicators.boll_upper:
                boll_status = "突破上轨"
            elif last_close < indicators.boll_lower:
                boll_status = "跌破下轨"
            elif indicators.boll_width:
                if indicators.boll_width < 5:
                    boll_status = "收口窄幅"
                elif indicators.boll_width > 15:
                    boll_status = "开口放大"
                else:
                    boll_status = "正常波动"

        last_date = klines[-1].date if klines else None
        now = datetime.now(timezone.utc).isoformat()

        return {
            # meta
            "timeframe": "1d",
            "computed_at": now,
            "asof": last_date,
            "period_start": klines[0].date,
            "period_end": last_date,
            "params": {
                "ma": [5, 10, 20, 60],
                "macd": {"fast": 12, "slow": 26, "signal": 9},
                "rsi": {"periods": [6, 12, 24]},
                "kdj": {"n": 9, "m1": 3, "m2": 3},
                "boll": {"period": 20, "num_std": 2},
                "support_resistance": {"windows": [5, 20, 60]},
            },
            "last_close": last_close,
            "recent_5_up": up_days,
            "trend": trend,
            # MACD
            "macd_status": macd_status,
            "macd_cross": indicators.macd_cross,
            "macd_cross_days": indicators.macd_cross_days,
            "macd_alignment": indicators.macd_alignment,
            "macd_hist": indicators.macd_hist,
            "macd_hist_trend": indicators.macd_hist_trend,
            "macd_hist_reversal": indicators.macd_hist_reversal,
            # RSI
            "rsi6": indicators.rsi6,
            "rsi_status": rsi_status,
            # KDJ
            "kdj_k": indicators.kdj_k,
            "kdj_d": indicators.kdj_d,
            "kdj_j": indicators.kdj_j,
            "kdj_status": kdj_status,
            "kdj_cross": indicators.kdj_cross,
            "kdj_cross_days": indicators.kdj_cross_days,
            "kdj_alignment": indicators.kdj_alignment,
            "kdj_spread": indicators.kdj_spread,
            "kdj_spread_trend": indicators.kdj_spread_trend,
            "kdj_spread_reversal": indicators.kdj_spread_reversal,
            # 布林带
            "boll_upper": indicators.boll_upper,
            "boll_mid": indicators.boll_mid,
            "boll_lower": indicators.boll_lower,
            "boll_width": indicators.boll_width,
            "boll_status": boll_status,
            "boll_trend": indicators.boll_trend,
            # 量能
            "volume_ratio": indicators.volume_ratio,
            "volume_trend": indicators.volume_trend,
            # 均线
            "ma5": indicators.ma5,
            "ma10": indicators.ma10,
            "ma20": indicators.ma20,
            "ma60": indicators.ma60,
            # 涨跌幅
            "change_5d": indicators.change_5d,
            "change_20d": indicators.change_20d,
            # 振幅
            "amplitude": indicators.amplitude,
            "amplitude_avg5": indicators.amplitude_avg5,
            # 波动率(ATR)
            "atr": indicators.atr,
            "atr_pct": indicators.atr_pct,
            # 多级支撑压力
            "support_s": indicators.support_s,
            "support_m": indicators.support_m,
            "support_l": indicators.support_l,
            "resistance_s": indicators.resistance_s,
            "resistance_m": indicators.resistance_m,
            "resistance_l": indicators.resistance_l,
            # 兼容旧字段
            "support": indicators.support,
            "resistance": indicators.resistance,
            # K线形态
            "kline_pattern": indicators.kline_pattern,
        }
