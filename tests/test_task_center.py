"""任务中心：系统任务清单、手动触发分派与聚合结构覆盖。"""

from __future__ import annotations

from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.modules.tasks import api as task_api
from src.modules.tasks import registry
from src.platform.persistence.database import Base
from src.platform.persistence.models import AssistantTaskRun, ChatConversation, PriceAlertRule, Stock


def _setup():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    stock = Stock(symbol="600519", name="贵州茅台", market="CN")
    db.add(stock)
    db.commit()
    return db, stock


def test_system_tasks_have_unique_keys_and_valid_runners():
    """系统任务 key 唯一，调度器名与 job id 都已声明。"""
    keys = [t.key for t in registry.SYSTEM_TASKS]
    assert len(keys) == len(set(keys))
    for task in registry.SYSTEM_TASKS:
        assert task.scheduler_name
        assert task.job_id
        assert task.name


def test_list_system_tasks_degrades_gracefully_without_schedulers():
    """未启动调度器（CLI）时仍能列出任务，状态为未运行/未注册。"""
    tasks = registry.list_system_tasks()
    assert len(tasks) == len(registry.SYSTEM_TASKS)
    for item in tasks:
        assert item["runnable"] in (True, False)
        assert item["running"] in (True, False)


def test_list_system_tasks_reads_running_state_from_registry():
    """从 scheduler_registry 读到运行中的调度器时反映真实状态。"""

    class FakeJob:
        enabled = True

        def __init__(self):
            from datetime import datetime, timedelta, timezone
            self.next_run_time = datetime.now(timezone.utc) + timedelta(minutes=5)

    class FakeScheduler:
        running = True

        def get_job(self, job_id):
            return FakeJob() if job_id == "price_alert_scan" else None

    with patch("src.platform.scheduling.scheduler_registry.get_all", return_value={"price_alert": FakeScheduler()}):
        tasks = registry.list_system_tasks()
    scan = next(t for t in tasks if t["key"] == "price_alert_scan")
    assert scan["running"] is True
    assert scan["registered"] is True
    assert scan["next_run"] is not None
    sr = next(t for t in tasks if t["key"] == "price_alert_sr_sync")
    assert sr["registered"] is False


def test_list_system_tasks_marks_resolved_runners_runnable():
    """调度器已启动时，系统任务应暴露手动执行入口。"""
    from types import SimpleNamespace

    import server

    fake_scheduler = SimpleNamespace(
        trigger_once=lambda: {},
        trigger_sr_sync=lambda: {},
        _scan_job=lambda: None,
        evaluate_once=lambda: {},
        cleanup_once=lambda: {},
    )
    with (
        patch.object(server, "price_alert_scheduler", fake_scheduler),
        patch.object(server, "paper_trading_scheduler", fake_scheduler),
        patch.object(server, "live_trading_scheduler", fake_scheduler),
        patch.object(server, "context_maintenance_scheduler", fake_scheduler),
    ):
        tasks = registry.list_system_tasks()

    runnable = {item["key"] for item in tasks if item["runnable"]}
    assert runnable == {
        "price_alert_scan", "price_alert_sr_sync", "paper_trading_scan",
        "live_trading_scan", "context_evaluate", "context_cleanup",
        "mcp_log_cleanup",
    }
    assert "price_alert_delivery" not in runnable


def test_run_system_task_result_and_queued_semantics():
    """有结果任务返回结构化摘要，无结果任务返回 queued 提示。"""
    import asyncio
    from src.modules.tasks.registry import SystemTask

    task_with_result = SystemTask("k1", "n", "d", "s", "agent", "j", has_result=True)
    task_no_result = SystemTask("k2", "n", "d", "s", "agent", "j", result_hint="已提交")

    assert registry._normalize_result(task_with_result, {"created": 2}) == {
        "ok": True, "queued": False, "result": {"created": 2}
    }
    assert registry._normalize_result(task_no_result, None) == {
        "ok": True, "queued": True, "message": "已提交"
    }

    # run_system_task 是异步函数；这里用 asyncio.run 覆盖查找失败路径。
    with pytest.raises(LookupError):
        asyncio.run(registry.run_system_task("does_not_exist"))


def test_aggregate_groups_include_all_four_categories():
    """聚合接口包含系统/Agent/价格提醒/助手四组。"""
    db, stock = _setup()
    data = task_api.list_tasks(db)
    kinds = [g["kind"] for g in data["groups"]]
    assert kinds == ["system", "agent", "price_alert", "assistant"]
    assert data["generated_at"]


def test_aggregate_includes_price_alert_rules():
    """价格提醒规则作为任务列出，含历史入口。"""
    db, stock = _setup()
    rule = PriceAlertRule(
        stock_id=stock.id, name="茅台提醒",
        condition_group={"op": "and", "items": [{"type": "price", "op": ">=", "value": 100}]},
    )
    db.add(rule)
    db.commit()
    data = task_api.list_tasks(db)
    group = next(g for g in data["groups"] if g["kind"] == "price_alert")
    assert len(group["items"]) == 1
    assert group["items"][0]["name"] == "茅台提醒"
    assert group["items"][0]["history"] == f"/alerts?rule_id={rule.id}"
    assert group["items"][0]["runnable"] is False


def test_aggregate_includes_assistant_tasks_with_navigation():
    """助手任务列出并带会话跳转，不可直接重跑。"""
    db, stock = _setup()
    conv = ChatConversation(title="研究会话")
    db.add(conv)
    db.commit()
    task = AssistantTaskRun(conversation_id=conv.id, status="running", user_message_id=None, context={})
    db.add(task)
    db.commit()
    data = task_api.list_tasks(db)
    group = next(g for g in data["groups"] if g["kind"] == "assistant")
    assert len(group["items"]) == 1
    assert group["items"][0]["history"] == f"/assistant/{conv.id}"
    assert group["items"][0]["runnable"] is False


def test_aggregate_is_resilient_to_group_failure():
    """某分组读取失败时其它分组仍返回。"""
    db, stock = _setup()
    with patch.object(task_api, "_price_alert_group", side_effect=RuntimeError("boom")):
        data = task_api.list_tasks(db)
    kinds = [g["kind"] for g in data["groups"]]
    assert "system" in kinds and "assistant" in kinds
    price = next(g for g in data["groups"] if g["kind"] == "price_alert")
    assert price["items"] == []
    assert price.get("error") == "读取失败"
