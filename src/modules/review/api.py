"""复盘模块 HTTP 接口。

列表一次返回 9 主列与 7 策略收益，前端不得为每个策略再发请求。
同步任务的状态机与进度由本地组件推进，服务端只负责受理与查询。

Example:
    app.include_router(router, prefix="/api/review")
"""

# region imports
from __future__ import annotations

import csv
import gzip
import logging
import uuid
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from src.modules.review.api_extra import router as extra_router
from src.modules.review.services.freshness import (
    FreshnessState,
    missing_report_periods,
    parse_gpcw_manifest,
)
from src.modules.review.services.sync_ticket import create_local_ticket
from src.modules.review.parsers.gbbq import DividendEvent
from src.modules.review.services.compute_service import score_suggestions_for_quotes
from src.modules.review.services.store import ReviewFileStore
from src.modules.review.strategies.engine import STRATEGY_CODES, apply_qfq
from src.platform.persistence.database import get_db
from src.platform.scheduling.timezone import format_app_time
from src.platform.persistence.models import (
    ReviewImportBatch,
    ReviewStrategyResult,
    ReviewStrategySummary,
    Stock,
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
router.include_router(extra_router)

MARKET_PREFIX = {
    "sh": "sh",
    "sz": "sz",
    "bj": "bj",
    "cyb": "sz",
}
BOARD_CODES = {
    "sh": ("60", "68"),
    "sz": ("00", "30"),
    "bj": ("43", "83", "87", "88", "92"),
    "cyb": ("30",),
}
SORTABLE = {
    "returnPct", "changePct", "strategyReturnPct", "strategyCount",
    "dataEnd", "status", "stockCode", "stockName", "board",
}
TASK_STATES = (
    "checking", "launching", "waiting_network", "downloading",
    "waiting_confirm", "waiting_manual", "uploading", "computing",
    "done", "partial", "failed",
)
# endregion


class SummaryItem(BaseModel):
    """列表一行。"""

    stockKey: str
    stockCode: str
    stockName: str = ""
    stockType: str
    board: str | None
    lastPrice: float
    changePct: float
    strategyReturnPct: float
    bestStrategy: str
    strategyCount: int
    dataEnd: str
    status: str
    dataQuality: str
    strategyReturns: dict[str, float] = Field(default_factory=dict)


class SummaryResponse(BaseModel):
    """列表响应。"""

    items: list[SummaryItem]
    total: int


def _market_match(stock_key: str, stock_code: str, stock_type: str, market: str) -> bool:
    """市场多选筛选；指数按 `stockKey` 的市场前缀匹配。"""
    if stock_type == "index":
        return stock_key_market(stock_key, market)
    return stock_code.startswith(BOARD_CODES.get(market, ()))


def stock_key_market(stock_key: str, market: str) -> bool:
    """指数键（`sh000001`）按前缀匹配市场。"""
    return stock_key.startswith(MARKET_PREFIX.get(market, ""))


def _parse_stock_keys(raw: str) -> set[str]:
    """把逗号分隔的选股输入规范化为 6 位代码集合；兼容 `sh600000` 与中文逗号。"""
    keys: set[str] = set()
    for part in raw.replace("，", ",").split(","):
        digits = "".join(char for char in part.strip() if char.isdigit())
        if digits:
            keys.add(digits[-6:])
    return keys


@router.get("/summary", response_model=SummaryResponse)
def get_summary(
    markets: list[str] = Query(default=["sh", "sz", "cyb"]),
    sort: str = Query(default="strategyReturnPct"),
    order: str = Query(default="desc"),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    stockKeys: str = Query(default=""),
    session: Session = Depends(get_db),
) -> SummaryResponse:
    """返回复盘列表，策略收益一次带出。

    Args:
        markets: 市场多选，默认上海 + 深圳 + 创业板。
        sort: 主列或 `strategy:{code}`。
        order: `asc` / `desc`。
        limit: 每页条数。
        offset: 偏移。
        stockKeys: 逗号分隔的标的筛选，传入时只返回这些标的，避免默认前 50 行漏掉持仓/关注。
        session: 数据库会话。

    Returns:
        SummaryResponse: 列表行与总数。

    Raises:
        HTTPException: 排序字段不在白名单。
    """
    if sort.startswith("strategy:"):
        strategy_code = sort.split(":", 1)[1]
        if strategy_code not in STRATEGY_CODES:
            raise api_error(400, "invalid_sort", f"不支持的策略排序: {strategy_code}")
    elif sort in SORTABLE:
        strategy_code = ""
    else:
        raise api_error(400, "invalid_sort", f"不支持的排序字段: {sort}")

    rows = session.execute(
        select(ReviewStrategySummary).where(ReviewStrategySummary.is_best.is_(True))
    ).scalars().all()
    filtered = [
        row for row in rows
        if any(_market_match(row.stock_key, row.stock_code, row.stock_type, market) for market in markets)
    ]

    # 持仓/关注过滤必须在服务端完成：默认 limit=50 只返回收益前列，低收益持仓会被漏掉。
    if stockKeys.strip():
        selected = _parse_stock_keys(stockKeys)
        filtered = [
            row for row in filtered
            if _parse_stock_keys(row.stock_code) & selected
            or _parse_stock_keys(row.stock_key) & selected
        ]

    # 名称来自标的库，按代码映射一次，避免每行重复查询；同名代码优先取 A 股记录。
    name_by_code: dict[str, str] = {}
    for symbol, name, market in session.execute(
        select(Stock.symbol, Stock.name, Stock.market)
    ).all():
        if symbol not in name_by_code or str(market).upper().startswith("CN"):
            name_by_code[symbol] = name

    all_returns = {
        row.stock_key: dict(
            session.execute(
                select(ReviewStrategySummary.strategy_code, ReviewStrategySummary.strategy_return_pct)
                .where(ReviewStrategySummary.stock_key == row.stock_key)
            ).all()
        )
        for row in filtered
    }

    def sort_value(row: ReviewStrategySummary) -> float | str:
        if strategy_code:
            return all_returns[row.stock_key].get(strategy_code, float("-inf"))
        if sort == "stockName":
            return name_by_code.get(row.stock_code, "")
        return getattr(row, {
            "returnPct": "strategy_return_pct",
            "changePct": "stock_return_pct",
            "strategyReturnPct": "strategy_return_pct",
            "strategyCount": "trade_date_count",
            "dataEnd": "window_end",
            "status": "data_quality",
            "stockCode": "stock_code",
            "board": "market",
        }[sort])

    filtered.sort(key=sort_value, reverse=order != "asc")

    store = ReviewFileStore(get_data_dir() / "review")
    items: list[SummaryItem] = []
    for row in filtered[offset : offset + limit]:
        last_price, change_pct = _latest_quote(store, row.stock_key)
        items.append(
            SummaryItem(
                stockKey=row.stock_key,
                stockCode=row.stock_code,
                stockName=name_by_code.get(row.stock_code, ""),
                stockType=row.stock_type,
                board=None if row.stock_type == "index" else infer_board(row.stock_code),
                lastPrice=last_price,
                changePct=change_pct,
                strategyReturnPct=row.strategy_return_pct,
                bestStrategy=row.strategy_code,
                strategyCount=session.scalar(
                    select(func.count()).select_from(ReviewStrategySummary)
                    .where(ReviewStrategySummary.stock_key == row.stock_key)
                ) or 0,
                dataEnd=row.window_end,
                status=row.data_quality,
                dataQuality=row.data_quality,
                strategyReturns={key: float(value) for key, value in all_returns[row.stock_key].items()},
            )
        )
    return SummaryResponse(items=items, total=len(filtered))


def _latest_quote(store: ReviewFileStore, stock_key: str) -> tuple[float, float]:
    """从文件读取最新收盘价与当日涨跌幅。"""
    bars = store.read_bars(stock_key)
    if not bars:
        return 0.0, 0.0
    last = bars[-1].close
    if len(bars) < 2 or not bars[-2].close:
        return last, 0.0
    return last, (last / bars[-2].close - 1) * 100


def infer_board(code: str) -> str:
    """按代码前缀推导板块，不落库。"""
    if code.startswith(("300", "301")):
        return "cyb"
    if code.startswith(("688", "689")):
        return "kcb"
    if code.startswith(("43", "83", "87", "88", "92")):
        return "bj"
    if code.startswith("6"):
        return "sh"
    if code.startswith(("0", "3")):
        return "sz"
    return "other"


@router.get("/stocks/{stock_key}/strategies/{strategy_code}/score-log")
def get_score_log(
    stock_key: str,
    strategy_code: str,
    start: str | None = None,
    end: str | None = None,
    session: Session = Depends(get_db),
) -> dict[str, Any]:
    """返回总分策略的分值构成（按需从日结果重算）。

    Args:
        stock_key: 统一键。
        strategy_code: 只有 `score_total` 支持。
        start: 起始日。
        end: 结束日。
        session: 数据库会话。

    Returns:
        dict: 每日评分序列。

    Raises:
        HTTPException: 策略不是 `score_total`。
    """
    if strategy_code != "score_total":
        raise api_error(400, "unsupported_strategy", "分值日志仅支持 score_total")

    query = (
        select(ReviewStrategyResult.trade_date, ReviewStrategyResult.score)
        .join(ReviewStrategySummary, ReviewStrategyResult.summary_id == ReviewStrategySummary.id)
        .where(
            ReviewStrategySummary.stock_key == stock_key,
            ReviewStrategySummary.strategy_code == strategy_code,
        )
    )
    if start:
        query = query.where(ReviewStrategyResult.trade_date >= start)
    if end:
        query = query.where(ReviewStrategyResult.trade_date <= end)
    rows = session.execute(query.order_by(ReviewStrategyResult.trade_date)).all()
    bars = ReviewFileStore(get_data_dir() / "review").read_bars(stock_key)
    event_path = ReviewFileStore(get_data_dir() / "review").bars_dir(stock_key) / "corporate_actions.json"
    events: list[DividendEvent] = []
    if event_path.exists():
        try:
            import json

            events = [DividendEvent(**item) for item in json.loads(event_path.read_text(encoding="utf-8"))]
        except (OSError, TypeError, ValueError) as exc:
            LOGGER.warning("读取复权事件失败：%s", exc)
    quotes = apply_qfq(bars, events)
    suggestions = score_suggestions_for_quotes(quotes)
    evidence_by_date = {
        quote.trade_date: [
            {"key": item.key, "delta": item.delta, "tag": item.tag}
            for item in suggestion.evidence
        ]
        for quote, suggestion in zip(quotes, suggestions)
    }
    return {
        "stockKey": stock_key,
        "strategyCode": strategy_code,
        "points": [
            {"tradeDate": date, "score": score, "evidence": evidence_by_date.get(date, [])}
            for date, score in rows
        ],
    }


class SyncTaskResponse(BaseModel):
    """同步任务状态。"""

    id: str
    state: str
    createdAt: str
    detail: str = ""
    ticket: str = ""


_TASKS: dict[str, dict[str, str]] = {}


@router.post("/sync/preflight")
def sync_preflight(
    text: str = "",
    local_periods: list[str] = Query(default=[]),
) -> dict[str, Any]:
    """返回财务待下载报告期。

    Args:
        text: `gpcw.txt` 内容。
        local_periods: 本地已有报告期。

    Returns:
        dict: 服务端最新报告期与缺失期。
    """
    periods = [period for period, _size in parse_gpcw_manifest(text)]
    missing = missing_report_periods(periods, local_periods)
    return {
        "serverLatest": periods[0] if periods else "",
        "missingPeriods": missing,
        "dailyStates": {},
    }


class SyncStatusResponse(BaseModel):
    """同步弹窗展示的服务端数据状态。"""

    dailyEnd: str
    financialPeriod: str
    stockCount: int
    staleCount: int
    lastBatchAt: str


def _server_sync_status(session: Session) -> SyncStatusResponse:
    """从已落盘文件与库内汇总计算服务端数据状态。"""
    store = ReviewFileStore(get_data_dir() / "review")
    bars = store.read_bars("sh000001")
    period = ""
    fundamentals_root = store.root / "fundamentals"
    if fundamentals_root.is_dir():
        periods: list[str] = []
        for path in fundamentals_root.glob("*/ytd.csv.gz"):
            try:
                with gzip.open(path, "rt", encoding="utf-8", newline="") as handle:
                    row = next(csv.DictReader(handle), None)
                if row and row.get("report_period"):
                    periods.append(str(row["report_period"]))
            except (OSError, EOFError, StopIteration) as exc:
                LOGGER.debug("读取财务期失败 %s: %s", path, exc)
        period = max(periods) if periods else ""
    count = session.scalar(select(func.count()).select_from(ReviewStrategySummary)) or 0
    stale = session.scalar(
        select(func.count()).select_from(ReviewStrategySummary)
        .where(ReviewStrategySummary.data_quality != "fresh")
    ) or 0
    last_batch = session.scalar(select(func.max(ReviewImportBatch.created_at)))
    return SyncStatusResponse(
        dailyEnd=bars[-1].trade_date if bars else "",
        financialPeriod=period,
        stockCount=int(count),
        staleCount=int(stale),
        # 批次时间在库里是无时区 UTC，直接 isoformat 会把 CST 时间显示成 8 小时前。
        lastBatchAt=format_app_time(last_batch) if last_batch else "",
    )


@router.get("/sync/status", response_model=SyncStatusResponse)
def sync_status(session: Session = Depends(get_db)) -> SyncStatusResponse:
    """返回服务端已导入行情与财务的截止时间。

    Args:
        session: 数据库会话。

    Returns:
        SyncStatusResponse: 服务端数据状态。
    """
    return _server_sync_status(session)


@router.post("/sync/tasks", response_model=SyncTaskResponse)
def create_sync_task(trigger: str = Query(default="manual")) -> SyncTaskResponse:
    """创建同步任务。

    Args:
        trigger: `manual` / `agent` / `schedule`。

    Returns:
        SyncTaskResponse: 初始状态为 `checking` 的任务。
    """
    task_id = uuid.uuid4().hex
    _TASKS[task_id] = {
        "id": task_id,
        "state": "checking",
        "createdAt": datetime.now().isoformat(),
        "detail": f"trigger={trigger}",
        "ticket": create_local_ticket(task_id),
    }
    LOGGER.info("创建同步任务 %s，触发方式 %s", task_id, trigger)
    return SyncTaskResponse(**_TASKS[task_id])


@router.get("/sync/tasks/{task_id}", response_model=SyncTaskResponse)
def get_sync_task(task_id: str) -> SyncTaskResponse:
    """查询同步任务。

    Args:
        task_id: 任务 id。

    Returns:
        SyncTaskResponse: 任务状态。

    Raises:
        HTTPException: 任务不存在。
    """
    if task_id not in _TASKS:
        raise api_error(404, "task_not_found", f"任务不存在: {task_id}")
    return SyncTaskResponse(**_TASKS[task_id])


def transition_task(task_id: str, state: str, detail: str = "") -> None:
    """推进任务状态，仅供本地组件内部调用。

    Args:
        task_id: 任务 id。
        state: 新状态，必须是已知状态。
        detail: 进度说明。

    Raises:
        ValueError: 状态非法或任务不存在。
    """
    if state not in TASK_STATES:
        raise ValueError(f"非法任务状态: {state}")
    if task_id not in _TASKS:
        raise ValueError(f"任务不存在: {task_id}")
    _TASKS[task_id]["state"] = state
    _TASKS[task_id]["detail"] = detail
