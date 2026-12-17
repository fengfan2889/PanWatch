"""导入服务：把解析结果落到文件型存储，并汇总批次清单。

导入分两阶段：先全部解析成内存结果（dry-run 的数据来源），无致命错误再一次性落盘；
单个标的失败只进 `failed_keys`，不影响其它标的。

Example:
    report = import_day_files(
        [DayFileSpec("600000", "stock", raw_bytes)], ReviewFileStore(Path("data/review"))
    )
"""

# region imports
from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field

from src.modules.review.parsers import TdxFormatError
from src.modules.review.parsers.day import parse_day_bytes
from src.modules.review.parsers.gpcw import parse_gpcw_bytes
from src.modules.review.parsers.gpsh import parse_gpsh_bytes
from src.modules.review.services.store import ReviewFileStore, WriteOutcome
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
RAW_658_FIELDS = 658
# endregion


@dataclass(frozen=True)
class DayFileSpec:
    """待导入的一个 `.day` 文件。"""

    stock_key: str
    stock_type: str
    raw: bytes


@dataclass(frozen=True)
class ImportReport:
    """一次导入的汇总结果。"""

    manifest: list[dict] = field(default_factory=list)
    failed_keys: list[str] = field(default_factory=list)
    total_rows: int = 0
    warnings: list[str] = field(default_factory=list)


def import_day_files(specs: list[DayFileSpec], store: ReviewFileStore) -> ImportReport:
    """解析并导入日线文件。

    Args:
        specs (list[DayFileSpec]): 文件列表。
        store (ReviewFileStore): 文件存储入口。

    Returns:
        ImportReport: 批次清单与失败列表。
    """
    manifest: list[dict] = []
    failed: list[str] = []
    warnings: list[str] = []
    total = 0

    for spec in specs:
        try:
            parsed = parse_day_bytes(spec.raw, spec.stock_key, spec.stock_type)
        except TdxFormatError as exc:
            LOGGER.warning("解析 %s 失败：%s", spec.stock_key, exc)
            failed.append(spec.stock_key)
            manifest.append(
                {
                    "fileName": spec.stock_key + ".day",
                    "kind": "bars",
                    "stockKey": spec.stock_key,
                    "stockType": spec.stock_type,
                    "status": "rejected",
                    "error": str(exc),
                }
            )
            continue

        try:
            outcome: WriteOutcome = store.write_bars(
                spec.stock_key, parsed.bars, merge=True
            )
        except OSError as exc:
            LOGGER.warning("写入 %s 失败：%s", spec.stock_key, exc)
            failed.append(spec.stock_key)
            continue

        warnings.extend(outcome.warnings)
        total += outcome.rows_written
        store.write_json(
            store.bars_dir(spec.stock_key) / "manifest.json",
            {
                "stockKey": spec.stock_key,
                "stockType": spec.stock_type,
                "rows": outcome.rows_written,
                "dataStart": parsed.first_date,
                "dataEnd": parsed.last_date,
            },
        )
        manifest.append(
            {
                "fileName": spec.stock_key + ".day",
                "kind": "bars",
                "stockKey": spec.stock_key,
                "stockType": spec.stock_type,
                "rows": len(parsed.bars),
                "dataStart": parsed.first_date,
                "dataEnd": parsed.last_date,
                "status": "ok",
            }
        )

    return ImportReport(
        manifest=manifest, failed_keys=failed, total_rows=total, warnings=warnings
    )


def import_fundamentals(
    raw: bytes,
    store: ReviewFileStore,
    allowed_codes: set[str],
    report_period: str,
) -> ImportReport:
    """导入一个财务包，只为 `allowed_codes` 生成切片。

    Args:
        raw (bytes): `gpcw*.dat` 字节。
        store (ReviewFileStore): 文件存储。
        allowed_codes (set[str]): 本批有个股数据的 6 位代码。
        report_period (str): `YYYYMMDD`。

    Returns:
        ImportReport: 财务导入汇总。
    """
    try:
        parsed = parse_gpcw_bytes(raw)
    except TdxFormatError as exc:
        LOGGER.warning("解析财务包 %s 失败：%s", report_period, exc)
        return ImportReport(failed_keys=[report_period], warnings=[str(exc)])

    if parsed.is_placeholder or parsed.report_period != report_period:
        return ImportReport(warnings=[f"{report_period} 是占位或报告期不符，已忽略"])

    manifest: list[dict] = []
    written = 0
    for code, values in parsed.rows.items():
        if code not in allowed_codes:
            continue
        store.write_fundamentals(code, parsed.report_period, values)
        written += 1

    manifest.append(
        {
            "fileName": f"gpcw{report_period}.dat",
            "kind": "fundamental",
            "reportPeriod": report_period,
            "rows": written,
            "status": "ok",
        }
    )
    return ImportReport(manifest=manifest, total_rows=written)


