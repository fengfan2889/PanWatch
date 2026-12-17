"""本地同步代理测试。

全部使用临时目录、假窗口驱动与假上传器；不依赖真实招商证券客户端、pywin32
或网络连接。

Example:
    python -m pytest tests/test_review_agent.py -v
"""

# region imports
from __future__ import annotations

import struct
import threading
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from src.modules.review.services.sync_ticket import create_local_ticket, verify_local_ticket
from tools.review_agent.app import create_app
from tools.review_agent.config import AgentConfig
from tools.review_agent.service import (
    SELECTED_UPLOAD_PER_STOCK_LIMIT,
    UPLOAD_CHUNK_BYTES,
    UPLOAD_CHUNK_FILES,
    HttpUploader,
    LocalAgent,
    SyncTask,
)
from tools.review_agent.win32 import ControlInfo, WindowInfo
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
DAY_RECORD = struct.Struct("<IIIIIfII")
SECRET = "test-secret"
# endregion


def _day_bytes(dates: list[int], close: int) -> bytes:
    """构造最少的 `.day` 测试字节。"""
    return b"".join(
        DAY_RECORD.pack(date, close, close, close, close, 1e6, 1000, 0) for date in dates
    )


@pytest.fixture()
def client_dir(tmp_path: Path) -> Path:
    """建立白名单目录与一份指数基线。"""
    base = tmp_path / "zd_zsone"
    sh = base / "vipdoc" / "sh" / "lday"
    (base / "vipdoc" / "sz" / "lday").mkdir(parents=True)
    (base / "vipdoc" / "bj" / "lday").mkdir(parents=True)
    (base / "vipdoc" / "cw").mkdir(parents=True)
    sh.mkdir(parents=True)
    (sh / "sh000001.day").write_bytes(_day_bytes([20261208, 20261209], 3000))
    return base


def _config(client_dir: Path, *, auto_click: bool = False, selectors: Path | None = None) -> AgentConfig:
    """构造测试配置。"""
    return AgentConfig(
        client_dir=client_dir,
        tdx_exe=client_dir / "TdxW.exe",
        port=27531,
        secret=SECRET,
        auto_click=auto_click,
        selectors_path=selectors or client_dir / "selectors.json",
    )


class FakeDriver:
    """假窗口驱动；所有行为都在内存里。"""

    def __init__(self, *, matching: bool = True) -> None:
        self.main = WindowInfo(1, "招商证券 通达信", "#32768")
        self.dialog = WindowInfo(2, "盘后数据下载", "#32770")
        controls = [
            ControlInfo(10, 101, "Button", "下载所有沪深京品种的日线数据"),
            ControlInfo(11, 102, "Button", "开始下载") if matching else ControlInfo(11, 102, "Button", "其他"),
            ControlInfo(12, 103, "Static", "正在下载沪深京日线数据..[1-100] 50/100"),
        ]
        self.controls = controls
        self.clicks: list[int] = []
        self.dialog_open = False
        self.text = " ".join(control.text for control in controls)

    def find_dialog(self, title_contains: str) -> WindowInfo | None:
        return self.dialog if self.dialog_open and title_contains in self.dialog.title else None

    def find_main_window(self, exe_name: str = "TdxW.exe") -> WindowInfo | None:
        return self.main

    def activate(self, window: WindowInfo) -> None:
        return None

    def send_command(self, window: WindowInfo, command: str) -> None:
        assert command == ".933"
        self.dialog_open = True

    def enum_children(self, window: WindowInfo) -> list[ControlInfo]:
        return self.controls

    def click(self, control: ControlInfo) -> None:
        self.clicks.append(control.control_id)
        if "开始下载" in control.text:
            self.text = "下载完毕."

    def read_text(self, window: WindowInfo) -> str:
        return self.text

    def launch(self, exe: Path) -> None:
        return None


class FakeUploader:
    """记录上传文件名的假上传器。"""

    def __init__(self) -> None:
        self.files: list[str] = []
        self.calls: list[list[str]] = []
        self.compute_flags: list[bool] = []

    def upload(
        self, files: list[tuple[str, bytes]], *, compute: bool = True
    ) -> dict[str, Any]:
        names = [name for name, _content in files]
        self.files.extend(names)
        self.calls.append(names)
        self.compute_flags.append(compute)
        return {"runId": 77}


def _agent(
    client_dir: Path,
    *,
    driver: FakeDriver | None = None,
    uploader: FakeUploader | None = None,
    auto_click: bool = False,
    selectors: Path | None = None,
    wait_seconds: float = 0.0,
) -> LocalAgent:
    """构造带假驱动的代理。"""
    config = _config(client_dir, auto_click=auto_click, selectors=selectors)
    return LocalAgent(
        config,
        driver=driver or FakeDriver(),
        uploader=uploader or FakeUploader(),
        wait_seconds=wait_seconds,
    )


