"""系统任务元数据与运行时状态读取。

系统任务是进程内固定调度的 job，不落库；这里维护稳定的 key/名称/调度描述，
运行时状态（是否注册、running、下次执行）从 scheduler_registry 读取。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SystemTask:
    key: str
    name: str
    description: str
    schedule: str
    scheduler_name: str  # scheduler_registry 中的名字
    job_id: str  # APScheduler job id
    runner: Callable[[], Any] | None = None  # 手动触发函数；None 表示不可直接执行
    has_result: bool = False  # 是否有结构化结果可展示
    result_hint: str = ""  # 无结果时给用户的提示


SYSTEM_TASKS: tuple[SystemTask, ...] = (
    SystemTask(
        key="price_alert_scan", name="价格提醒扫描", description="每分钟扫描启用中的价格提醒规则并触发通知",
        schedule="每 60 秒", scheduler_name="price_alert", job_id="price_alert_scan",
        has_result=True,
    ),
    SystemTask(
        key="price_alert_delivery", name="价格提醒投递", description="处理价格提醒通知的投递队列",
        schedule="每 10 秒", scheduler_name="price_alert", job_id="price_alert_delivery",
    ),
    SystemTask(
        key="price_alert_sr_sync", name="支撑压力位同步", description="开盘前同步自选股的 20 日支撑/压力位并更新提醒区间",
        schedule="交易日 09:15", scheduler_name="price_alert", job_id="price_alert_sr_sync",
        has_result=True,
    ),
    SystemTask(
        key="paper_trading_scan", name="模拟盘扫描", description="模拟盘持仓的行情扫描与信号执行",
        schedule="每 60 秒", scheduler_name="paper_trading", job_id="paper_trading_scan",
        result_hint="已提交后台执行，请到模拟盘页查看结果",
    ),
    SystemTask(
        key="live_trading_scan", name="实操盘监控", description="实操盘持仓的实时监控",
        schedule="每 60 秒", scheduler_name="live_trading", job_id="live_trading_scan",
        result_hint="已提交后台执行，请到实操盘页查看结果",
    ),
    SystemTask(
        key="context_evaluate", name="上下文维护评估", description="评估对话上下文压缩与机会刷新的触发条件",
        schedule="定时", scheduler_name="context", job_id="context_maintenance_evaluate",
        has_result=True,
    ),
    SystemTask(
        key="context_cleanup", name="上下文清理", description="清理过期的对话上下文与临时数据",
        schedule="定时", scheduler_name="context", job_id="context_maintenance_cleanup",
        has_result=True,
    ),
    SystemTask(
        key="mcp_log_cleanup", name="MCP 日志清理", description="清理超过保留期的 MCP 调用审计日志",
        schedule="每天 04:00", scheduler_name="agent", job_id="mcp_log_retention",
        has_result=True,
    ),
)


def _job_state(scheduler: Any, job_id: str) -> dict[str, Any]:
    """从 APScheduler 读取单个 job 的状态；读不到时优雅降级。"""
    state = {"registered": False, "enabled": True, "next_run": None}
    try:
        job = scheduler.get_job(job_id)
        if job is None:
            return state
        state["registered"] = True
        state["enabled"] = bool(getattr(job, "enabled", True))
        next_run = getattr(job, "next_run_time", None)
        if next_run is not None:
            if next_run.tzinfo is None:
                next_run = next_run.replace(tzinfo=timezone.utc)
            state["next_run"] = next_run.isoformat()
    except Exception as exc:
        logger.debug("读取任务状态失败 %s: %s", job_id, exc)
    return state


def list_system_tasks() -> list[dict[str, Any]]:
    """列出系统任务及其运行状态。"""
    from src.platform.scheduling import scheduler_registry

    regs = scheduler_registry.get_all()
    # 真正的触发函数是运行时从 server 单例解析的；静态 runner 字段仅作声明，
    # 不能用它判断 runnable，否则所有任务都会缺少执行按钮。
    available_runners = _resolve_runners()
    out: list[dict[str, Any]] = []
    for task in SYSTEM_TASKS:
        scheduler = regs.get(task.scheduler_name)
        running = bool(scheduler is not None and getattr(scheduler, "running", False))
        job = _job_state(scheduler, task.job_id) if scheduler is not None else _job_state(None, task.job_id)
        out.append(
            {
                "key": task.key,
                "name": task.name,
                "description": task.description,
                "schedule": task.schedule,
                "enabled": job["enabled"],
                "running": running,
                "registered": job["registered"],
                "last_run": None,  # APScheduler 不保留上次执行时间；由各任务自身健康表提供
                "next_run": job["next_run"],
                "runnable": task.key in available_runners,
                "has_result": task.has_result,
                "result_hint": task.result_hint,
            }
        )
    return out


def get_system_task(key: str) -> SystemTask | None:
    return next((task for task in SYSTEM_TASKS if task.key == key), None)


def _resolve_runners() -> dict[str, Callable[[], Any]]:
    """解析手动触发函数；导入失败（CLI/未启动）时留空，由调用方返回明确错误。"""
    runners: dict[str, Callable[[], Any]] = {}
    try:
        import server

        sched = getattr(server, "price_alert_scheduler", None)
        if sched is not None:
            runners["price_alert_scan"] = lambda: sched.trigger_once()
            runners["price_alert_sr_sync"] = lambda: sched.trigger_sr_sync()

        paper = getattr(server, "paper_trading_scheduler", None)
        if paper is not None:
            runners["paper_trading_scan"] = lambda: paper._scan_job()

        live = getattr(server, "live_trading_scheduler", None)
        if live is not None:
            runners["live_trading_scan"] = lambda: live._scan_job()

        context = getattr(server, "context_maintenance_scheduler", None)
        if context is not None:
            runners["context_evaluate"] = lambda: context.evaluate_once()
            runners["context_cleanup"] = lambda: context.cleanup_once()

        # MCP 清理通过 server 暴露的入口调用，避免跨模块直接依赖 api 层。
        prune = getattr(server, "run_mcp_log_cleanup", None)
        if prune is not None:
            runners["mcp_log_cleanup"] = lambda: f"已清理 {prune()} 条日志"
    except Exception as exc:
        logger.warning("解析系统任务触发函数失败: %s", exc)

    # price_alert_delivery 由扫描入队后独立 worker 处理，不提供单独触发。
    return runners


async def run_system_task(key: str) -> dict[str, Any]:
    """手动触发系统任务；返回结果摘要或 queued 提示。"""
    import inspect

    task = get_system_task(key)
    if task is None:
        raise LookupError("任务不存在")
    runner = _resolve_runners().get(key)
    if runner is None:
        raise RuntimeError("任务不可执行或未启动")

    result = runner()
    if inspect.isawaitable(result):
        result = await result
    return _normalize_result(task, result)


def _normalize_result(task: SystemTask, result: Any) -> dict[str, Any]:
    if task.has_result:
        if isinstance(result, dict):
            return {"ok": True, "queued": False, "result": result}
        return {"ok": True, "queued": False, "result": {"message": str(result)}}
    return {"ok": True, "queued": True, "message": task.result_hint or "已提交后台执行"}
