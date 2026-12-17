"""上传前的新鲜度判定。

日线以指数末条日期为市场基线（个股停牌不能代表全市场），
财务以 `gpcw.txt` 里 `字节数 > 164` 的最大报告期为服务端基线。
界面控件的文本只用于触发与确认，不参与这些判定。

Example:
    report = check_freshness(
        {"600000": "2026-12-08"},
        "2026-12-09",
        ["2026-12-08", "2026-12-09"],
    )
    report.items["600000"].value
"""

# region imports
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from enum import Enum

from src.modules.review.parsers import TdxFormatError
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)

PLACEHOLDER_ZIP_BYTES = 164
# endregion


class FreshnessState(str, Enum):
    """个股日线相对市场基线的状态。"""

    FRESH = "fresh"
    LAG_1D = "lag_1d"
    LAG_ND = "lag_nd"
    SUSPENDED = "suspended"
    UNKNOWN = "unknown"


@dataclass(frozen=True)
class FreshnessItem:
    """单个标的的判定结果。"""

    stock_key: str
    last_date: str
    state: FreshnessState
    lag_days: int


@dataclass(frozen=True)
class FreshnessReport:
    """一次新鲜度判定的完整结果。"""

    baseline_date: str
    items: dict[str, FreshnessItem] = field(default_factory=dict)

    @property
    def stale_keys(self) -> list[str]:
        """需要补数的标的，按 lag_1d、lag_nd 排序。"""
        order = {FreshnessState.LAG_1D: 0, FreshnessState.LAG_ND: 1}
        return sorted(
            (key for key, item in self.items.items() if item.state in order),
            key=lambda key: (order[self.items[key].state], -self.items[key].lag_days, key),
        )


def check_freshness(
    per_stock_last: dict[str, str],
    baseline_date: str,
    trading_dates: list[str],
    suspend_threshold: int = 5,
) -> FreshnessReport:
    """按交易日序列判定每个标的是否落后。

    Args:
        per_stock_last: `{stockKey: 本地末条日期}`。
        baseline_date: 市场基线日期，取指数文件的最大末条日期。
        trading_dates: 升序交易日序列，用来把日期差换成交易日差。
        suspend_threshold (int): 落后超过这个交易日数且期间无记录即视为停牌。

    Returns:
        FreshnessReport: 判定结果。

    Raises:
        TdxFormatError: 基线不在交易日序列中。
    """
    if not baseline_date:
        return FreshnessReport(baseline_date="")
    # 全市场扫描有数千个标的，线性 list.index 会放大成平方级耗时。
    date_index = {trade_date: index for index, trade_date in enumerate(trading_dates)}
    if baseline_date not in date_index:
        raise TdxFormatError(f"基线 {baseline_date} 不在传入的交易日序列中")

    baseline_index = date_index[baseline_date]
    items: dict[str, FreshnessItem] = {}
    for stock_key, last_date in per_stock_last.items():
        if last_date == baseline_date:
            state, lag = FreshnessState.FRESH, 0
        elif not last_date:
            state, lag = FreshnessState.UNKNOWN, -1
        elif last_date not in date_index:
            # 末条日期早于窗口起点说明长期无记录；晚于基线则是异常数据。
            if last_date < trading_dates[0]:
                state, lag = FreshnessState.SUSPENDED, baseline_index + 1
            else:
                state, lag = FreshnessState.UNKNOWN, -1
        else:
            lag = baseline_index - date_index[last_date]
            if lag == 1:
                state = FreshnessState.LAG_1D
            elif lag <= suspend_threshold:
                state = FreshnessState.LAG_ND
            else:
                state = FreshnessState.SUSPENDED

        items[stock_key] = FreshnessItem(
            stock_key=stock_key, last_date=last_date, state=state, lag_days=lag
        )

    LOGGER.debug("新鲜度判定完成：基线 %s，%d 个标的", baseline_date, len(items))
    return FreshnessReport(baseline_date=baseline_date, items=items)


def parse_gpcw_manifest(text: str) -> list[tuple[str, int]]:
    """解析 `gpcw.txt`，返回服务端可用报告期。

    164 字节的 zip 没有条目，是「该报告期还没披露」的占位；清单里的 md5
    不能校验本地文件——客户端下载后会重打包 zip，条目时间戳会变。

    Args:
        text (str): `gpcw.txt` 全文。

    Returns:
        list[tuple[str, int]]: `(YYYYMMDD, 清单字节数)`，按报告期降序。
    """
    periods: list[tuple[str, int]] = []
    for line in text.splitlines():
        parts = line.strip().split(",")
        if len(parts) != 3 or not parts[0].startswith("gpcw") or not parts[0].endswith(".zip"):
            continue
        period = parts[0][4:12]
        try:
            size = int(parts[2])
        except ValueError:
            continue
        if size > PLACEHOLDER_ZIP_BYTES and len(period) == 8 and period.isdigit():
            periods.append((period, size))
    return sorted(periods, reverse=True)


def missing_report_periods(server_periods: list[str], local_periods: list[str]) -> list[str]:
    """列出服务端有、本地 `.dat` 还没有（或是 20 字节占位）的报告期。

    Args:
        server_periods: 从 `gpcw.txt` 读到的可用报告期。
        local_periods: 本地 `gpcw*.dat` 中 `size > 20` 的报告期。

    Returns:
        list[str]: 需要下载的报告期，升序。
    """
    local = set(local_periods)
    return sorted(period for period in server_periods if period not in local)
