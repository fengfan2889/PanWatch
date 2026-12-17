"""通达信全市场财务包 `gpcwYYYYMMDD.dat` 解析。

文件头是 `<hIIHLL`（20 字节）：报告期在偏移 2、条数是 4 字节、末尾还有 4 字节保留位。
网上流传的 `<hIH3L` 把条数当 2 字节，会在大文件上整体错位。

Example:
    result = parse_gpcw_file(Path("gpcw20260930.dat"))
    result.rows["601138"][0]  # 基本每股收益
"""

# region imports
from __future__ import annotations

import logging
import math
import struct
from dataclasses import dataclass, field
from pathlib import Path

from src.modules.review.parsers import TdxFormatError
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)

GPCW_HEADER = struct.Struct("<hIIHLL")
GPCW_INDEX = struct.Struct("<6sBI")
FLOAT_COUNT = 658
RECORD_SIZE = FLOAT_COUNT * 4
INDEX_SIZE = GPCW_INDEX.size
HEADER_SIZE = GPCW_HEADER.size
# endregion


@dataclass(frozen=True)
class GpcwParseResult:
    """一个报告期的财务快照。

    Attributes:
        report_period: `YYYYMMDD` 报告期。
        rows: `{6 位代码: 658 个 float 或 None}`；NaN / ±Inf 转 None。
        skipped_rows: 整行全 0 或全 None 的代码，通常是指数行或空占位行。
        is_placeholder: 文件只有 20 字节，尚未披露该报告期。
    """

    report_period: str = ""
    rows: dict[str, tuple[float | None, ...]] = field(default_factory=dict)
    skipped_rows: list[str] = field(default_factory=list)
    is_placeholder: bool = False


def _clean(value: float) -> float | None:
    """把不可用的 float32 转成 None，不补 0。"""
    if math.isnan(value) or math.isinf(value):
        return None
    return float(value)


def parse_gpcw_bytes(raw: bytes) -> GpcwParseResult:
    """解析财务包字节内容。

    Args:
        raw (bytes): 完整文件字节。

    Returns:
        GpcwParseResult: 解析结果。

    Raises:
        TdxFormatError: 头部字段不合法、长度自检失败、索引偏移越界。
    """
    if len(raw) < HEADER_SIZE:
        raise TdxFormatError(f"财务包长度 {len(raw)} 小于头部 {HEADER_SIZE}")
    if len(raw) == HEADER_SIZE:
        return GpcwParseResult(is_placeholder=True)

    marker, report_period, count, index_size, record_size, _reserved = GPCW_HEADER.unpack_from(raw)
    if marker != 1 or index_size != INDEX_SIZE or record_size != RECORD_SIZE:
        raise TdxFormatError(
            f"财务包头部不合法: marker={marker} index={index_size} record={record_size}"
        )
    expected = HEADER_SIZE + count * (INDEX_SIZE + RECORD_SIZE)
    if len(raw) != expected:
        raise TdxFormatError(f"财务包长度 {len(raw)} != 期望 {expected}")

    result = GpcwParseResult(report_period=str(report_period))
    for position in range(count):
        offset = HEADER_SIZE + position * INDEX_SIZE
        code_bytes, terminator, record_offset = GPCW_INDEX.unpack_from(raw, offset)
        if terminator != 0:
            raise TdxFormatError(f"索引项 {position} 的结束符不是 0")
        code = code_bytes.decode("ascii", errors="replace").strip("\x00")
        if record_offset < HEADER_SIZE + count * INDEX_SIZE:
            raise TdxFormatError(f"{code} 的记录偏移 {record_offset} 落在索引区")

        values = struct.unpack_from(f"<{FLOAT_COUNT}f", raw, record_offset)
        cleaned = tuple(_clean(value) for value in values)
        # 指数行与空行都是整行无值：按「值」判定，避免 000001 误伤平安银行。
        if all(value is None or value == 0 for value in cleaned):
            result.skipped_rows.append(code)
            continue
        result.rows[code] = cleaned

    LOGGER.debug("财务包 %s 解析出 %d 行，跳过 %d 行", report_period, len(result.rows), len(result.skipped_rows))
    return result


def parse_gpcw_file(path: Path) -> GpcwParseResult:
    """读取并解析一个财务包文件。

    Args:
        path (Path): `.dat` 文件路径。

    Returns:
        GpcwParseResult: 解析结果。

    Raises:
        TdxFormatError: 读取失败或格式不符。
    """
    try:
        raw = path.read_bytes()
    except OSError as exc:
        raise TdxFormatError(f"读取 {path} 失败：{exc}") from exc
    return parse_gpcw_bytes(raw)
