"""Local Agent 的 HTTP 入口。

服务只绑定 127.0.0.1；`/sync` 必须携带服务端签发的短期票据，票据与任务 id 绑定。

Example:
    uvicorn.run(create_app(), host="127.0.0.1", port=27531)
"""

# region imports
from __future__ import annotations

from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

from src.modules.review.services.sync_ticket import verify_local_ticket
from tools.review_agent.config import AgentConfig
from tools.review_agent.service import LocalAgent, WindowDriver, Uploader
# endregion


def create_app(
    config: AgentConfig | None = None,
    *,
    agent: LocalAgent | None = None,
    driver: WindowDriver | None = None,
    uploader: Uploader | None = None,
) -> FastAPI:
    """构造 FastAPI 应用。

    Args:
        config: 代理配置；缺省读环境变量。
        agent: 可注入的代理实例，便于测试。
        driver: 可注入的窗口驱动。
        uploader: 可注入的上传器。

    Returns:
        FastAPI: 本地代理应用。
    """
    runtime_config = config or AgentConfig.from_env()
    runtime_agent = agent or LocalAgent(runtime_config, driver=driver, uploader=uploader)
    app = FastAPI(title="PanWatch Review Local Agent", docs_url=None, redoc_url=None)
    # 浏览器从 PanWatch 服务端域名访问页面，再请求本机 loopback agent，
    # 因此必须放行服务端 origin；同步接口仍有短期票据校验。
    origins = {
        "http://localhost",
        "http://127.0.0.1",
        runtime_config.server_origin,
        *runtime_config.allowed_origins,
    }
    origins.discard("")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(origins),
        allow_origin_regex=r"http://(localhost|127\.0\.0\.1):\d+",
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type", "Authorization"],
    )

    def require_ticket(ticket: str = Query(""), taskId: str = Query("")) -> None:
        """校验短期票据，失败返回 401。"""
        if not ticket or not taskId:
            raise HTTPException(status_code=401, detail="缺少同步票据")
        try:
            verify_local_ticket(ticket, taskId, secret=runtime_config.secret)
        except ValueError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc

    @app.get("/health")
    def health() -> dict[str, Any]:
        """返回客户端路径、主站连接态、自动点击开关与选择器状态。"""
        return runtime_agent.health()

    @app.get("/data-status")
    def data_status() -> dict[str, Any]:
        """只读返回本地数据截止与待下载财务期。"""
        return runtime_agent.data_status()

    @app.post("/probe")
    def probe() -> dict[str, Any]:
        """采样控件并写入 `selectors.json` 草稿。"""
        return runtime_agent.probe()

    @app.post("/sync")
    def start_sync(
        ticket: str = Query(""),
        taskId: str = Query(""),
    ) -> dict[str, Any]:
        """带票据触发同步；无票据或票据失配返回 401。"""
        require_ticket(ticket, taskId)
        task = runtime_agent.start_sync(taskId)
        return task.as_dict()

    @app.post("/local/update")
    def start_local_update(
        ticket: str = Query(""),
        taskId: str = Query(""),
    ) -> dict[str, Any]:
        """只更新本地客户端数据，不上传。"""
        require_ticket(ticket, taskId)
        task = runtime_agent.start_local_update(taskId)
        return task.as_dict()

    @app.post("/local/upload")
    def start_local_upload(
        ticket: str = Query(""),
        taskId: str = Query(""),
        stockKeys: str = Query(default=""),
    ) -> dict[str, Any]:
        """把本地数据同步到服务端；stockKeys 为逗号分隔的标的代码时只传选中股票。"""
        require_ticket(ticket, taskId)
        keys = [part.strip() for part in stockKeys.split(",") if part.strip()]
        task = runtime_agent.start_local_upload(taskId, keys)
        return task.as_dict()

    @app.get("/sync/{task_id}")
    def get_sync(task_id: str) -> dict[str, Any]:
        """查询本地同步进度。"""
        task = runtime_agent.status(task_id)
        if task is None:
            raise HTTPException(status_code=404, detail="任务不存在")
        return task.as_dict()

    return app
# endregion
