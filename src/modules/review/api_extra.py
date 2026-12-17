"""复盘模块的导入、批次、详情、曲线与重算接口。

这些接口与 `api.py` 的列表/同步接口共用 `/api/review` 前缀；单独成文件是为了
把文件解析与查询编排从任务状态机里拆开，便于分别测试。

Example:
    app.include_router(router, prefix="/api/review")
"""

# region imports
from __future__ import annotations

import csv
import gzip
import io
import json
import logging
import uuid
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, File, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from src.modules.review.parsers import TdxFormatError
from src.modules.review.parsers.day import parse_day_bytes
from src.modules.review.parsers.gbbq import DividendEvent
from src.modules.review.parsers.gpcw import parse_gpcw_bytes
from src.modules.review.parsers.gpsh import parse_gpsh_bytes
from src.modules.review.services.compute_service import (
    backtest_sequence,
    persist_sequences,
    scores_for_quotes,
    verify_persisted_stock,
    window_anchor,
)
from src.modules.review.services.compute_task import ComputeTaskRunner
from src.modules.review.services.import_service import (
    DayFileSpec,
    import_adjust_events,
    import_day_files,
    import_extensions,
    import_fundamentals,
)
from src.modules.review.services.store import ReviewFileStore
from src.modules.review.services.sync_ticket import get_agent_secret
from tools.review_agent.package_files import AGENT_PACKAGE_PREFIX, AGENT_SOURCE_FILES
from tools.review_agent.protocol import launch_script, register_script
from src.modules.review.strategies.engine import (
    STOP_MODES,
    STRATEGY_CODES,
    apply_qfq,
    compute_signals,
)
from src.platform.persistence.database import get_db
from src.platform.persistence.models import (
    ReviewImportBatch,
    ReviewRun,
    ReviewStrategyConfig,
    ReviewStrategyResult,
    ReviewStrategySummary,
    ReviewStrategyTrade,
)
from src.platform.runtime.paths import get_data_dir
from src.web.errors import api_error
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
router = APIRouter()

def _compute_one_stock(session: Session, stock_key: str, store: ReviewFileStore) -> int | None:
    """计算单只标的，返回 run id；供 ComputeTaskRunner 调用。

    Args:
        session: 当前标的使用的独立数据库会话。
        stock_key: 待计算标的键。
        store: 复盘文件存储入口。

    Returns:
        int | None: 本次计算生成的 run id。
    """
    del store
    run, _count = _recompute(session, [stock_key], trigger="compute")
    return run.id


def _get_compute_runner(request: Request) -> ComputeTaskRunner:
    """从应用状态取逐股计算运行器，首次取用时再绑定回调。

    回调延迟绑定可以避开 `_recompute` 的定义顺序，同时把可变状态留在 app.state，
    避免在模块级维护需要加锁的单例变量。

    Args:
        request: 当前 HTTP 请求，用于访问应用状态。

    Returns:
        ComputeTaskRunner: 当前应用共享的逐股计算运行器。
    """
    runner = getattr(request.app.state, "review_compute_runner", None)
    if runner is None:
        runner = ComputeTaskRunner(_compute_one_stock)
        request.app.state.review_compute_runner = runner
    return runner


REPO_ROOT = Path(__file__).resolve().parents[3]
STRATEGY_NAMES = {
    "dual_ma": "双均线",
    "long_ma": "长均线",
    "short_ma": "短均线",
    "boll": "BOLL",
    "macd": "MACD",
    "kdj": "KDJ",
    "score_total": "总分策略",
}
# endregion


# ==========================================
#              File Helpers
# ==========================================
# region file-helpers
def _store() -> ReviewFileStore:
    """返回当前数据目录下的复盘存储入口。"""
    return ReviewFileStore(get_data_dir() / "review")


def _existing_bar_codes(store: ReviewFileStore) -> set[str]:
    """返回服务端已有日线的 6 位代码，供后续单独上传财务包时切片。"""
    codes: set[str] = set()
    if not store.bars_root.is_dir():
        return codes
    for child in store.bars_root.iterdir():
        if child.is_dir() and (child / "bars.csv.gz").is_file():
            codes.add(child.name[-6:])
    return codes