def test_健康检查暴露自动点击默认关闭(client_dir: Path) -> None:
    """自动点击必须默认关闭，且暴露实际路径。"""
    health = _agent(client_dir).health()

    assert health["autoClick"] is False
    assert health["clientDir"] == str(client_dir)
    assert health["listen"] == "127.0.0.1"


def test_本地数据状态只读扫描不启动下载(client_dir: Path) -> None:
    """data-status 返回真实日线截止，并列出缺失财务期。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "sh000001.day").write_bytes(
        _day_bytes([20261208, 20261209], 3000)
    )
    cw = client_dir / "vipdoc" / "cw"
    (cw / "gpcw20260930.dat").write_bytes(b"x" * 200)
    (cw / "gpcw20260630.dat").write_bytes(b"x" * 20)
    (cw / "gpcw.txt").write_text(
        "gpcw20261231.zip,abc,164\r\ngpcw20260930.zip,abc,200\r\n", encoding="utf-8"
    )
    driver = FakeDriver()
    agent = _agent(client_dir, driver=driver)

    status = agent.data_status()

    assert status["dailyEnd"] == "2026-12-09"
    assert status["financialPeriod"] == "20260930"
    assert status["serverFinancialPeriod"] == "20260930"
    assert status["missingPeriods"] == []
    assert driver.dialog_open is False
    assert driver.clicks == []


def test_本地数据状态接口只读可用(client_dir: Path) -> None:
    """GET /data-status 不需要票据，且只返回本地文件状态。"""
    app = create_app(_config(client_dir), agent=_agent(client_dir))

    response = TestClient(app).get("/data-status")

    assert response.status_code == 200
    assert response.json()["dailyEnd"] == "2026-12-09"
    assert response.json()["missingPeriods"] == []


def test_无票据触发同步被拒绝(client_dir: Path) -> None:
    """没有票据的 /sync 返回 401。"""
    app = create_app(_config(client_dir), agent=_agent(client_dir))

    response = TestClient(app).post("/sync", params={"taskId": "task-1"})

    assert response.status_code == 401


def test_本地更新与上传接口同样需要票据(client_dir: Path) -> None:
    """新增两个本地动作接口不能绕过短期票据校验。"""
    app = create_app(_config(client_dir), agent=_agent(client_dir))
    client = TestClient(app)

    assert client.post("/local/update", params={"taskId": "task-1"}).status_code == 401
    assert client.post("/local/upload", params={"taskId": "task-1"}).status_code == 401


def test_更新本地数据只扫描不上传(client_dir: Path) -> None:
    """本地已最新时「更新本地数据」直接完成，不调用上传器。"""
    uploader = FakeUploader()
    agent = _agent(client_dir, uploader=uploader)

    task = agent.update_local("update-1")

    assert task.mode == "update"
    assert task.state == "done"
    assert uploader.files == []
    assert task.progress_percent == 100


def test_同步本地数据上传全部日线与最新财务(client_dir: Path) -> None:
    """「同步本地数据」上传全部日线文件与最新有效财务包，跳过占位期。"""
    sh = client_dir / "vipdoc" / "sh" / "lday"
    sz = client_dir / "vipdoc" / "sz" / "lday"
    (sh / "sh600000.day").write_bytes(_day_bytes([20261208], 1000))
    (sz / "sz200025.day").write_bytes(_day_bytes([20261208], 1000))
    cw = client_dir / "vipdoc" / "cw"
    (cw / "gpcw20260930.dat").write_bytes(b"x" * 200)
    (cw / "gpcw20260630.dat").write_bytes(b"x" * 200)
    (cw / "gpcw19900630.dat").write_bytes(b"x" * 20)
    uploader = FakeUploader()
    agent = _agent(client_dir, uploader=uploader)

    task = agent.upload_local("upload-1")

    assert task.mode == "upload"
    assert task.state == "done"
    assert uploader.files == [
        "sh000001.day",
        "sh600000.day",
        "sz200025.day",
        "gpcw20260930.dat",
    ]
    assert task.progress_percent == 100


def test_任务创建后立即有零进度(client_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """点下按钮后不等后台线程，进度条就有 0% 而非空白。"""
    agent = _agent(client_dir)
    gate = threading.Event()
    monkeypatch.setattr(agent, "upload_local", lambda task_id, *args: gate.wait(1))

    task = agent.start_local_upload("upload-instant")

    assert task.progress_percent == 0
    assert task.progress_text
    gate.set()


def test_上传分批阈值为五十个或八兆() -> None:
    """进度与日志刷新频率：默认每 50 个文件或 8MB 一批。"""
    assert UPLOAD_CHUNK_FILES == 50
    assert UPLOAD_CHUNK_BYTES == 8 * 1024 * 1024
    assert SELECTED_UPLOAD_PER_STOCK_LIMIT == 100


def test_同步本地数据按五十个文件分批上传(client_dir: Path) -> None:
    """120 个日线文件按 50 个切分为 3 批，进度最终到 100%。"""
    sh = client_dir / "vipdoc" / "sh" / "lday"
    for index in range(120):
        (sh / f"sh60{index:04d}.day").write_bytes(b"x" * 32)
    uploader = FakeUploader()
    agent = _agent(client_dir, uploader=uploader)

    task = agent.upload_local("upload-chunks")

    assert task.state == "done"
    # 含基线 sh000001 共 121 个：50 + 50 + 21。
    day_calls = [call for call in uploader.calls if any(name.endswith(".day") for name in call)]
    assert [len(call) for call in day_calls] == [50, 50, 21]
    assert task.progress_percent == 100


def test_同步启动后立即返回检查提示(
    client_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """按钮点下后先显示正在扫描，不能等后台线程结束才有反馈。"""
    agent = _agent(client_dir)
    gate = threading.Event()
    monkeypatch.setattr(agent, "sync", lambda task_id: gate.wait(1))

    task = agent.start_sync("task-1")

    assert task.state == "checking"
    assert "扫描" in task.detail
    gate.set()


def test_票据绑定任务且五分钟过期() -> None:
    """票据不能跨任务使用，过期后必须拒绝。"""
    ticket = create_local_ticket("task-1", secret=SECRET, now=1000)

    assert verify_local_ticket(ticket, "task-1", secret=SECRET, now=1001).task == "task-1"
    with pytest.raises(ValueError):
        verify_local_ticket(ticket, "task-2", secret=SECRET, now=1001)
    with pytest.raises(ValueError):
        verify_local_ticket(ticket, "task-1", secret=SECRET, now=1300)


def test_探测生成可手改的选择器草稿(client_dir: Path, tmp_path: Path) -> None:
    """探测结果写入 selectors.json，且包含三元组字段。"""
    selectors = tmp_path / "selectors.json"
    agent = _agent(client_dir, selectors=selectors)

    result = agent.probe()
    payload = selectors.read_text(encoding="utf-8")

    assert result["status"] == "ok"
    assert "controlId" in payload and "开始下载" in payload


def test_自动点击关闭时只进入等待手工(client_dir: Path) -> None:
    """默认不做任何点击，只观察文件与进度。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "600000.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    driver = FakeDriver()
    agent = _agent(client_dir, driver=driver)

    task = agent.sync("task-1")

    assert task.state == "waiting_manual"
    assert driver.clicks == []


