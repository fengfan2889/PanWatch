"""综合评分实现（与前端 `frontend/src/lib/kline-scorer.ts` 对齐）。

评分是七组互斥规则的加权和，范围 -9~+9。前端负责展示文案，
本模块只产出稳定的 key / delta / action，前后端一致性由共享 fixture 锁定。

Example:
    suggestion = build_kline_score(KlineScoreInput(trend="多头排列"), holding=False)
    suggestion.score
"""

# region imports
from __future__ import annotations

from dataclasses import dataclass, field
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
BUY_THRESHOLD = 3
SELL_THRESHOLD = -3
# endregion


@dataclass(frozen=True)
class EvidenceItem:
    """一条评分依据。"""

    key: str
    delta: int
    tag: str | None = None


@dataclass(frozen=True)
class ScoreSuggestion:
    """评分结果。"""

    score: int
    action: str
    evidence: list[EvidenceItem] = field(default_factory=list)
    tags: tuple[str, ...] = ()


@dataclass(frozen=True)
class KlineScoreInput:
    """评分输入，字段与前端 `KlineSummaryData` 一一对应。"""

    trend: str = ""
    macd_status: str = ""
    macd_hist_trend: str = ""
    macd_hist_reversal: str = ""
    rsi_status: str = ""
    kdj_cross: str = ""
    kdj_spread: float | None = None
    kdj_spread_trend: str = ""
    kdj_spread_reversal: str = ""
    boll_status: str = ""
    boll_trend: str = ""
    volume_trend: str = ""
    last_close: float | None = None
    support: float | None = None
    resistance: float | None = None


def build_kline_score(data: KlineScoreInput, holding: bool) -> ScoreSuggestion:
    """按前端同一套规则计算评分与动作。

    Args:
        data (KlineScoreInput): 当日指标摘要。
        holding (bool): 当前是否持仓；影响末档动作（add/hold 与 avoid）。

    Returns:
        ScoreSuggestion: 评分、动作与依据。
    """
    evidence: list[EvidenceItem] = []
    tags: list[str] = []

    def add(key: str, delta: int = 0, tag: str | None = None) -> None:
        evidence.append(EvidenceItem(key=key, delta=delta, tag=tag))
        if tag:
            tags.append(tag)

    # 趋势
    if "多头" in data.trend:
        add("trendBull", 2, "bullish")
    elif "空头" in data.trend:
        add("trendBear", -2, "bearish")
    elif "交织" in data.trend:
        add("trendMixed")

    # MACD：交叉事件优先于柱体方向，方向优先于反转。
    if "金叉" in data.macd_status:
        add("macdGolden", 2, "macdGolden")
    elif "死叉" in data.macd_status:
        add("macdDeath", -2, "macdDeath")
    elif data.macd_hist_trend == "上行":
        add("macdHistUp", 1)
    elif data.macd_hist_trend == "下行":
        add("macdHistDown", -1)
    elif data.macd_hist_reversal == "上行反转":
        add("macdHistReversalUp", -1)
    elif data.macd_hist_reversal == "下行反转":
        add("macdHistReversalDown", 1)

    if "超卖" in data.rsi_status:
        add("rsiOversold", 1, "rsiOversold")
    elif "偏强" in data.rsi_status:
        add("rsiStrong", 1, "rsiStrong")
    elif "超买" in data.rsi_status:
        add("rsiOverbought", -1, "rsiOverbought")
    elif "偏弱" in data.rsi_status:
        add("rsiWeak", -1, "rsiWeak")
    elif "中性" in data.rsi_status:
        add("rsiNeutral")

    if data.kdj_cross == "金叉":
        add("kdjGolden", 1, "kdjGolden")
    elif data.kdj_cross == "死叉":
        add("kdjDeath", -1, "kdjDeath")
    elif data.kdj_spread_trend and data.kdj_spread is not None:
        bullish = data.kdj_spread >= 0
        if data.kdj_spread_trend == "开口扩大":
            add("kdjSpreadExpandBull" if bullish else "kdjSpreadExpandBear", 1 if bullish else -1)
        else:
            add("kdjSpreadContractBull" if bullish else "kdjSpreadContractBear", -1 if bullish else 1)
    elif data.kdj_spread_reversal == "顶部反转":
        add("kdjSpreadTopReversal", -1, "kdjTopReversal")
    elif data.kdj_spread_reversal == "底部反转":
        add("kdjSpreadBottomReversal", 1, "kdjBottomReversal")

    # BOLL：2σ 外按均值回归计分，避免与「接近压力」互相抵消。
    if "突破上轨" in data.boll_status:
        add("bollUpper", -1, "bollUpper")
    elif "跌破下轨" in data.boll_status:
        add("bollLower", 1, "bollLower")
    elif data.boll_trend == "上行趋势":
        add("bollUpTrend", 1)
    elif data.boll_trend == "下行趋势":
        add("bollDownTrend", -1)

    if "放量" in data.volume_trend:
        add("volumeUp", 1, "volumeUp")
    elif "缩量" in data.volume_trend:
        add("volumeDown", -1, "volumeDown")

    if data.last_close is not None and data.support is not None and data.support > 0:
        if data.last_close <= data.support * 1.02:
            add("nearSupport", 1, "nearSupport")
    if data.last_close is not None and data.resistance is not None and data.resistance > 0:
        if data.last_close >= data.resistance * 0.98:
            add("nearResistance", -1, "nearResistance")

    score = sum(item.delta for item in evidence)
    if holding:
        if score >= 3:
            action = "add"
        elif score >= 1:
            action = "hold"
        elif score <= -3:
            action = "sell"
        elif score <= -1:
            action = "reduce"
        else:
            action = "watch"
    else:
        if score >= 3:
            action = "buy"
        elif score <= -2:
            action = "avoid"
        else:
            action = "watch"

    return ScoreSuggestion(score=score, action=action, evidence=evidence, tags=tuple(dict.fromkeys(tags)))