def _day_identity(filename: str) -> tuple[str, str, str, str] | None:
    """从 `.day` 文件名推导统一键、代码、市场与类型。"""
    name = Path(filename).name.lower()
    if not name.endswith(".day"):
        return None
    stem = name[:-4]
    market = stem[:2] if stem[:2] in {"sh", "sz", "bj"} else "sh"
    code = stem[2:] if stem[:2] == market else stem
    is_index = (
        (market == "sh" and code.startswith("000"))
        or (market == "sz" and code.startswith("399"))
        or (market == "bj" and code.startswith("899"))
    )
    stock_key = f"{market}{code}" if is_index else code
    return stock_key, code, market, "index" if is_index else "stock"


async def _read_uploads(files: list[UploadFile]) -> list[tuple[str, bytes]]:
    """一次性读完所有上传文件，避免后续按类型分流时重复 read 得到空字节。"""
    return [
        (Path(upload.filename or "").name, await upload.read())
        for upload in files
    ]


def _iter_day_payloads(uploaded: list[tuple[str, bytes]]) -> Iterator[tuple[str, bytes]]:
    """从已读入内存的上传内容中取出直传 `.day` 与 zip 内的日线。"""
    for name, raw in uploaded:
        lower = name.lower()
        if lower.endswith(".zip"):
            try:
                with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                    for info in archive.infolist():
                        if info.filename.lower().endswith(".day"):
                            yield Path(info.filename).name, archive.read(info)
            except zipfile.BadZipFile as exc:
                raise api_error(400, "invalid_zip", f"无法解压 {name}: {exc}")
        elif lower.endswith(".day"):
            yield name, raw


def _preview_day(name: str, raw: bytes) -> dict[str, Any]:
    """解析单个日线文件，产出预览清单条目。"""
    identity = _day_identity(name)
    if identity is None:
        return {"fileName": name, "kind": "bars", "status": "ignored", "reason": "文件名不匹配"}
    stock_key, code, market, stock_type = identity
    try:
        parsed = parse_day_bytes(raw, stock_key, stock_type)
    except TdxFormatError as exc:
        return {"fileName": name, "kind": "bars", "status": "rejected", "error": str(exc)}
    return {
        "fileName": name,
        "kind": "bars",
        "market": market,
        "stockCode": code,
        "stockType": stock_type,
        "stockKey": stock_key,
        "rows": len(parsed.bars),
        "dataStart": parsed.first_date,
        "dataEnd": parsed.last_date,
        "lastClose": parsed.bars[-1].close if parsed.bars else None,
        "includesToday": False,
        "status": "ok",
    }


def _load_events(store: ReviewFileStore, stock_key: str) -> list[DividendEvent]:
    """读取已落盘的除权除息事件。"""
    path = store.bars_dir(stock_key) / "corporate_actions.json"
    if not path.exists():
        return []
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        return [DividendEvent(**item) for item in payload]
    except (OSError, TypeError, ValueError) as exc:
        LOGGER.warning("读取 %s 失败：%s", path, exc)
        return []
# endregion


# ==========================================
#          Import & Batch Endpoints
# ==========================================
# region import-endpoints
@router.post("/imports/preview")
async def preview_imports(
    files: list[UploadFile] = File(default=[]),
    adjustFile: UploadFile | None = File(default=None),
) -> dict[str, Any]:
    """只解析不落盘，返回逐文件预览清单。

    Args:
        files: `.day` / zip / `gpcw*.dat` / `gpsh*.dat` 混合上传。
        adjustFile: 可选 `gbbq` 复权事件文件。

    Returns:
        dict: 解析器代号与逐文件清单。
    """
    manifest: list[dict[str, Any]] = []
    uploaded = await _read_uploads(files)
    for name, raw in _iter_day_payloads(uploaded):
        manifest.append(_preview_day(name, raw))

    for name, raw in uploaded:
        lower = name.lower()
        if lower.endswith(".day") or lower.endswith(".zip"):
            continue
        if lower.startswith("gpcw") and lower.endswith(".dat"):
            try:
                parsed = parse_gpcw_bytes(raw)
            except TdxFormatError as exc:
                manifest.append({"fileName": name, "kind": "fundamental", "status": "rejected", "error": str(exc)})
                continue
            manifest.append(
                {
                    "fileName": name,
                    "kind": "fundamental",
                    "reportPeriod": parsed.report_period,
                    "rows": len(parsed.rows),
                    "status": "ignored" if parsed.is_placeholder else "ok",
                }
            )
        elif lower.startswith(("gpsh", "gpsz", "gpbj")) and lower.endswith(".dat"):
            try:
                series = parse_gpsh_bytes(raw)
            except TdxFormatError as exc:
                manifest.append({"fileName": name, "kind": "ext", "status": "rejected", "error": str(exc)})
                continue
            manifest.append(
                {
                    "fileName": name,
                    "kind": "ext",
                    "rows": sum(len(points) for points in series.values()),
                    "status": "ok",
                }
            )
        else:
            manifest.append({"fileName": name, "kind": "unknown", "status": "ignored", "reason": "不支持的文件"})

    if adjustFile is not None:
        manifest.append(
            {
                "fileName": Path(adjustFile.filename or "gbbq").name,
                "kind": "adjust",
                "status": "ok",
            }
        )
    return {"parserCode": "cms_day_zip_v1", "files": manifest}


