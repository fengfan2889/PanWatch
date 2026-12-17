"""复盘文件型存储：目录布局、原子替换与日线合并。

行情/事件/财务都以文件为准，数据库只存批次与计算结果。写入采用
「临时文件 → os.replace」，避免读者在 Windows 上读到半截文件。

Example:
    store = ReviewFileStore(Path("data/review"))
    store.write_bars("600000", bars)
"""

# region imports
from __future__ import annotations

import csv
import gzip
import logging
import os
import time
from dataclasses import dataclass, field
from pathlib import Path

from src.modules.review.parsers.day import DayBar
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)

BAR_COLUMNS = ("trade_date", "open", "high", "low", "close", "amount", "volume")
REPLACE_RETRIES = (0.05, 0.2, 0.5)
# endregion


@dataclass(frozen=True)
class WriteOutcome:
    """一次写入的结果与告警。"""

    stock_key: str
    rows_written: int
    inserted_count: int
    updated_count: int
    warnings: list[str] = field(default_factory=list)


class ReviewFileStore:
    """复盘文件的读写入口。

    Attributes:
        root: 复盘数据根目录，下面有 bars / uploads / _archive 等子目录。
    """

    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self.bars_root = self.root / "bars"
        self.uploads_root = self.root / "uploads"
        self.archive_root = self.root / "_archive"
        self.orphan_root = self.root / "_orphan"

    # ==========================================
    #               Path Helpers
    # ==========================================
    # region
    def bars_dir(self, stock_key: str) -> Path:
        """返回某标的的行情目录。"""
        return self.bars_root / stock_key

    def bars_file(self, stock_key: str) -> Path:
        """返回某标的的 `bars.csv.gz` 路径。"""
        return self.bars_dir(stock_key) / "bars.csv.gz"

    # endregion

    # ==========================================
    #               Core Methods
    # ==========================================
    # region
    def read_bars(self, stock_key: str) -> list[DayBar]:
        """读取已落盘的日线；文件不存在时返回空列表。

        Args:
            stock_key (str): 统一键。

        Returns:
            list[DayBar]: 按日期升序的日线。
        """
        path = self.bars_file(stock_key)
        if not path.exists():
            return []
        try:
            with gzip.open(path, "rt", encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
        except (OSError, EOFError) as exc:
            LOGGER.warning("读取 %s 失败：%s", path, exc)
            return []
        result: list[DayBar] = []
        for row in rows:
            try:
                result.append(
                    DayBar(
                        trade_date=row["trade_date"],
                        open=float(row["open"]),
                        high=float(row["high"]),
                        low=float(row["low"]),
                        close=float(row["close"]),
                        amount=float(row["amount"]),
                        volume=int(row["volume"]),
                    )
                )
            except (KeyError, TypeError, ValueError) as exc:
                LOGGER.warning("%s 中一行无法解析，已跳过：%s", path, exc)
        return result

    def write_bars(
        self,
        stock_key: str,
        bars: list[DayBar],
        *,
        merge: bool = True,
    ) -> WriteOutcome:
        """写入日线，默认按「旧行 ∪ 新行」合并。

        Args:
            stock_key (str): 统一键。
            bars (list[DayBar]): 新解析出的日线，按日期升序。
            merge (bool): False 时整文件替换。

        Returns:
            WriteOutcome: 写入行数与告警。

        Raises:
            OSError: 多次退避后仍无法替换目标文件。
        """
        directory = self.bars_dir(stock_key)
        directory.mkdir(parents=True, exist_ok=True)
        old = self.read_bars(stock_key) if merge else []
        old_by_date = {bar.trade_date: bar for bar in old}
        new_by_date = {bar.trade_date: bar for bar in bars}

        warnings: list[str] = []
        inserted = len(set(new_by_date) - set(old_by_date))
        updated = len(set(new_by_date) & set(old_by_date))

        # 新文件末日早于旧文件末日说明客户端给了截断快照，直接替换会丢历史。
        if old and new_by_date and max(new_by_date) < max(old_by_date):
            warnings.append(
                f"{stock_key} 新文件末日 {max(new_by_date)} 早于已有 {max(old_by_date)}，按合并保留旧行"
            )

        old_by_date.update(new_by_date)
        merged = [old_by_date[key] for key in sorted(old_by_date)]
        target = self.bars_file(stock_key)
        self._atomic_write_csv(target, merged)

        return WriteOutcome(
            stock_key=stock_key,
            rows_written=len(merged),
            inserted_count=inserted,
            updated_count=updated,
            warnings=warnings,
        )

    def write_fundamentals(
        self, code: str, report_period: str, values: tuple[float | None, ...]
    ) -> None:
        """写入财务切片 `ytd.csv.gz`，列为 `report_period` + `f000`–`f657`。

        Args:
            code (str): 6 位代码。
            report_period (str): `YYYYMMDD`。
            values (tuple[float | None, ...]): 658 个原始 float。
        """
        target_dir = self.root / "fundamentals" / code
        target_dir.mkdir(parents=True, exist_ok=True)
        target = target_dir / "ytd.csv.gz"
        temp = target.with_name(target.name + ".tmp")
        with gzip.open(temp, "wt", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(["report_period"] + [f"f{index:03d}" for index in range(len(values))])
            writer.writerow([report_period] + ["" if value is None else value for value in values])
        self._replace(temp, target)

    def write_json(self, path: Path, payload: object) -> None:
        """原子写入 JSON 文件。

        Args:
            path (Path): 目标路径。
            payload (object): 可 JSON 序列化对象。
        """
        import json

        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(path.name + ".tmp")
        temp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        self._replace(temp, path)

    # endregion

    # ==========================================
    #               Helpers
    # ==========================================
    # region
    def _atomic_write_csv(self, target: Path, bars: list[DayBar]) -> None:
        """先写临时 gz，再整体替换。"""
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.with_name(target.name + ".tmp")
        with gzip.open(temp, "wt", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=BAR_COLUMNS)
            writer.writeheader()
            for bar in bars:
                writer.writerow(
                    {
                        "trade_date": bar.trade_date,
                        "open": bar.open,
                        "high": bar.high,
                        "low": bar.low,
                        "close": bar.close,
                        "amount": bar.amount,
                        "volume": bar.volume,
                    }
                )
        self._replace(temp, target)

    def _replace(self, temp: Path, target: Path) -> None:
        """Windows 上目标被占用时需退避重试，不能直接失败。"""
        for delay in (*REPLACE_RETRIES, None):
            try:
                os.replace(temp, target)
                return
            except PermissionError:
                if delay is None:
                    LOGGER.error("替换 %s 失败：目标持续被占用", target)
                    raise
                time.sleep(delay)
    # endregion
