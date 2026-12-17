"""任务中心聚合 API：一处列出系统全部任务并提供手动触发。"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from src.modules.tasks.registry import list_system_tasks, run_system_task
from src.platform.persistence.database import get_db
from src.platform.persistence.models import AssistantTaskRun, ChatConversation, PriceAlertRule, Stock
from src.web.errors import api_error

logger = logging.getLogger(__name__)
router = APIRouter()


def _utc(value: Any) -> str:
    if value is None:
        return ""
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _agent_group() -> dict[str, Any]:
    """Agent 任务由 Agent 页负责，这里只做摘要与跳转，不重复触发逻辑。"""
    from src.modules.automation.agent_catalog import WORKFLOW_AGENT_NAMES

    items = [
        {
            "key": name,
            "name": name,
            "runnable": False,
            "note": "请在 Agent 页查看与执行",
        }
        for name in WORKFLOW_AGENT_NAMES
    ]
    return {
        "kind": "agent",
        "label": "Agent 定时任务",
        "items": items,
        "link": "/agents",
        "link_label": "前往 Agent 页",
    }


def _price_alert_group(db: Session) -> dict[str, Any]:
    rules = (
        db.query(PriceAlertRule, Stock)
        .join(Stock, PriceAlertRule.stock_id == Stock.id)
        .order_by(PriceAlertRule.updated_at.desc(), PriceAlertRule.id.desc())
        .limit(100)
        .all()
    )
    items = [
        {
            "id": rule.id,
            "key": f"price_alert_rule:{rule.id}",
            "name": rule.name or f"{stock.name or stock.symbol} 提醒",
            "symbol": stock.symbol,
            "market": stock.market,
            "enabled": bool(rule.enabled),
            "schedule": "行情轮询命中时",
            "last_run": _utc(rule.last_trigger_at),
            "next_run": None,
            "runnable": False,  # 单条测试走 /alerts 页，避免本页触发产生通知
            "history": f"/alerts?rule_id={rule.id}",
            "note": "在提醒页测试或扫描",
        }
        for rule, stock in rules
    ]
    return {
        "kind": "price_alert",
        "label": "价格提醒规则",
        "items": items,
        "link": "/alerts",
        "link_label": "前往提醒页",
    }


def _assistant_group(db: Session) -> dict[str, Any]:
    rows = (
        db.query(AssistantTaskRun, ChatConversation)
        .join(ChatConversation, AssistantTaskRun.conversation_id == ChatConversation.id)
        .order_by(AssistantTaskRun.id.desc())
        .limit(30)
        .all()
    )
    items = [
        {
            "id": task.id,
            "key": f"assistant_task:{task.id}",
            "name": conversation.title or f"助手任务 #{task.id}",
            "status": task.status,
            "conversation_id": task.conversation_id,
            "created_at": _utc(task.created_at),
            "runnable": False,  # 依赖原会话上下文，只展示与跳转
            "history": f"/assistant/{task.conversation_id}",
            "note": "一次性对话任务，请到会话查看",
        }
        for task, conversation in rows
    ]
    return {
        "kind": "assistant",
        "label": "助手任务",
        "items": items,
        "link": "/assistant",
        "link_label": "前往助手",
    }


@router.get("")
def list_tasks(db: Session = Depends(get_db)) -> dict[str, Any]:
    """聚合全部任务分组。各组失败不影响其它组展示。"""
    groups: list[dict[str, Any]] = [
        {"kind": "system", "label": "系统调度任务", "items": list_system_tasks(), "link": None, "link_label": ""},
    ]
    for kind, builder in (
        ("agent", lambda: _agent_group()),
        ("price_alert", lambda: _price_alert_group(db)),
        ("assistant", lambda: _assistant_group(db)),
    ):
        try:
            groups.append(builder())
        except Exception as exc:
            logger.warning("任务分组 %s 读取失败: %s", kind, exc)
            groups.append({"kind": kind, "label": kind, "items": [], "link": None, "link_label": "", "error": "读取失败"})
    return {"generated_at": _utc(datetime.now(timezone.utc)), "groups": groups}


@router.post("/system/{key}/run")
async def run_task(key: str) -> dict[str, Any]:
    """手动触发系统任务；有结果返回摘要，无结果返回 queued 提示。"""
    try:
        return await run_system_task(key)
    except LookupError as exc:
        raise api_error(404, "task_not_found", str(exc)) from exc
    except RuntimeError as exc:
        raise api_error(409, "task_not_runnable", str(exc)) from exc
    except Exception as exc:
        logger.exception("手动执行任务 %s 失败", key)
        raise api_error(500, "task_run_failed", f"任务执行失败: {exc}") from exc
