"""复盘 API 测试。

用独立 FastAPI app 挂 router，覆盖市场多选、策略收益一次带出、
分值日志与同步任务状态机。

Example:
    python -m pytest tests/test_review_api.py -v
"""

# region imports
from __future__ import annotations

import io
import time
import zipfile
from datetime import datetime

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from src.modules.review.api import transition_task, router
from src.modules.review.parsers.day import DayBar
from src.modules.review.parsers.gpcw import (
    FLOAT_COUNT,
    GPCW_HEADER,
    GPCW_INDEX,
    RECORD_SIZE,
)
from src.modules.review.services.compute_service import (
    backtest_sequence,
    persist_sequences,
)
from src.modules.review.services.compute_task import ComputeTaskRunner
from src.modules.review.services.store import ReviewFileStore
from src.modules.review.strategies.engine import Signal, apply_qfq
from src.platform.persistence.database import Base, get_db
from src.platform.persistence.migrations import run_versioned_migrations
from src.platform.persistence.models import ReviewImportBatch, ReviewRun, Stock
# endregion


def _client() -> tuple[TestClient, sessionmaker]:
    """构造带内存库的测试客户端。"""
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    run_versioned_migrations(engine)
    factory = sessionmaker(bind=engine)
    app = FastAPI()
    app.include_router(router, prefix="/api/review")
    app.dependency_overrides[get_db] = lambda: factory()
    return TestClient(app), factory


def _seed(factory: sessionmaker) -> None:
    """写入两只票的 21 条序列。"""
    quotes = apply_qfq(
        [DayBar(f"2026-12-{day:02d}", 10 + day * 0.1, 10 + day * 0.1, 10 + day * 0.1, 10 + day * 0.1, 1e6, 1000) for day in range(1, 11)],
        [],
    )
    with factory() as session:
        run = ReviewRun(status="succeeded")
        session.add(run)
        session.flush()
        for key, code in (("600000", "600000"), ("000001", "000001")):
            results = [
                backtest_sequence(
                    quotes,
                    [Signal.NONE] * len(quotes),
                    strategy_code=code_name,
                    stop_mode=mode,
                    stock_key=key,
                    stock_code=code,
                    market="sh" if key == "600000" else "sz",
                    stock_type="stock",
                    version="v1",
                    scores=[2] * len(quotes),
                )
                for code_name in ("dual_ma", "long_ma", "short_ma", "boll", "macd", "kdj", "score_total")
                for mode in ("strict", "normal", "none")
            ]
            persist_sequences(session, run.id, (key, code, "sh" if key == "600000" else "sz", "stock"), results)
        session.commit()


def _gpcw_dat(code: str = "600000", period: int = 20260930) -> bytes:
    """构造只含一只股票的最小财务包。"""
    import struct

    values = [0.0] * FLOAT_COUNT
    values[0] = 1.0
    header = GPCW_HEADER.pack(1, period, 1, GPCW_INDEX.size, RECORD_SIZE, 0)
    index = GPCW_INDEX.pack(code.encode("ascii") + b"\x00", 0, GPCW_HEADER.size + GPCW_INDEX.size)
    return header + index + struct.pack(f"<{FLOAT_COUNT}f", *values)


def test_市场多选默认沪深的创业板():
    """默认三市场返回两只票；只选创业板时返回空。"""
    client, factory = _client()
    _seed(factory)

    default = client.get("/api/review/summary").json()
    only_cyb = client.get("/api/review/summary", params={"markets": ["cyb"]}).json()

    assert default["total"] == 2
    assert only_cyb["total"] == 0


def test_汇总一次带出七个策略收益():
    """每行 strategyReturns 有 7 项，不允许前端再逐个请求。"""
    client, factory = _client()
    _seed(factory)

    item = client.get("/api/review/summary").json()["items"][0]

    assert len(item["strategyReturns"]) == 7
    assert item["strategyCount"] == 21
    assert item["bestStrategy"]


