"""复盘文件解析器测试。

用合成字节覆盖格式边界，另外在客户端文件存在时做一次真实文件校验。

Example:
    python -m pytest tests/test_review_parsers.py -v
"""

# region imports
from __future__ import annotations

import math
import struct
from datetime import datetime
from pathlib import Path

import pytest

from src.modules.review.parsers import TdxFormatError
from src.modules.review.parsers.day import (
    DAY_RECORD_SIZE,
    DayBar,
    parse_day_bytes,
    read_day_last_date,
)
from src.modules.review.parsers.gpcw import (
    FLOAT_COUNT,
    GPCW_HEADER,
    GPCW_INDEX,
    RECORD_SIZE,
    parse_gpcw_bytes,
)
from src.modules.review.parsers.gbbq import parse_gbbq_bytes
from src.modules.review.parsers.gpsh import EXT_RECORD, parse_gpsh_bytes
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
TDX_ROOT = Path(r"C:\zd_zsone\vipdoc")
REAL_DAY = TDX_ROOT / "sh" / "lday" / "sh000001.day"
REAL_GPCW = TDX_ROOT / "cw" / "gpcw20260930.dat"
REAL_GBBQ = TDX_ROOT.parent / "T0002" / "hq_cache" / "gbbq"
# endregion


def _day_record(date: int, close_yuan: float, volume: int, amount: float = 1_000_000.0) -> bytes:
    """构造一条 32 字节日线，价格按分写入。"""
    cents = round(close_yuan * 100)
    return struct.pack(
        "<IIIIIfII", date, cents, cents, cents, cents, amount, volume, 0
    )


def test_个股日线价格除以100且成交量保持股():
    """个股 `.day` 的价格是分、成交量是股，不能做 100 倍折算。"""
    raw = _day_record(20261209, 37.28, 117_723_680)
    result = parse_day_bytes(raw, "601138", "stock")

    assert result.bars[0] == DayBar(
        trade_date="2026-12-09",
        open=37.28,
        high=37.28,
        low=37.28,
        close=37.28,
        amount=1_000_000.0,
        volume=117_723_680,
    )


def test_指数日线同样除以100且成交量从手折成股():
    """指数价格是 0.01 点、成交量是手，二者口径与个股不同。"""
    raw = _day_record(20261209, 3635.07, 434_697_901)
    result = parse_day_bytes(raw, "sh000001", "index")

    assert result.bars[0].close == pytest.approx(3635.07)
    assert result.bars[0].volume == 434_697_901 * 100


def test_日长度不对齐与日期倒序都被拒绝():
    """半截记录与倒序文件都必须整文件拒绝，不能静默跳过。"""
    with pytest.raises(TdxFormatError):
        parse_day_bytes(b"\x00" * (DAY_RECORD_SIZE - 1), "601138", "stock")

    raw = _day_record(20261210, 10.0, 100) + _day_record(20261209, 11.0, 100)
    with pytest.raises(TdxFormatError):
        parse_day_bytes(raw, "601138", "stock")


def test_末条日期只读尾部并跳过零价记录(tmp_path: Path):
    """同步前扫描不能整文件解析，同时保持与 parse_day_bytes 相同的有效末条语义。"""
    path = tmp_path / "600000.day"
    path.write_bytes(
        _day_record(20261208, 10.0, 100) + _day_record(20261209, 0.0, 0)
    )

    assert read_day_last_date(path, "600000") == "2026-12-08"


def test_末条日期拒绝半截记录(tmp_path: Path):
    """尾读也要校验记录对齐，不能把损坏文件当成空数据。"""
    path = tmp_path / "600000.day"
    path.write_bytes(b"\x00" * (DAY_RECORD_SIZE - 1))

    with pytest.raises(TdxFormatError):
        read_day_last_date(path, "600000")