def test_关闭下载窗口但文件未变不会误报完成(client_dir: Path) -> None:
    """用户直接关掉下载窗口时不能把旧文件当成已同步数据上传。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "600000.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    driver = FakeDriver()
    uploader = FakeUploader()
    agent = _agent(client_dir, driver=driver, uploader=uploader)

    task = agent.sync("task-1")
    assert task.state == "waiting_manual"
    driver.dialog_open = False
    agent.status("task-1")

    assert task.state == "waiting_manual"
    assert uploader.files == []


def test_上传器解包统一响应(client_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """服务端中间件会包一层 data，上传器必须取出业务 runId 并带查询参数。"""
    captured: dict[str, str] = {}

    class FakeResponse:
        def __enter__(self) -> "FakeResponse":
            return self

        def __exit__(self, *args: object) -> bool:
            return False

        def read(self) -> bytes:
            return b'{"code":0,"success":true,"data":{"runId":77},"message":""}'

    def fake_urlopen(request: Any, timeout: int = 60) -> FakeResponse:
        del timeout
        captured["url"] = request.full_url
        return FakeResponse()

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    config = replace(
        _config(client_dir),
        auth_token="token",
        server_url="http://127.0.0.1:27292/pw",
    )

    uploader = HttpUploader(config)
    result = uploader.upload([("600000.day", b"x")])

    assert result == {"runId": 77}
    assert "trigger=agent" in captured["url"]
    assert "importMode=auto" in captured["url"]
    assert "compute=true" in captured["url"]

    uploader.upload([("600000.day", b"x")], compute=False)

    assert "compute=false" in captured["url"]


def test_差异文件按市场前缀找日线并跳过占位财报(client_dir: Path) -> None:
    """统一键 200025 对应 sz200025.day，20 字节财务占位不能上传。"""
    (client_dir / "vipdoc" / "sz" / "lday" / "sz200025.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    cw = client_dir / "vipdoc" / "cw"
    (cw / "gpcw19900630.dat").write_bytes(b"x" * 20)
    task = SyncTask(id="task-1", stale_keys=["200025"], missing_periods=["19900630"])

    files = _agent(client_dir)._collect_diff_files(task)

    assert [name for name, _content in files] == ["sz200025.day"]


def test_控件完成但文件未变记部分成功(client_dir: Path) -> None:
    """控件报下载完毕不能替代文件复检。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "600000.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    driver = FakeDriver()
    uploader = FakeUploader()
    agent = _agent(client_dir, driver=driver, uploader=uploader, auto_click=True)

    task = agent.sync("task-1")

    assert task.state == "partial"
    assert uploader.files == []
    assert driver.clicks