@router.post("/imports")
async def create_import(
    files: list[UploadFile] = File(default=[]),
    adjustFile: UploadFile | None = File(default=None),
    importMode: str = Query(default="auto"),
    trigger: str = Query(default="upload"),
    compute: bool = Query(default=True),
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """确认导入，落文件、建批次；按 compute 决定是否同步触发指标计算。

    Args:
        files: 待导入文件。
        adjustFile: 可选复权事件文件。
        importMode: `auto` / `merge` / `replace`。
        trigger: `upload` / `agent` / `schedule`。
        compute: 为 false 时只落数据不计算，避免大批量上传阻塞服务。
        session: 数据库会话。

    Returns:
        dict: 批次 id、运行 id、清单、失败标的与本批标的列表。
    """
    store = _store()
    day_specs: list[DayFileSpec] = []
    fundamentals: list[tuple[str, bytes]] = []
    extensions: list[tuple[str, bytes]] = []
    uploaded = await _read_uploads(files)
    for name, raw in _iter_day_payloads(uploaded):
        identity = _day_identity(name)
        if identity is None:
            continue
        stock_key, _code, _market, stock_type = identity
        day_specs.append(DayFileSpec(stock_key, stock_type, raw))
    for name, raw in uploaded:
        lower = name.lower()
        if lower.startswith("gpcw") and lower.endswith(".dat"):
            fundamentals.append((name, raw))
        elif lower.startswith(("gpsh", "gpsz", "gpbj")) and lower.endswith(".dat"):
            code = name[4:10] if len(name) >= 10 else name[:6]
            extensions.append((code, raw))

    if not day_specs and not fundamentals and not extensions:
        raise api_error(400, "empty_upload", "没有可导入的文件")

    all_manifest: list[dict[str, Any]] = []
    failed: list[str] = []
    warnings: list[str] = []
    total_rows = 0

    day_report = import_day_files(day_specs, store)
    all_manifest.extend(day_report.manifest)
    failed.extend(day_report.failed_keys)
    warnings.extend(day_report.warnings)
    total_rows += day_report.total_rows

    allowed_codes = {
        spec.stock_key[-6:] for spec in day_specs if spec.stock_key not in day_report.failed_keys
    }
    if fundamentals:
        # 设计允许财务包只为「本批或已有 bars/ 的标的」切片；全量同步会先传日线再传最新财务。
        allowed_codes.update(_existing_bar_codes(store))
    for name, raw in fundamentals:
        period = name[4:12]
        report = import_fundamentals(raw, store, allowed_codes, period)
        all_manifest.extend(report.manifest)
        failed.extend(report.failed_keys)
        warnings.extend(report.warnings)
        total_rows += report.total_rows

    for code, raw in extensions:
        report = import_extensions(raw, store, code)
        all_manifest.extend(report.manifest)
        failed.extend(report.failed_keys)
        total_rows += report.total_rows

    if adjustFile is not None:
        adjust_raw = await adjustFile.read()
        allowed_keys = {
            spec.stock_key for spec in day_specs if spec.stock_key not in day_report.failed_keys
        }
        adjust_report = import_adjust_events(adjust_raw, store, allowed_keys)
        warnings.extend(adjust_report.warnings)

    imported_keys = [
        item["stockKey"] for item in day_report.manifest
        if item.get("status") == "ok" and "stockKey" in item
    ]
    batch = ReviewImportBatch(
        batch_no=uuid.uuid4().hex,
        source=trigger,
        file_count=len(all_manifest),
        total_bytes=sum(len(spec.raw) for spec in day_specs),
        file_manifest=all_manifest,
        import_mode=importMode,
        row_count=total_rows,
        rejected_file_count=len(failed),
        error_count=len(failed),
        status="partial" if failed else "succeeded",
        error_message="; ".join(warnings[:10]),
        finished_at=datetime.now(),
    )
    session.add(batch)
    session.flush()

    run: ReviewRun | None = None
    result_count = 0
    if compute and imported_keys:
        run, result_count = _recompute(
            session, imported_keys, batch_id=batch.id, trigger="import"
        )
    session.commit()
    return {
        "batchId": batch.id,
        "runId": run.id if run else None,
        "manifest": all_manifest,
        "failedStockKeys": failed,
        "warnings": warnings,
        "resultCount": result_count,
        "importedStockKeys": imported_keys,
        "computeDeferred": bool(imported_keys and not compute),
    }


@router.get("/imports")
def list_imports(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    status: str | None = None,
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """分页返回导入批次。"""
    query = select(ReviewImportBatch)
    if status:
        query = query.where(ReviewImportBatch.status == status)
    total = session.scalar(select(func.count()).select_from(query.subquery())) or 0
    rows = session.execute(query.order_by(ReviewImportBatch.id.desc()).limit(limit).offset(offset)).scalars().all()
    return {"items": [_batch_payload(row) for row in rows], "total": total}


@router.get("/imports/{batch_id}")
def get_import(batch_id: int, session: Session = Depends(get_db)) -> dict[str, Any]:
    """返回单个批次的完整清单。"""
    row = session.get(ReviewImportBatch, batch_id)
    if row is None:
        raise api_error(404, "batch_not_found", f"批次不存在: {batch_id}")
    return _batch_payload(row)


def _batch_payload(row: ReviewImportBatch) -> dict[str, Any]:
    """把批次 ORM 行转成 camelCase 响应。"""
    return {
        "id": row.id,
        "batchNo": row.batch_no,
        "source": row.source,
        "fileCount": row.file_count,
        "importMode": row.import_mode,
        "rowCount": row.row_count,
        "errorCount": row.error_count,
        "status": row.status,
        "errorMessage": row.error_message,
        "createdAt": row.created_at.isoformat() if row.created_at else "",
        "fileManifest": row.file_manifest,
    }
# endregion


# ==========================================
#        Recompute & Query Endpoints
# ==========================================
# region query-endpoints
def _recompute(
    session: Session,
    stock_keys: list[str],
    *,
    batch_id: int | None = None,
    trigger: str = "manual",
    strategy_codes: set[str] | None = None,
) -> tuple[ReviewRun, int]:
    """对给定标的重算指标并落库，单标的失败不影响其它标的。"""
    run = ReviewRun(
        batch_id=batch_id,
        trigger_type=trigger,
        scope="incremental",
        stock_keys=list(stock_keys),
        strategy_codes=sorted(strategy_codes or STRATEGY_CODES),
        status="running",
        started_at=datetime.now(),
    )
    session.add(run)
    session.flush()

    store = _store()
    failed: list[str] = []
    total_summary = 0
    total_points = 0
    for stock_key in stock_keys:
        # 每只标的用 SAVEPOINT 圈出独立事务单元：写后自检或任意异常只回滚该标的，
        # 旧结果保持原样，同批其它标的已写入的结果不受影响。
        savepoint = session.begin_nested()
        try:
            bars = store.read_bars(stock_key)
            if not bars:
                raise ValueError("没有可用的行情文件")
            quotes = apply_qfq(bars, _load_events(store, stock_key))
            scores = scores_for_quotes(quotes)
            signals = compute_signals(quotes, scores)
            anchor = window_anchor(quotes)
            code = stock_key if len(stock_key) == 6 else stock_key[-6:]
            market = stock_key[:2] if len(stock_key) == 8 else ("sh" if code.startswith("6") else "sz")
            stock_type = "index" if len(stock_key) == 8 else "stock"
            results = [
                backtest_sequence(
                    quotes,
                    signals[strategy],
                    strategy_code=strategy,
                    stop_mode=mode,
                    stock_key=stock_key,
                    stock_code=code,
                    market=market,
                    stock_type=stock_type,
                    # v2：修复「现金 1.0 买不进一手导致收益恒为 0」的仓位口径，并补指数份额回放。
                    # 版本号变化会触发全量重建，旧的 v1 结果（全 0）在下次计算时被覆盖。
                    version="v2",
                    scores=scores,
                    window_start=anchor,
                )
                for strategy in (strategy_codes or set(STRATEGY_CODES))
                for mode in STOP_MODES
            ]
            persisted = persist_sequences(
                session, run.id, (stock_key, code, market, stock_type), results,
                strategy_codes=strategy_codes,
            )
            # 同事务内写后自检（04-strategy §5.7）；不通过会抛 ReviewSelfCheckError。
            verify_persisted_stock(session, stock_key, strategy_codes=strategy_codes)
            savepoint.commit()
            total_summary += persisted
            total_points += sum(len(result.points) for result in results)
        except (OSError, ValueError, KeyError) as exc:
            savepoint.rollback()
            LOGGER.warning("重算 %s 失败：%s", stock_key, exc)
            failed.append(stock_key)
            # 旧结果必须保留可解释性：计算失败时把该标的现有汇总标记为 stale。
            for row in session.query(ReviewStrategySummary).filter(
                ReviewStrategySummary.stock_key == stock_key
            ).all():
                row.data_quality = "stale"

    run.total_summaries = total_summary
    run.total_daily_points = total_points
    run.failed_stock_keys = failed
    run.status = "partial" if failed else "succeeded"
    run.finished_at = datetime.now()
    return run, total_summary


@router.get("/strategies")
def list_strategies(session: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """返回策略配置；配置表为空时按内置注册表兜底。"""
    rows = session.execute(
        select(ReviewStrategyConfig).order_by(ReviewStrategyConfig.display_order)
    ).scalars().all()
    if rows:
        return [
            {
                "strategyCode": row.strategy_code,
                "displayName": row.display_name,
                "defaultStopMode": row.default_stop_mode,
                "enabled": bool(row.enabled),
                "displayOrder": row.display_order,
            }
            for row in rows
        ]
    return [
        {
            "strategyCode": code,
            "displayName": STRATEGY_NAMES[code],
            "defaultStopMode": "normal",
            "enabled": True,
            "displayOrder": index,
        }
        for index, code in enumerate(STRATEGY_CODES)
    ]


@router.post("/recompute")
def recompute(
    scope: str = Query(default="stock"),
    stockKey: str | None = None,
    strategyCode: str | None = None,
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """手动重算单标的或全市场。"""
    if strategyCode and strategyCode not in STRATEGY_CODES:
        raise api_error(400, "invalid_strategy", f"未知策略: {strategyCode}")
    store = _store()
    if scope == "stock":
        if not stockKey:
            raise api_error(400, "stock_key_required", "单标的重算需要 stockKey")
        keys = [stockKey]
    elif scope == "all":
        keys = [
            path.name for path in store.bars_root.iterdir()
            if path.is_dir() and store.bars_file(path.name).exists()
        ] if store.bars_root.exists() else []
    else:
        raise api_error(400, "invalid_scope", f"未知范围: {scope}")

    run, count = _recompute(
        session, keys, trigger="manual",
        strategy_codes={strategyCode} if strategyCode else None,
    )
    session.commit()
    return {
        "runId": run.id,
        "totalCount": len(keys),
        "resultCount": count,
        "failedStockKeys": run.failed_stock_keys,
    }


@router.post("/compute/start")
def start_compute(
    request: Request,
    stockKeys: list[str] = Query(default=[]),
) -> dict[str, Any]:
    """启动逐股计算后台任务；一次只算一只，避免阻塞事件循环。

    Args:
        request: 当前 HTTP 请求，用于取得应用级任务运行器。
        stockKeys: 待计算标的列表；每一项也可为逗号分隔字符串，为空时计算全部已有 bars。

    Returns:
        dict: 任务 id 与初始进度。
    """
    keys = list(dict.fromkeys(
        key.strip()
        for item in stockKeys
        for key in item.split(",")
        if key.strip()
    ))
    if not keys:
        store = _store()
        if store.bars_root.exists():
            keys = [
                path.name for path in store.bars_root.iterdir()
                if path.is_dir() and store.bars_file(path.name).exists()
            ]
    task = _get_compute_runner(request).start(keys)
    return task.as_dict()


@router.get("/compute/status/{task_id}")
def get_compute_status(request: Request, task_id: str) -> dict[str, Any]:
    """查询逐股计算任务的进度。

    Args:
        request: 当前 HTTP 请求，用于取得应用级任务运行器。
        task_id: 计算任务 id。

    Returns:
        dict: 当前任务进度。
    """
    task = _get_compute_runner(request).get(task_id)
    if task is None:
        raise api_error(404, "compute_task_not_found", f"计算任务不存在: {task_id}")
    return task.as_dict()


@router.get("/runs/{run_id}")
def get_run(run_id: int, session: Session = Depends(get_db)) -> dict[str, Any]:
    """查询一次重算的运行状态。"""
    row = session.get(ReviewRun, run_id)
    if row is None:
        raise api_error(404, "run_not_found", f"运行不存在: {run_id}")
    return {
        "runId": row.id,
        "status": row.status,
        "totalSummaries": row.total_summaries,
        "totalDailyPoints": row.total_daily_points,
        "failedStockKeys": row.failed_stock_keys,
        "errorMessage": row.error_message,
        "createdAt": row.created_at.isoformat() if row.created_at else "",
        "finishedAt": row.finished_at.isoformat() if row.finished_at else "",
    }


@router.get("/bars/{stock_key}")
def get_bars(stock_key: str) -> dict[str, Any]:
    """返回单个标的的日线与复权事件。"""
    store = _store()
    return {
        "stockKey": stock_key,
        "bars": [
            {
                "tradeDate": bar.trade_date,
                "open": bar.open,
                "high": bar.high,
                "low": bar.low,
                "close": bar.close,
                "amount": bar.amount,
                "volume": bar.volume,
            }
            for bar in store.read_bars(stock_key)
        ],
        "events": _load_events(store, stock_key),
    }


@router.get("/fundamentals/{stock_code}")
def get_fundamentals(
    stock_code: str,
    fieldsVersion: str = Query(default="raw658_v1"),
    limit: int = Query(default=8, ge=1, le=100),
) -> dict[str, Any]:
    """返回 658 个原始财务字段，不语义化。"""
    del fieldsVersion
    path = _store().root / "fundamentals" / stock_code / "ytd.csv.gz"
    if not path.exists():
        raise api_error(404, "fundamental_not_found", f"没有财务数据: {stock_code}")
    try:
        with gzip.open(path, "rt", encoding="utf-8", newline="") as handle:
            rows = list(csv.DictReader(handle))
    except OSError as exc:
        raise api_error(500, "read_failed", f"读取财务数据失败: {exc}")
    return {"stockCode": stock_code, "fieldsVersion": "raw658_v1", "rows": rows[-limit:]}


@router.get("/consistency")
def consistency(session: Session = Depends(get_db)) -> dict[str, Any]:
    """对账文件、批次与结果表，返回只读差异清单。"""
    store = _store()
    on_disk = {
        path.name for path in store.bars_root.iterdir()
        if path.is_dir() and store.bars_file(path.name).exists()
    } if store.bars_root.exists() else set()
    in_db = {row.stock_key for row in session.execute(select(ReviewStrategySummary)).scalars().all()}
    archived = {
        path.name for path in store.archive_root.iterdir() if path.is_dir()
    } if store.archive_root.exists() else set()
    return {
        "missing": sorted(in_db - on_disk - archived),
        "orphan": sorted(on_disk - in_db),
        "archived": sorted(archived),
        "modified": [],
        "unknownBatch": [],
    }


@router.get("/stocks/{stock_key}")
def stock_detail(
    stock_key: str,
    stopMode: str = Query(default="normal"),
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """标的复盘总览与策略排行。"""
    rows = session.execute(
        select(ReviewStrategySummary).where(
            ReviewStrategySummary.stock_key == stock_key,
            ReviewStrategySummary.stop_mode == stopMode,
        )
    ).scalars().all()
    if not rows:
        raise api_error(404, "stock_not_found", f"没有复盘结果: {stock_key}")
    ranked = sorted(rows, key=lambda row: row.strategy_return_pct, reverse=True)
    return {
        "stockKey": stock_key,
        "stockCode": rows[0].stock_code,
        "stockType": rows[0].stock_type,
        "stopMode": stopMode,
        # 弹窗头部与统计卡直接取汇总字段，避免前端再按策略逐个请求。
        "windowStart": rows[0].window_start,
        "windowEnd": rows[0].window_end,
        "dataQuality": rows[0].data_quality,
        "tradeDateCount": rows[0].trade_date_count,
        "strategies": [
            {
                "strategyCode": row.strategy_code,
                "displayName": STRATEGY_NAMES.get(row.strategy_code, row.strategy_code),
                "strategyReturnPct": row.strategy_return_pct,
                "stockReturnPct": row.stock_return_pct,
                "maxDrawdownPct": row.max_drawdown_pct,
                "stockMaxDrawdownPct": row.stock_max_drawdown_pct,
                "sharpe": row.sharpe,
                "tradeCount": row.trade_count,
                "winRate": row.win_rate,
                "currentStatus": row.current_status,
                "isBest": bool(row.is_best),
            }
            for row in ranked
        ],
    }


@router.get("/stocks/{stock_key}/strategies/{strategy_code}")
def strategy_detail(
    stock_key: str,
    strategy_code: str,
    stopMode: str = Query(default="normal"),
    start: str | None = None,
    end: str | None = None,
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """策略汇总卡、日收益曲线与当前状态。"""
    summary = session.scalar(
        select(ReviewStrategySummary).where(
            ReviewStrategySummary.stock_key == stock_key,
            ReviewStrategySummary.strategy_code == strategy_code,
            ReviewStrategySummary.stop_mode == stopMode,
        )
    )
    if summary is None:
        raise api_error(404, "strategy_not_found", f"没有策略结果: {stock_key}/{strategy_code}")

    query = (
        select(ReviewStrategyResult)
        .where(ReviewStrategyResult.summary_id == summary.id)
        .order_by(ReviewStrategyResult.trade_date)
    )
    if start:
        query = query.where(ReviewStrategyResult.trade_date >= start)
    if end:
        query = query.where(ReviewStrategyResult.trade_date <= end)
    points = session.execute(query).scalars().all()
    return {
        "stockKey": stock_key,
        "strategyCode": strategy_code,
        "displayName": STRATEGY_NAMES.get(strategy_code, strategy_code),
        "stopMode": stopMode,
        "summary": {
            "strategyReturnPct": summary.strategy_return_pct,
            "stockReturnPct": summary.stock_return_pct,
            "maxDrawdownPct": summary.max_drawdown_pct,
            "sharpe": summary.sharpe,
            "tradeCount": summary.trade_count,
            "winRate": summary.win_rate,
            "currentStatus": summary.current_status,
            "currentEntryDate": summary.current_entry_date,
            "currentEntryPrice": summary.current_entry_price,
            "scorePeak": summary.score_peak,
            "scoreTrough": summary.score_trough,
        },
        "dayCount": len(points),
        "equityCurve": [
            {
                "tradeDate": point.trade_date,
                "strategyPct": point.strategy_pct,
                "stockPct": point.stock_pct,
                "position": point.position,
                "score": point.score,
            }
            for point in points
        ],
    }


@router.get("/stocks/{stock_key}/strategies/{strategy_code}/trades")
def strategy_trades(
    stock_key: str,
    strategy_code: str,
    stopMode: str = Query(default="normal"),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """分页返回策略交易明细。"""
    query = select(ReviewStrategyTrade).where(
        ReviewStrategyTrade.stock_key == stock_key,
        ReviewStrategyTrade.strategy_code == strategy_code,
        ReviewStrategyTrade.stop_mode == stopMode,
    )
    total = session.scalar(select(func.count()).select_from(query.subquery())) or 0
    rows = session.execute(
        query.order_by(ReviewStrategyTrade.trade_date).limit(limit).offset(offset)
    ).scalars().all()
    return {
        "total": total,
        "items": [
            {
                "tradeDate": row.trade_date,
                "direction": row.direction,
                "price": row.price,
                "priceAdj": row.price_adj,
                "shares": row.shares,
                "reason": row.reason,
                "holdingDays": row.holding_days,
                "returnPct": row.return_pct,
                "equityAfter": row.equity_after,
                "entryScore": row.entry_score,
                "exitScore": row.exit_score,
                "scorePeak": row.score_peak,
                "scoreTrough": row.score_trough,
            }
            for row in rows
        ],
    }
# endregion


# ==========================================
#          Local Agent Package
# ==========================================
# region local-agent-package
class AgentPackageRequest(BaseModel):
    """网页端生成同步组件安装包所需的客户端配置。"""

    serverUrl: str = Field(description="PanWatch 服务端根地址（含 /pw）")
    authToken: str = Field(description="当前浏览器登录 token，写入本地启动脚本")
    tdxDir: str = Field(default=r"C:\zd_zsone", description="招商证券客户端安装目录")
    port: int = Field(default=27531, ge=1, le=65535, description="本地 agent 端口")
    autoClick: bool = Field(default=False, description="是否默认允许自动点击下载按钮")


def _cmd_value(value: str) -> str:
    """转义 cmd 变量值，避免 `%` 被当成环境变量。"""
    return value.replace('"', "").replace("%", "%%")


def _agent_start_script(payload: AgentPackageRequest) -> str:
    """生成客户端双击启动脚本。"""
    origin = urlparse(payload.serverUrl)
    server_origin = f"{origin.scheme}://{origin.netloc}" if origin.scheme and origin.netloc else ""
    values = {
        "PANWATCH_TDX_DIR": payload.tdxDir,
        "PANWATCH_SERVER_URL": payload.serverUrl.rstrip("/"),
        "PANWATCH_AUTH_TOKEN": payload.authToken,
        "PANWATCH_REVIEW_AGENT_PORT": str(payload.port),
        "PANWATCH_REVIEW_AGENT_SECRET": get_agent_secret(),
        "PANWATCH_REVIEW_AGENT_AUTO_CLICK": "1" if payload.autoClick else "0",
        "PANWATCH_REVIEW_AGENT_ALLOWED_ORIGINS": server_origin,
    }
    lines = [
        "@echo off",
        "setlocal",
        'cd /d "%~dp0"',
    ]
    lines.extend(f'set "{key}={_cmd_value(value)}"' for key, value in values.items())
    lines.extend(
        [
            '".venv\\Scripts\\python.exe" -m tools.review_agent',
            "pause",
            "",
        ]
    )
    return "\r\n".join(lines)


def _agent_install_script() -> str:
    """生成 Windows 一键安装脚本。"""
    return "\r\n".join(
        [
            "@echo off",
            "setlocal",
            'cd /d "%~dp0"',
            "where py >nul 2>nul",
            "if %errorlevel%==0 (py -3 -m venv .venv) else (python -m venv .venv)",
            "if errorlevel 1 goto :failed",
            '".venv\\Scripts\\python.exe" -m pip install --upgrade pip',
            '".venv\\Scripts\\python.exe" -m pip install -r requirements-agent.txt',
            "if errorlevel 1 goto :failed",
            'call "%~dp0register_protocol.cmd" < nul',
            "echo INSTALL_OK: run start_agent.cmd",
            "pause",
            "exit /b 0",
            ":failed",
            "echo INSTALL_FAILED",
            "pause",
            "exit /b 1",
            "",
        ]
    )


def _agent_readme() -> str:
    """安装包内的部署说明。"""
    return "\n".join(
        [
            "PanWatch Review Local Agent",
            "",
            "1. Double-click install.cmd to create .venv and install dependencies.",
            "2. Keep TdxW.exe installed; default client dir is C:\\zd_zsone.",
            "3. Double-click start_agent.cmd and keep the window open.",
            "4. install.cmd registers panwatch-agent://; if the agent is closed, the review page can start it (browser confirmation required).",
            "5. In the PanWatch review page, click Data Sync; the agent listens on 127.0.0.1 only.",
            "6. Auto click is OFF by default; click Download in the TdxW dialog when prompted.",
            "7. POST /probe to refresh selectors.json if control text differs on this client.",
            "",
        ]
    )


def build_agent_package(payload: AgentPackageRequest) -> bytes:
    """按浏览器传入的配置生成同步组件 zip。"""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for relative in AGENT_SOURCE_FILES:
            source = REPO_ROOT / relative
            if not source.is_file():
                raise api_error(500, "agent_source_missing", f"同步组件缺少文件: {relative}")
            archive.write(source, AGENT_PACKAGE_PREFIX + relative)
        archive.writestr(
            AGENT_PACKAGE_PREFIX + "requirements-agent.txt",
            "pywin32; platform_system == 'Windows'\nfastapi\nuvicorn\n",
        )
        archive.writestr(AGENT_PACKAGE_PREFIX + "install.cmd", _agent_install_script())
        archive.writestr(AGENT_PACKAGE_PREFIX + "start_agent.cmd", _agent_start_script(payload))
        archive.writestr(AGENT_PACKAGE_PREFIX + "launch_agent.cmd", launch_script(payload.port))
        archive.writestr(AGENT_PACKAGE_PREFIX + "register_protocol.cmd", register_script())
        archive.writestr(AGENT_PACKAGE_PREFIX + "README.txt", _agent_readme())
    return buffer.getvalue()


@router.post("/agent/package")
def download_agent_package(
    payload: AgentPackageRequest,
    session: Session = Depends(get_db),
) -> Response:
    """从网页端下载已带当前登录配置的本地同步组件安装包。"""
    parsed = urlparse(payload.serverUrl)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise api_error(400, "invalid_server_url", "服务端地址必须以 http(s):// 开头")
    if not payload.authToken.strip():
        raise api_error(400, "missing_auth_token", "缺少登录 token，请先登录")
    content = build_agent_package(payload)
    return Response(
        content=content,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="panwatch-review-agent.zip"'},
    )
# endregion