def test_汇总返回股票名称并支持按名称排序():
    """股票名称来自标的库；前端表格新增名称列和持股/关注过滤依赖该字段。"""
    client, factory = _client()
    _seed(factory)
    with factory() as session:
        session.add_all([
            Stock(symbol="600000", name="浦发银行", market="CN"),
            Stock(symbol="000001", name="平安银行", market="CN"),
        ])
        session.commit()

    items = client.get("/api/review/summary").json()["items"]
    names = {item["stockCode"]: item["stockName"] for item in items}

    assert names == {"600000": "浦发银行", "000001": "平安银行"}
    assert client.get(
        "/api/review/summary", params={"sort": "stockName", "order": "asc"}
    ).status_code == 200


def test_汇总支持按股票代码过滤():
    """持股/关注过滤必须走服务端，不能依赖默认前 50 行。"""
    client, factory = _client()
    _seed(factory)

    single = client.get(
        "/api/review/summary", params={"stockKeys": "600000"}
    ).json()
    multi = client.get(
        "/api/review/summary", params={"stockKeys": "sh600000，000001"}
    ).json()
    none = client.get(
        "/api/review/summary", params={"stockKeys": "__none__"}
    ).json()

    assert single["total"] == 1
    assert single["items"][0]["stockCode"] == "600000"
    assert {item["stockCode"] for item in multi["items"]} == {"600000", "000001"}
    assert none["total"] == 0


def test_分值日志只支持总分策略():
    """其他策略请求分值日志必须被拒绝。"""
    client, factory = _client()
    _seed(factory)

    assert client.get(
        "/api/review/stocks/600000/strategies/score_total/score-log"
    ).status_code == 200
    assert client.get(
        "/api/review/stocks/600000/strategies/dual_ma/score-log"
    ).status_code == 400


def test_同步任务状态机可推进():
    """创建任务后状态从 checking 推进到 downloading。"""
    client, _ = _client()
    created = client.post("/api/review/sync/tasks", params={"trigger": "manual"}).json()
    task_id = created["id"]
    transition_task(task_id, "downloading", "正在下载沪深京日线数据")

    current = client.get(f"/api/review/sync/tasks/{task_id}").json()

    assert created["state"] == "checking"
    assert current["state"] == "downloading"


def test_服务端同步状态接口可用():
    """同步弹窗能拿到服务端数据截止与汇总计数。"""
    client, _ = _client()

    result = client.get("/api/review/sync/status").json()

    assert "dailyEnd" in result
    assert "financialPeriod" in result
    assert result["stockCount"] == 0
    assert result["staleCount"] == 0


def test_最近批次按本地时区展示(monkeypatch):
    """UTC 存储的批次时间不能再以 T 分隔的原样显示。"""
    monkeypatch.setenv("TZ", "Asia/Shanghai")
    client, factory = _client()
    with factory() as session:
        session.add(ReviewImportBatch(
            batch_no="RB20261216-001",
            created_at=datetime(2026, 12, 16, 6, 26, 13),
        ))
        session.commit()

    result = client.get("/api/review/sync/status").json()

    assert result["lastBatchAt"] == "2026-12-16 14:26:13"


def test_财务预筛过滤占位期():
    """164 字节的报告期不出现在待下载清单。"""
    client, _ = _client()
    manifest = "gpcw20261231.zip,x,164\ngpcw20260930.zip,x,5494961\n"

    result = client.post(
        "/api/review/sync/preflight",
        params={"text": manifest, "local_periods": ["20260630"]},
    ).json()

    assert result["serverLatest"] == "20260930"
    assert result["missingPeriods"] == ["20260930"]


def test_创建任务签发短期票据():
    """本地 Agent 要拿得到绑定任务的票据。"""
    client, _ = _client()

    task = client.post("/api/review/sync/tasks", params={"trigger": "manual"}).json()

    assert task["ticket"]
    assert task["state"] == "checking"


def test_导入预览不落盘():
    """预览只解析文件，不生成 bars。"""
    import struct
    from pathlib import Path

    client, _ = _client()
    record = struct.Struct("<IIIIIfII")
    raw = b"".join(
        record.pack(day, 1000 + day, 1000 + day, 1000 + day, 1000 + day, 1e6, 1000, 0)
        for day in (20261208, 20261209)
    )

    result = client.post(
        "/api/review/imports/preview",
        files=[("files", ("sh600000.day", raw, "application/octet-stream"))],
    ).json()

    assert result["files"][0]["rows"] == 2
    assert result["files"][0]["stockKey"] == "600000"
    assert not (Path.cwd() / "bars" / "600000").exists()


