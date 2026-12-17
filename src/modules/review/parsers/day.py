"""通达信 `.day` 日线文件解析。

每条记录 32 字节、无文件头，价格按「分」存、指数成交量按「手」存。
指数价格的单位同样是 0.01 点，早期实现曾按「点」直接读，会产生 100 倍错误。

Example:
    result = parse_day_file(Path("sh600000.day"), "600000", "sh", "stock")
    print(result.last_date)
"""

# region imports
from __future__ import annotations

import logging
import struct
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from src.modules.review.parsers import TdxFormatError
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)

DAY_RECORD = struct.Struct("<IIIIIfII")
DAY_RECORD_SIZE = DAY_RECORD.size
_TAIL_RECORDS = 32
# endregion


@dataclass(frozen=True)
class DayBar:
    """一根日线。

    Attributes:
        trade_date (str): `YYYY-MM-DD`。
        open (float): 开盘价（元 / 点位）。
        high (float): 最高价（元 / 点位）。
        low (float): 最低价（元 / 点位）。
        close (float): 收盘价（元 / 点位）。
        amount (float): 成交额（元），float32 只有约 7 位有效数字。
        volume (int): 成交量（股）；指数原始值是手，解析时已 ×100。
    """

    trade_date: str
    open: float
    high: float
    low: float
    close: float
    amount: float
    volume: int


@dataclass(frozen=True)
class DayParseResult:
    """一次 `.day` 解析的产出。

    Attributes:
        bars: 按日期升序排列的日线。
        first_date: 首条交易日。
        last_date: 末条交易日；空文件时为空串。
        warnings: 记录级告警（不阻断导入）。
    """

    bars: list[DayBar] = field(default_factory=list)
    first_date: str = ""
    last_date: str = ""
    warnings: list[str] = field(default_factory=list)


def _to_iso(raw: int) -> str:
    """把 `YYYYMMDD` 整数转成 `YYYY-MM-DD`。

    Args:
        raw (int): 例如 20261209。

    Returns:
        str: `2026-12-09`。

    Raises:
        TdxFormatError: 日期不是合法的 `YYYYMMDD`。
    """
    try:
        return datetime.strptime(str(raw), "%Y%m%d").strftime("%Y-%m-%d")
    except ValueError as exc:
        raise TdxFormatError(f"非法日期编码 {raw}") from exc


def parse_day_bytes(
    raw: bytes,
    stock_key: str,
    stock_type: str,
    *,
    reject_unknown_price: bool = True,
) -> DayParseResult:
    """解析 `.day` 字节内容。

    Args:
        raw (bytes): 完整文件字节。
        stock_key (str): `sh600000` 一类的统一键，只用于告警文本。
        stock_type (str): `stock` 或 `index`，决定成交量是否从手折算成股。
        reject_unknown_price (bool): 价格为 0 时是否丢弃该条。

    Returns:
        DayParseResult: 解析结果与告警。

    Raises:
        TdxFormatError: 长度不是 32 的整数倍，或日期无法解析。
    """
    if len(raw) % DAY_RECORD_SIZE:
        raise TdxFormatError(
            f"{stock_key} 长度 {len(raw)} 不是 {DAY_RECORD_SIZE} 的整数倍"
        )

    bars: list[DayBar] = []
    warnings: list[str] = []
    previous_date = ""
    volume_factor = 100 if stock_type == "index" else 1

    for index, values in enumerate(DAY_RECORD.iter_unpack(raw)):
        raw_date, o, h, low, c, amount, volume, _reserved = values
        trade_date = _to_iso(raw_date)

        # 停牌日不落记录；若出现倒序，说明文件被外部工具改过，直接拒绝而不是猜测顺序。
        if previous_date and trade_date < previous_date:
            raise TdxFormatError(
                f"{stock_key} 第 {index} 条日期 {trade_date} 早于上一条 {previous_date}"
            )
        previous_date = trade_date

        if reject_unknown_price and (o == 0 or c == 0):
            warnings.append(f"{trade_date} 开盘或收盘为 0，已跳过")
            continue

        bars.append(
            DayBar(
                trade_date=trade_date,
                open=o / 100,
                high=h / 100,
                low=low / 100,
                close=c / 100,
                amount=float(amount),
                volume=int(volume) * volume_factor,
            )
        )

    if warnings:
        LOGGER.warning("%s 解析出 %d 条告警：%s", stock_key, len(warnings), warnings[:3])
    return DayParseResult(
        bars=bars,
        first_date=bars[0].trade_date if bars else "",
        last_date=bars[-1].trade_date if bars else "",
        warnings=warnings,
    )


def read_day_last_date(path: Path, stock_key: str = "") -> str:
    """只读文件尾部记录，返回最后一条有效交易日。

    同步前扫描要对全市场数千个 `.day` 文件取末条日期；整文件解析会把
    数百万条记录都转换成对象，导致「立即同步」长时间没有反馈。这里只读
    末尾若干条记录，跳过零价无效记录；尾部全部无效时再回退整文件解析。

    Args:
        path (Path): `.day` 文件路径。
        stock_key (str): 统一键，仅用于告警文本。

    Returns:
        str: `YYYY-MM-DD`，空文件或没有有效记录时为空串。

    Raises:
        TdxFormatError: 文件读取失败、长度不对齐或日期非法。
    """
    label = stock_key or path.name
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise TdxFormatError(f"读取 {path} 失败: {exc}") from exc
    if size == 0:
        return ""
    if size % DAY_RECORD_SIZE:
        raise TdxFormatError(f"{label} 长度 {size} 不是 {DAY_RECORD_SIZE} 的整数倍")

    record_count = min(size // DAY_RECORD_SIZE, _TAIL_RECORDS)
    try:
        with path.open("rb") as handle:
            handle.seek(size - record_count * DAY_RECORD_SIZE)
            raw = handle.read(record_count * DAY_RECORD_SIZE)
    except OSError as exc:
        raise TdxFormatError(f"读取 {path} 失败: {exc}") from exc

    for values in reversed(list(DAY_RECORD.iter_unpack(raw))):
        raw_date, o, _h, _l, c, _amount, _volume, _reserved = values
        if o == 0 or c == 0:
            continue
        return _to_iso(raw_date)

    try:
        return parse_day_bytes(path.read_bytes(), label, "stock").last_date
    except OSError as exc:
        raise TdxFormatError(f"读取 {path} 失败: {exc}") from exc


def parse_day_file(
    path: Path,
    stock_key: str,
    stock_type: str,
) -> DayParseResult:
    """读取并解析一个 `.day` 文件。

    Args:
        path (Path): 文件路径。
        stock_key (str): 统一键，仅用于告警文本。
        stock_type (str): `stock` 或 `index`。

    Returns:
        DayParseResult: 解析结果。

    Raises:
        TdxFormatError: 文件读取失败或格式不符。
    """
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise TdxFormatError(f"读取 {path} 失败：{exc}") from exc
    return parse_day_bytes(raw, stock_key, stock_type)
