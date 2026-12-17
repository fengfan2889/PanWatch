"""通达信个股扩展指标 `gpsh/gpsz/gpbjXXXXXX.dat` 解析。

13 字节一条：指标编号(uint8) + 日期(uint32) + 两个 float。
编号到业务含义没有公开映射，原样保留，不做臆测命名。

Example:
    series = parse_gpsh_file(Path("gpsh601138.dat"))
    series[1][0].trade_date
"""

# region imports
from __future__ import annotations

import logging
import struct
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from src.modules.review.parsers import TdxFormatError
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)

EXT_RECORD = struct.Struct("<BIff")
EXT_RECORD_SIZE = EXT_RECORD.size
# endregion


@dataclass(frozen=True)
class ExtensionPoint:
    """单个指标在某一天的两个值。"""

    trade_date: str
    primary: float
    secondary: float


def parse_gpsh_bytes(raw: bytes) -> dict[int, list[ExtensionPoint]]:
    """解析扩展指标字节内容，按指标编号分组并按日期升序排列。

    Args:
        raw (bytes): 完整文件字节。

    Returns:
        dict[int, list[ExtensionPoint]]: `{指标编号: 数据点列表}`。

    Raises:
        TdxFormatError: 长度不对齐或日期非法。
    """
    if len(raw) % EXT_RECORD_SIZE:
        raise TdxFormatError(f"扩展指标长度 {len(raw)} 不是 {EXT_RECORD_SIZE} 的整数倍")

    series: dict[int, list[ExtensionPoint]] = {}
    for indicator, raw_date, primary, secondary in EXT_RECORD.iter_unpack(raw):
        try:
            trade_date = datetime.strptime(str(raw_date), "%Y%m%d").strftime("%Y-%m-%d")
        except ValueError as exc:
            raise TdxFormatError(f"扩展指标 {indicator} 日期非法：{raw_date}") from exc
        series.setdefault(indicator, []).append(
            ExtensionPoint(trade_date=trade_date, primary=float(primary), secondary=float(secondary))
        )

    for points in series.values():
        points.sort(key=lambda point: point.trade_date)
    LOGGER.debug("扩展指标解析出 %d 类", len(series))
    return series


def parse_gpsh_file(path: Path) -> dict[int, list[ExtensionPoint]]:
    """读取并解析一个扩展指标文件。

    Args:
        path (Path): 文件路径。

    Returns:
        dict[int, list[ExtensionPoint]]: 按编号分组的序列。

    Raises:
        TdxFormatError: 读取失败或格式不符。
    """
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise TdxFormatError(f"读取 {path} 失败：{exc}") from exc
    return parse_gpsh_bytes(raw)