def test_选择器失配降级不崩溃(client_dir: Path) -> None:
    """控件文本变了之后进入 waiting_manual，不盲点。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "600000.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    driver = FakeDriver(matching=False)
    agent = _agent(client_dir, driver=driver, auto_click=True)

    task = agent.sync("task-1")

    assert task.state == "waiting_manual"
    assert driver.clicks == []


def test_CORS放行服务端来源(client_dir: Path) -> None:
    """浏览器从服务端域名调 loopback agent 时不能被 CORS 拦住。"""
    config = replace(
        _config(client_dir),
        server_url="http://192.168.13.202:27292/pw",
    )
    client = TestClient(create_app(config, agent=_agent(client_dir)))

    response = client.options(
        "/health",
        headers={
            "Origin": "http://192.168.13.202:27292",
            "Access-Control-Request-Method": "GET",
        },
    )

    assert response.headers["access-control-allow-origin"] == "http://192.168.13.202:27292"


def test_选股上传只传指定日线与单股财务且不计算(client_dir: Path) -> None:
    """选股上传不带指数基线、不带未选股票财务，且所有上传批次都跳过计算。"""
    sh = client_dir / "vipdoc" / "sh" / "lday"
    sz = client_dir / "vipdoc" / "sz" / "lday"
    cw = client_dir / "vipdoc" / "cw"
    (sh / "sh600000.day").write_bytes(_day_bytes([20261208], 1000))
    (sh / "sh600519.day").write_bytes(_day_bytes([20261208], 1000))
    (sz / "sz000001.day").write_bytes(_day_bytes([20261208], 1000))
    (cw / "gpcw20260930.dat").write_bytes(b"x" * 200)
    (cw / "gpsh600000.dat").write_bytes(b"x" * 200)
    (cw / "gpsz000001.dat").write_bytes(b"x" * 200)
    (cw / "gpsh600519.dat").write_bytes(b"x" * 200)
    uploader = FakeUploader()
    agent = _agent(client_dir, uploader=uploader)

    task = agent.upload_local("upload-selected", ["600000", "000001"])

    assert task.state == "done"
    assert uploader.files == [
        "sh600000.day",
        "sz000001.day",
        "gpcw20260930.dat",
        "gpsh600000.dat",
        "gpsz000001.dat",
    ]
    day_calls = [call for call in uploader.calls if any(name.endswith(".day") for name in call)]
    assert [len(call) for call in day_calls] == [1, 1]
    assert all(flag is False for flag in uploader.compute_flags)
    assert task.uploaded_stock_keys == ["600000", "000001"]
    assert task.stock_keys == ["600000", "000001"]


def test_客户端不可用给出具体原因(client_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """找不到主窗口和客户端时不再只报笼统的选择器失配。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "600000.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    agent = _agent(client_dir)
    monkeypatch.setattr(agent.driver, "find_main_window", lambda *args, **kwargs: None)

    task = agent.sync("task-no-client")

    assert task.state == "waiting_manual"
    assert "客户端程序不存在" in task.detail


def test_键盘精灵失败提示手工打开下载窗口(client_dir: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`.933` 没打开对话框时给出可操作提示。"""
    (client_dir / "vipdoc" / "sh" / "lday" / "600000.day").write_bytes(
        _day_bytes([20261208], 1000)
    )
    agent = _agent(client_dir)
    monkeypatch.setattr(agent.driver, "send_command", lambda *args, **kwargs: None)

    task = agent.sync("task-dialog-failed")

    assert task.state == "waiting_manual"
    assert ".933" in task.detail