def test_混合上传财务包不会被重复读取为空(monkeypatch, tmp_path):
    """同一个 UploadFile 只能 read 一次；财务包要能预览并真正落盘。"""
    import struct
    from pathlib import Path

    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    client, _ = _client()
    record = struct.Struct("<IIIIIfII")
    raw_day = b"".join(
        record.pack(day, 1000 + day, 1000 + day, 1000 + day, 1000 + day, 1e6, 1000, 0)
        for day in (20261208, 20261209)
    )
    values = [0.0] * FLOAT_COUNT
    values[0] = 1.0
    header = GPCW_HEADER.pack(1, 20260930, 1, GPCW_INDEX.size, RECORD_SIZE, 0)
    index = GPCW_INDEX.pack(b"600000\x00", 0, GPCW_HEADER.size + GPCW_INDEX.size)
    raw_gpcw = header + index + struct.pack(f"<{FLOAT_COUNT}f", *values)
    files = [
        ("files", ("sh600000.day", raw_day, "application/octet-stream")),
        ("files", ("gpcw20260930.dat", raw_gpcw, "application/octet-stream")),
    ]

    preview = client.post("/api/review/imports/preview", files=files).json()
    statuses = {item["fileName"]: item for item in preview["files"]}
    assert statuses["sh600000.day"]["status"] == "ok"
    assert statuses["gpcw20260930.dat"]["status"] == "ok"
    assert statuses["gpcw20260930.dat"]["rows"] == 1

    imported = client.post("/api/review/imports", files=files).json()
    assert imported["runId"] is not None
    assert (Path(tmp_path) / "review" / "fundamentals" / "600000" / "ytd.csv.gz").exists()


def test_单独上传财务包会为已有日线切片(monkeypatch, tmp_path):
    """全量同步先传日线再单独传最新财务包时，已有 bars 的标的也要生成切片。"""
    import struct
    from pathlib import Path

    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    client, _ = _client()
    record = struct.Struct("<IIIIIfII")
    raw_day = record.pack(20261208, 1000, 1000, 1000, 1000, 1e6, 1000, 0)
    client.post(
        "/api/review/imports",
        files=[("files", ("sh600000.day", raw_day, "application/octet-stream"))],
    )
    result = client.post(
        "/api/review/imports",
        files=[("files", ("gpcw20260930.dat", _gpcw_dat(), "application/octet-stream"))],
    ).json()

    manifest = {item["fileName"]: item for item in result["manifest"]}
    assert manifest["gpcw20260930.dat"]["rows"] == 1
    assert (Path(tmp_path) / "review" / "fundamentals" / "600000" / "ytd.csv.gz").exists()


def test_导入后详情曲线与重算可用(monkeypatch, tmp_path):
    """上传、落盘、计算、详情与重算串成一条闭环。"""
    import struct
    from pathlib import Path

    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    client, _ = _client()
    record = struct.Struct("<IIIIIfII")
    raw = b"".join(
        record.pack(day, 1000 + day, 1000 + day, 1000 + day, 1000 + day, 1e6, 1000, 0)
        for day in (20261208, 20261209, 20261210, 20261211, 20261212)
    )

    imported = client.post(
        "/api/review/imports",
        params={"trigger": "agent"},
        files=[("files", ("sh600000.day", raw, "application/octet-stream"))],
    ).json()
    detail = client.get("/api/review/stocks/600000").json()
    strategy = client.get(
        "/api/review/stocks/600000/strategies/score_total"
    ).json()
    trades = client.get(
        "/api/review/stocks/600000/strategies/score_total/trades"
    ).json()
    bars = client.get("/api/review/bars/600000").json()
    recomputed = client.post(
        "/api/review/recompute",
        params={"scope": "stock", "stockKey": "600000", "strategyCode": "score_total"},
    ).json()

    assert imported["runId"] is not None
    assert len(detail["strategies"]) == 7
    assert detail["tradeDateCount"] == 5
    assert "stockReturnPct" in detail["strategies"][0]
    assert "currentStatus" in detail["strategies"][0]
    assert strategy["dayCount"] == 5
    assert "items" in trades
    assert len(bars["bars"]) == 5
    assert recomputed["resultCount"] == 3
    assert (Path(tmp_path) / "review" / "bars" / "600000" / "bars.csv.gz").exists()


