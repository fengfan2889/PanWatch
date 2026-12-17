"""逐股复盘计算任务：后台线程一次算一只，供页面轮询进度。

上传与计算解耦后，导入接口只落数据；计算由本模块异步推进。任务状态存内存，
适合测试阶段的小批量选股；每只标的独立事务，失败不影响其它标的。

Example:
    task = start_compute(["sh600000", "sz000001"])
    while task.state not in ("done", "failed"):
        print(task.done, task.total)
"""

# region imports
from __future__ import annotations

import logging
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable

from sqlalchemy.orm import Session

from src.modules.review.services.store import ReviewFileStore
from src.platform.persistence.database import SessionLocal
from src.platform.runtime.paths import get_data_dir
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
VALID_STATES = ("queued", "running", "done", "failed")
# endregion


@dataclass
class ComputeTask:
    """一次逐股计算任务的状态。"""

    id: str
    state: str = "queued"
    detail: str = ""
    total: int = 0
    done: int = 0
    current_stock: str = ""
    stock_keys: list[str] = field(default_factory=list)
    done_stocks: list[str] = field(default_factory=list)
    failed_stocks: list[str] = field(default_factory=list)
    run_ids: list[int] = field(default_factory=list)
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now().isoformat())

    @property
    def progress_percent(self) -> int:
        """返回 0-100 的整数进度。"""
        if self.total <= 0:
            return 0
        return min(100, max(0, round(self.done * 100 / self.total)))

    def as_dict(self) -> dict[str, Any]:
        """转成 HTTP 响应字典。"""
        return {
            "taskId": self.id,
            "state": self.state,
            "detail": self.detail,
            "total": self.total,
            "done": self.done,
            "currentStock": self.current_stock,
            "progressPercent": self.progress_percent,
            "stockKeys": self.stock_keys,
            "doneStocks": self.done_stocks,
            "failedStocks": self.failed_stocks,
            "runIds": self.run_ids,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        }


class ComputeTaskRunner:
    """管理内存中的逐股计算任务。"""

    def __init__(
        self,
        compute_one: Callable[[Session, str, ReviewFileStore], int | None],
    ) -> None:
        """构造任务运行器。

        Args:
            compute_one: 计算单只标的的回调，接收会话、标的键与文件存储，返回 run id。
        """
        self._compute_one = compute_one
        self._tasks: dict[str, ComputeTask] = {}
        self._lock = threading.Lock()

    def start(self, stock_keys: list[str]) -> ComputeTask:
        """创建任务并异步逐股计算。"""
        keys = list(dict.fromkeys(stock_keys))
        task = ComputeTask(id=uuid.uuid4().hex, total=len(keys), stock_keys=keys)
        with self._lock:
            self._tasks[task.id] = task
        task.state = "running"
        task.detail = f"待计算 {len(keys)} 只标的"
        threading.Thread(target=self._run, args=(task,), daemon=True).start()
        return task

    def get(self, task_id: str) -> ComputeTask | None:
        """查询任务。"""
        with self._lock:
            return self._tasks.get(task_id)

    def _run(self, task: ComputeTask) -> None:
        """后台逐股计算；每只独立 session 与事务。"""
        store = ReviewFileStore(get_data_dir() / "review")
        for key in task.stock_keys:
            task.current_stock = key
            task.updated_at = datetime.now().isoformat()
            LOGGER.info("逐股计算 %s：%s (%d/%d)", task.id[:8], key, task.done + 1, task.total)
            session: Session = SessionLocal()
            try:
                run_id = self._compute_one(session, key, store)
                session.commit()
                if run_id is not None:
                    task.run_ids.append(run_id)
                task.done_stocks.append(key)
            except Exception as exc:  # 单只失败不影响其它标的
                session.rollback()
                LOGGER.warning("逐股计算 %s 失败：%s", key, exc)
                task.failed_stocks.append(key)
                task.detail = f"{key} 计算失败：{exc}"
            finally:
                session.close()
                task.done += 1
                task.updated_at = datetime.now().isoformat()
        task.current_stock = ""
        task.state = "done" if not task.failed_stocks else "failed"
        task.detail = (
            f"计算完成：成功 {len(task.done_stocks)} 只，失败 {len(task.failed_stocks)} 只"
        )
        task.updated_at = datetime.now().isoformat()
        LOGGER.info("逐股计算 %s 结束：%s", task.id[:8], task.detail)