def _gpcw_bytes(rows: dict[str, tuple[float | None, ...]]) -> bytes:
    """按真实布局合成一个财务包。"""
    codes = sorted(rows)
    count = len(codes)
    header = GPCW_HEADER.pack(1, 20260930, count, GPCW_INDEX.size, RECORD_SIZE, 0)
    index_size = count * GPCW_INDEX.size
    index = bytearray()
    data = bytearray()
    for code in codes:
        record_offset = GPCW_HEADER.size + index_size + len(data)
        index += GPCW_INDEX.pack(code.encode("ascii") + b"\x00", 0, record_offset)
        values = tuple(0.0 if value is None else value for value in rows[code])
        data += struct.pack(f"<{FLOAT_COUNT}f", *values)
    return header + bytes(index) + bytes(data)


def test_财务包按hIIHLL解析并跳过整行零值():
    """报告期在偏移 2，整行零值视为指数行丢弃，不能按代码判断。"""
    values = [0.0] * FLOAT_COUNT
    values[0] = 1.17
    values[5] = 21.19
    raw = _gpcw_bytes({"601138": tuple(values), "000001": tuple([0.0] * FLOAT_COUNT)})

    result = parse_gpcw_bytes(raw)

    assert result.report_period == "20260930"
    assert result.rows["601138"][0] == pytest.approx(1.17)
    assert result.rows["601138"][5] == pytest.approx(21.19)
    assert "000001" not in result.rows
    assert "000001" in result.skipped_rows


def test_财务包占位文件不解析成业务行():
    """20 字节占位代表报告期尚未披露，不是损坏文件。"""
    raw = GPCW_HEADER.pack(1, 20261231, 0, GPCW_INDEX.size, RECORD_SIZE, 0)
    result = parse_gpcw_bytes(raw)

    assert result.is_placeholder is True
    assert result.rows == {}


def test_财务包长度不符整文件拒绝():
    """长度自检能对上才允许解析，避免偏移错位产生假数据。"""
    raw = bytearray(_gpcw_bytes({"601138": tuple([1.0] + [0.0] * (FLOAT_COUNT - 1))}))
    with pytest.raises(TdxFormatError):
        parse_gpcw_bytes(bytes(raw[:-4]))


def test_扩展指标按编号分组并按日期排序():
    """同一编号的记录不保证有序，解析后必须按日期升序。"""
    raw = (
        EXT_RECORD.pack(1, 20261209, 1.5, 2.5)
        + EXT_RECORD.pack(1, 20261208, 1.2, 2.2)
        + EXT_RECORD.pack(3, 20261209, 9.0, 8.0)
    )
    series = parse_gpsh_bytes(raw)

    assert [point.trade_date for point in series[1]] == ["2026-12-08", "2026-12-09"]
    assert series[3][0].primary == pytest.approx(9.0)


@pytest.mark.skipif(not REAL_DAY.exists(), reason="本机无招商证券客户端文件")
def test_真实指数日线可被解析():
    """真实 `sh000001.day` 必须解析出合理的点位与股数。"""
    result = parse_day_bytes(REAL_DAY.read_bytes(), "sh000001", "index")

    assert result.last_date >= "2026-12-09"
    assert 3000 < result.bars[-1].close < 5000
    assert result.bars[-1].volume > 0


@pytest.mark.skipif(not REAL_GBBQ.exists(), reason="本机无招商证券权息库")
def test_真实gbbq可解密出工业富联派息():
    """真实权息库必须能解出工业富联 9 次派息，末次为 2026-08-03。"""
    events = parse_gbbq_bytes(REAL_GBBQ.read_bytes(), {"601138"})

    assert len(events["601138"]) == 9
    assert events["601138"][0].ex_date == "2019-06-20"
    assert events["601138"][-1].ex_date == "2026-08-03"
    assert events["601138"][-1].cash_per_share == pytest.approx(0.65)


@pytest.mark.skipif(not REAL_GPCW.exists(), reason="本机无招商证券财务包")
def test_真实财务包条数可核对():
    """真实财务包的报告期与股票条数必须与头部、文件长度三者一致。"""
    result = parse_gpcw_bytes(REAL_GPCW.read_bytes())

    assert result.report_period == "20260930"
    assert 5000 < len(result.rows) < 6000
    assert all(len(row) == FLOAT_COUNT for row in result.rows.values())