def test_同步组件安装包写入当前服务端与登录配置() -> None:
    """网页端下载的 zip 必须自带启动脚本，不需要用户手填 token。"""
    client, _ = _client()

    response = client.post(
        "/api/review/agent/package",
        json={
            "serverUrl": "http://192.168.13.202:27292/pw",
            "authToken": "token-1",
            "tdxDir": r"C:\zd_zsone",
        },
    )

    assert response.status_code == 200
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        names = set(archive.namelist())
        assert "panwatch-review-agent/start_agent.cmd" in names
        assert "panwatch-review-agent/install.cmd" in names
        assert "panwatch-review-agent/tools/review_agent/service.py" in names
        script = archive.read("panwatch-review-agent/start_agent.cmd").decode("utf-8")
        assert "PANWATCH_AUTH_TOKEN=token-1" in script
        assert "PANWATCH_SERVER_URL=http://192.168.13.202:27292/pw" in script


def test_导入可只落数据不计算(monkeypatch, tmp_path) -> None:
    """compute=false 时导入只落数据，不生成 run，也不产生策略汇总。"""
    import struct
    from pathlib import Path

    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    client, _ = _client()
    record = struct.Struct("<IIIIIfII")
    raw = b"".join(
        record.pack(day, 1000 + day, 1000 + day, 1000 + day, 1000 + day, 1e6, 1000, 0)
        for day in (20261208, 20261209)
    )

    result = client.post(
        "/api/review/imports",
        params={"compute": "false"},
        files=[("files", ("sh600000.day", raw, "application/octet-stream"))],
    ).json()

    assert result["runId"] is None
    assert result["computeDeferred"] is True
    assert result["importedStockKeys"] == ["600000"]
    assert (Path(tmp_path) / "review" / "bars" / "600000" / "bars.csv.gz").exists()
    assert client.get("/api/review/stocks/600000").status_code == 404


def test_逐股计算任务逐只推进且单只失败不影响其它() -> None:
    """逐股计算按给定顺序执行，失败标的记入 failedStocks，进度仍到 100%。"""
    seen: list[str] = []

    def fake_compute(
        session: Session, stock_key: str, store: ReviewFileStore
    ) -> int | None:
        del session, store
        seen.append(stock_key)
        if stock_key == "000001":
            raise ValueError("模拟单只失败")
        return 1

    runner = ComputeTaskRunner(fake_compute)
    task = runner.start(["600000", "000001"])
    deadline = time.monotonic() + 2
    while task.state in {"queued", "running"} and time.monotonic() < deadline:
        time.sleep(0.01)

    assert seen == ["600000", "000001"]
    assert task.done == 2
    assert task.done_stocks == ["600000"]
    assert task.failed_stocks == ["000001"]
    assert task.progress_percent == 100
    assert task.state == "failed"


def test_计算启动接口接受逗号分隔与重复参数(monkeypatch, tmp_path) -> None:
    """页面可以用一次逗号分隔或多次 stockKeys 传参，结果去重且顺序稳定。"""
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    client, _ = _client()

    def fake_compute(
        session: Session, stock_key: str, store: ReviewFileStore
    ) -> int | None:
        del session, stock_key, store
        return None

    client.app.state.review_compute_runner = ComputeTaskRunner(fake_compute)
    created = client.post(
        "/api/review/compute/start",
        params=[("stockKeys", "600000,000001"), ("stockKeys", "600000")],
    ).json()
    status = client.get(f"/api/review/compute/status/{created['taskId']}").json()

    assert created["stockKeys"] == ["600000", "000001"]
    assert status["total"] == 2
    assert status["taskId"] == created["taskId"]