def import_adjust_events(
    raw: bytes,
    store: ReviewFileStore,
    allowed_keys: set[str],
) -> ImportReport:
    """解密 gbbq，只为已有行情的标的落事件，其余进待生效队列。

    Args:
        raw (bytes): `gbbq` 文件字节。
        store (ReviewFileStore): 文件存储。
        allowed_keys (set[str]): 本批有行情或已有 `bars/` 的统一键。

    Returns:
        ImportReport: 事件写入汇总；解密失败时返回 `adjustMode="none"` 的降级标记。
    """
    from src.modules.review.parsers.gbbq import parse_gbbq_bytes

    try:
        events = parse_gbbq_bytes(raw, None, strict=False)
    except TdxFormatError as exc:
        LOGGER.warning("gbbq 解密失败，降级为不复权：%s", exc)
        return ImportReport(warnings=[f"adjustMode=none: {exc}"])

    written = 0
    orphan_rows: list[dict] = []
    for code, dividend_events in events.items():
        key = next((candidate for candidate in allowed_keys if candidate.endswith(code)), None)
        rows = [
            {
                "code": code,
                "exDate": event.ex_date,
                "cashPerShare": event.cash_per_share,
                "rightsPrice": event.rights_price,
                "bonusRatio": event.bonus_ratio,
                "rightsRatio": event.rights_ratio,
            }
            for event in dividend_events
        ]
        if key is None:
            # 未在 allowed_keys 里的标的不建目录，只排队；否则对账会判出大量孤儿。
            orphan_rows.extend(rows)
            continue
        store.write_json(
            store.bars_dir(key) / "corporate_actions.json",
            [{key: value for key, value in row.items() if key != "code"} for row in rows],
        )
        written += len(dividend_events)

    if orphan_rows:
        pending = store.root / "events_pending.jsonl"
        with pending.open("a", encoding="utf-8") as handle:
            for row in orphan_rows:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")
        LOGGER.info("待生效复权事件 %d 条已写入 %s", len(orphan_rows), pending)
    return ImportReport(total_rows=written, warnings=[] if not orphan_rows else [f"pendingEvents={len(orphan_rows)}"])


def import_extensions(raw: bytes, store: ReviewFileStore, code: str) -> ImportReport:
    """导入一个扩展指标文件。

    Args:
        raw (bytes): `gpsh/gpsz/gpbjXXXXXX.dat` 字节。
        store (ReviewFileStore): 文件存储。
        code (str): 6 位代码。

    Returns:
        ImportReport: 导入汇总。
    """
    try:
        series = parse_gpsh_bytes(raw)
    except TdxFormatError as exc:
        LOGGER.warning("解析 %s 扩展指标失败：%s", code, exc)
        return ImportReport(failed_keys=[code], warnings=[str(exc)])

    target_dir = store.root / "fundamentals" / code
    target_dir.mkdir(parents=True, exist_ok=True)
    store.write_json(
        target_dir / "ext.json",
        {
            str(indicator): [
                {"tradeDate": point.trade_date, "primary": point.primary, "secondary": point.secondary}
                for point in points
            ]
            for indicator, points in series.items()
        },
    )
    return ImportReport(
        manifest=[
            {
                "fileName": f"gpsh{code}.dat",
                "kind": "ext",
                "stockKey": code,
                "rows": sum(len(points) for points in series.values()),
                "status": "ok",
            }
        ],
        total_rows=sum(len(points) for points in series.values()),
    )
