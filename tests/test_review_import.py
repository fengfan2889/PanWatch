"""复盘文件存储与导入服务测试。

覆盖原子写入、旧行∪新行、截断保护、单标的失败隔离与财务按需切片。

Example:
    python -m pytest tests/test_review_import.py -v
"""

# region imports
from __future__ import annotations

import json
import struct
from pathlib import Path
from unittest.mock import patch

from src.modules.review.parsers.day import DayBar, DAY_RECORD_SIZE
from src.modules.review.parsers.gbbq import DividendEvent
from src.modules.review.parsers.gpcw import FLOAT_COUNT, GPCW_HEADER, GPCW_INDEX, RECORD_SIZE
from src.modules.review.services.import_service import (
    DayFileSpec,
    import_adjust_events,
    import_day_files,
    import_extensions,
    import_fundamentals,
)
from src.modules.review.services.store import ReviewFileStore
# endregion


def _day_raw(date: int, close: float) -> bytes:
    """构造一条 `.day` 记录。"""
    cents = round(close * 100)
    return struct.pack("<IIIIIfII", date, cents, cents, cents, cents, 1.0, 100, 0)


def test_日线写入后可原样读回(tmp_path: Path) -> None:
    """gzip CSV 写入后要能读回同样的价格与股数。"""
    store = ReviewFileStore(tmp_path)
    bars = [DayBar("2026-12-09", 10.0, 11.0, 9.5, 10.5, 1234.0, 567_800)]

    store.write_bars("600000", bars)

    assert store.read_bars("600000") == bars


def test_合并保留旧行并报告截断(tmp_path: Path) -> None:
    """新快照末日早于旧数据时不能丢历史，必须告警。"""
    store = ReviewFileStore(tmp_path)
    store.write_bars(
        "600000",
        [
            DayBar("2026-12-08", 10.0, 10.0, 10.0, 10.0, 1.0, 100),
            DayBar("2026-12-09", 11.0, 11.0, 11.0, 11.0, 1.0, 100),
        ],
    )

    outcome = store.write_bars(
        "600000",
        [DayBar("2026-12-08", 12.0, 12.0, 12.0, 12.0, 1.0, 100)],
    )

    assert [bar.trade_date for bar in store.read_bars("600000")] == ["2026-12-08", "2026-12-09"]
    assert store.read_bars("600000")[0].close == 12.0
    assert outcome.inserted_count == 0
    assert outcome.updated_count == 1
    assert outcome.warnings


def test_导入失败标的被隔离(tmp_path: Path) -> None:
    """一个文件长度不对齐不能拖垮整批。"""
    store = ReviewFileStore(tmp_path)
    report = import_day_files(
        [
            DayFileSpec("600000", "stock", _day_raw(20261209, 10.0)),
            DayFileSpec("600001", "stock", b"\x00" * (DAY_RECORD_SIZE - 1)),
        ],
        store,
    )

    assert report.failed_keys == ["600001"]
    assert report.total_rows == 1
    assert len(store.read_bars("600000")) == 1
    assert len(store.read_bars("600001")) == 0


def test_财务只切片允许的代码(tmp_path: Path) -> None:
    """`gpcw` 是全市场文件，不能给未上传行情的标的建目录。"""
    values = tuple(1.0 if index == 0 else 0.0 for index in range(FLOAT_COUNT))
    header = GPCW_HEADER.pack(1, 20260930, 1, GPCW_INDEX.size, RECORD_SIZE, 0)
    index = GPCW_INDEX.pack(b"601138\x00", 0, GPCW_HEADER.size + GPCW_INDEX.size)
    data = struct.pack(f"<{FLOAT_COUNT}f", *values)
    raw = header + index + data
    store = ReviewFileStore(tmp_path)

    report = import_fundamentals(raw, store, {"601138", "000001"}, "20260930")

    assert report.total_rows == 1
    assert (store.root / "fundamentals" / "601138" / "ytd.csv.gz").exists()
    assert not (store.root / "fundamentals" / "000001").exists()


def test_扩展指标写入按编号分组(tmp_path: Path) -> None:
    """扩展指标落盘后保留原始编号，不做语义命名。"""
    from src.modules.review.parsers.gpsh import EXT_RECORD

    raw = EXT_RECORD.pack(1, 20261209, 1.5, 2.5) + EXT_RECORD.pack(3, 20261209, 9.0, 8.0)
    store = ReviewFileStore(tmp_path)

    report = import_extensions(raw, store, "601138")

    assert report.total_rows == 2
    assert (store.root / "fundamentals" / "601138" / "ext.json").exists()


def test_未匹配复权事件写入待生效队列(tmp_path: Path) -> None:
    """孤儿事件不能只记日志，必须留给后续行情导入对账。"""
    store = ReviewFileStore(tmp_path)
    events = {
        "600000": [DividendEvent("2026-01-05", 0.5, 0.0, 0.0, 0.0)],
        "000001": [DividendEvent("2026-01-06", 0.3, 0.0, 0.0, 0.0)],
    }
    with patch(
        "src.modules.review.parsers.gbbq.parse_gbbq_bytes", return_value=events
    ):
        report = import_adjust_events(b"x", store, {"sh600000"})

    assert report.total_rows == 1
    assert (store.bars_dir("sh600000") / "corporate_actions.json").exists()
    rows = [
        json.loads(line)
        for line in (store.root / "events_pending.jsonl").read_text(encoding="utf-8").splitlines()
    ]
    assert [row["code"] for row in rows] == ["000001"]
