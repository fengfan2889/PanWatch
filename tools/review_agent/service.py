"""Local Agent 的同步状态机、文件扫描与受控点击编排。

任何「数据是否到位」的判断都只读 `vipdoc` 文件；窗口文本只负责触发下载与
观察进度。窗口驱动与上传器都可注入，因此测试不需要真实客户端或服务端。

Example:
    agent = LocalAgent(config, driver=FakeDriver(), uploader=FakeUploader())
    agent.sync("task-1")
"""

# region imports
from __future__ import annotations

import json
import logging
import threading
import time
import urllib.request
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Protocol

from src.modules.review.parsers import TdxFormatError
from src.modules.review.parsers.day import parse_day_bytes, read_day_last_date
from src.modules.review.services.freshness import (
    PLACEHOLDER_ZIP_BYTES,
    FreshnessReport,
    check_freshness,
    missing_report_periods,
    parse_gpcw_manifest,
)
from tools.review_agent.config import AgentConfig, CLICK_TEXT_WHITELIST
from tools.review_agent.win32 import (
    ControlInfo,
    WindowDriver,
    WindowInfo,
    Win32Driver,
    progress_state,
)
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
LOGGER = logging.getLogger(__name__)
VALID_STATES = (
    "checking", "launching", "waiting_network", "downloading",
    "waiting_confirm", "waiting_manual", "uploading", "computing",
    "done", "partial", "failed",
)
RETRY_DELAYS = (0.05, 0.2, 0.5)
# 分批阈值降低，让进度条与本地窗口日志更新得更频繁。
UPLOAD_CHUNK_FILES = 50
UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024
# 小批量选股时改为一只股票一个请求，便于逐股观察进度并隔离单文件上传失败。
SELECTED_UPLOAD_PER_STOCK_LIMIT = 100
UPLOAD_TIMEOUT_SECONDS = 600
# 固定进度刻度：准备 10% + 日线上传 80% + 财务包 10%，各阶段共用同一分母避免倒退。
PROGRESS_TOTAL = 1000
PROGRESS_PREPARE = 100
PROGRESS_DAY_UPLOAD = 800
# endregion


class Uploader(Protocol):
    """上传差异文件到服务端的协议。"""

    def upload(
        self, files: list[tuple[str, bytes]], *, compute: bool = True
    ) -> dict[str, Any]:
        """上传文件并返回服务端响应。"""


@dataclass
class SyncTask:
    """一次本地同步的状态。"""

    id: str
    mode: str = "sync"
    state: str = "checking"
    detail: str = ""
    progress_text: str = ""
    total_steps: int = 0
    done_steps: int = 0
    stale_keys: list[str] = field(default_factory=list)
    missing_periods: list[str] = field(default_factory=list)
    failed_keys: list[str] = field(default_factory=list)
    stock_keys: list[str] = field(default_factory=list)
    uploaded_stock_keys: list[str] = field(default_factory=list)
    report: FreshnessReport | None = None
    baseline_before: str = ""
    dialog_seen: bool = False
    created_at: str = field(default_factory=lambda: datetime.now().isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now().isoformat())

    @property
    def progress_percent(self) -> int | None:
        """返回 0–100 的整数进度；没有总量时返回 None。"""
        if self.total_steps <= 0:
            return None
        return min(100, max(0, round(self.done_steps * 100 / self.total_steps)))

    def set_progress(self, done: int, total: int, text: str) -> None:
        """更新阶段进度，供页面轮询显示。"""
        self.done_steps = max(0, done)
        self.total_steps = max(0, total)
        self.progress_text = text
        self.updated_at = datetime.now().isoformat()

    def transition(self, state: str, detail: str = "") -> None:
        """推进状态并记录时间。"""
        if state not in VALID_STATES:
            raise ValueError(f"非法状态: {state}")
        self.state = state
        self.detail = detail or self.detail
        self.updated_at = datetime.now().isoformat()
        LOGGER.info("本地任务 %s[%s] -> %s：%s", self.id[:8], self.mode, state, self.detail)

    def as_dict(self) -> dict[str, Any]:
        """转成 HTTP 响应字典。"""
        return {
            "id": self.id,
            "mode": self.mode,
            "state": self.state,
            "detail": self.detail,
            "progressText": self.progress_text,
            "progressPercent": self.progress_percent,
            "staleKeys": self.stale_keys,
            "missingPeriods": self.missing_periods,
            "failedKeys": self.failed_keys,
            "stockKeys": self.stock_keys,
            "uploadedStockKeys": self.uploaded_stock_keys,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        }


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


def _last_date(path: Path, stock_key: str) -> str:
    """只读地取一个 `.day` 文件的末条日期。"""
    try:
        return read_day_last_date(path, stock_key)
    except (OSError, TdxFormatError) as exc:
        LOGGER.warning("读取 %s 失败：%s", path, exc)
        return ""


def read_bytes_with_retry(path: Path) -> bytes:
    """客户端占用文件时短句柄退避重试。"""
    for delay in (*RETRY_DELAYS, None):
        try:
            return path.read_bytes()
        except OSError as exc:
            if delay is None:
                raise
            LOGGER.debug("读取 %s 失败，%.2fs 后重试：%s", path, delay, exc)
            time.sleep(delay)
    raise OSError(f"无法读取 {path}")


class HttpUploader:
    """用标准库把差异文件 POST 到服务端导入接口。"""

    def __init__(self, config: AgentConfig) -> None:
        self.config = config

    def upload(
        self, files: list[tuple[str, bytes]], *, compute: bool = True
    ) -> dict[str, Any]:
        """上传文件，成功时返回解包后的业务 JSON。

        Raises:
            PermissionError: 未配置登录 token。
            OSError: 网络或 HTTP 调用失败。
            ValueError: 响应不是合法 JSON 或业务返回失败。
        """
        if not self.config.auth_token:
            raise PermissionError("未配置 PANWATCH_AUTH_TOKEN，不能上传到服务端")
        boundary = uuid.uuid4().hex
        body = bytearray()
        for filename, content in files:
            body.extend(f"--{boundary}\r\n".encode())
            body.extend(
                f'Content-Disposition: form-data; name="files"; filename="{filename}"\r\n'.encode()
            )
            body.extend(b"Content-Type: application/octet-stream\r\n\r\n")
            body.extend(content)
            body.extend(b"\r\n")
        body.extend(f"--{boundary}--\r\n".encode())

        url = (
            self.config.server_url.rstrip("/")
            + "/api/review/imports?trigger=agent&importMode=auto"
            + f"&compute={'true' if compute else 'false'}"
        )
        request = urllib.request.Request(
            url,
            data=bytes(body),
            method="POST",
            headers={
                "Authorization": f"Bearer {self.config.auth_token}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
            },
        )
        with urllib.request.urlopen(request, timeout=UPLOAD_TIMEOUT_SECONDS) as response:
            payload = json.loads(response.read().decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("上传响应不是 JSON 对象")
        if "code" in payload and "data" in payload:
            if payload.get("success") is False or payload.get("code") not in (0, "0"):
                raise ValueError(str(payload.get("message") or "上传失败"))
            data = payload.get("data")
            if not isinstance(data, dict):
                raise ValueError("上传响应缺少 data")
            return data
        return payload
# endregion


class LocalAgent:
    """客户端侧的同步代理。

    Attributes:
        config: 运行时配置。
        driver: 可注入的窗口驱动。
        uploader: 可注入的上传器。
        wait_seconds: 等待窗口出现的秒数，测试可置 0。
    """

    def __init__(
        self,
        config: AgentConfig,
        *,
        driver: WindowDriver | None = None,
        uploader: Uploader | None = None,
        wait_seconds: float = 0.5,
    ) -> None:
        self.config = config
        self.driver: WindowDriver = driver or Win32Driver()
        self.uploader: Uploader = uploader or HttpUploader(config)
        self.wait_seconds = wait_seconds
        self.tasks: dict[str, SyncTask] = {}
        self._lock = threading.Lock()

    # ==========================================
    #              Public API
    # ==========================================
    # region public
    def health(self) -> dict[str, Any]:
        """返回客户端路径、连接态与安全开关。"""
        main = self.driver.find_main_window()
        return {
            "version": "0.1",
            "listen": "127.0.0.1",
            "port": self.config.port,
            "clientDir": str(self.config.client_dir),
            "tdxExe": str(self.config.tdx_exe),
            "tdxExists": self.config.tdx_exe.exists(),
            "mainWindowConnected": main is not None,
            "autoClick": self.config.auto_click,
            "selectorsReady": self.config.selectors_path.exists(),
            "allowedRoots": [str(path) for path in self.config.allowed_roots],
        }

    def data_status(self) -> dict[str, Any]:
        """只读扫描本地日线基线与财务期，不启动客户端、不点击任何按钮。

        Returns:
            dict[str, Any]: 本地日线截止、财务期与待下载报告期。
        """
        baseline_key = "sh000001"
        baseline_path = self.config.allowed_roots[0] / f"{baseline_key}.day"
        daily_end = ""
        if baseline_path.exists() and self.config.is_allowed(baseline_path):
            try:
                parsed = parse_day_bytes(
                    read_bytes_with_retry(baseline_path), baseline_key, "index"
                )
                daily_end = parsed.last_date
            except (OSError, ValueError, TdxFormatError) as exc:
                LOGGER.warning("读取本地日线基线失败: %s", exc)
        missing = self._scan_financial()
        cw_dir = self.config.allowed_roots[3]
        local_periods: list[str] = []
        if cw_dir.is_dir():
            for path in cw_dir.glob("gpcw*.dat"):
                if not path.is_file() or not self.config.is_allowed(path):
                    continue
                try:
                    if path.stat().st_size > PLACEHOLDER_ZIP_BYTES:
                        local_periods.append(path.stem[4:])
                except OSError as exc:
                    LOGGER.debug("读取财务文件大小失败 %s: %s", path, exc)
        server_periods: list[str] = []
        manifest_path = cw_dir / "gpcw.txt"
        if manifest_path.exists() and self.config.is_allowed(manifest_path):
            try:
                server_periods = [
                    period
                    for period, size in parse_gpcw_manifest(
                        manifest_path.read_text(encoding="utf-8", errors="ignore")
                    )
                    if size > PLACEHOLDER_ZIP_BYTES
                ]
            except OSError as exc:
                LOGGER.warning("读取 gpcw.txt 失败: %s", exc)
        return {
            "dailyEnd": daily_end,
            "financialPeriod": max(local_periods) if local_periods else "",
            "serverFinancialPeriod": server_periods[0] if server_periods else "",
            "missingPeriods": missing,
        }

    def probe(self) -> dict[str, Any]:
        """采样「盘后数据下载」对话框控件并固化选择器草稿。"""
        dialog = self.driver.find_dialog("盘后数据下载")
        if dialog is None:
            main = self.driver.find_main_window()
            if main is None:
                return {"status": "waiting_manual", "reason": "客户端主窗口未运行", "controls": []}
            self.driver.send_command(main, ".933")
            dialog = self._wait_dialog("盘后数据下载")
        if dialog is None:
            return {"status": "waiting_manual", "reason": "未能打开标准下载对话框", "controls": []}

        controls = self.driver.enum_children(dialog)
        draft = self._build_selectors(dialog, controls)
        try:
            self.config.selectors_path.parent.mkdir(parents=True, exist_ok=True)
            self.config.selectors_path.write_text(
                json.dumps(draft, ensure_ascii=False, indent=2), encoding="utf-8"
            )
        except OSError as exc:
            LOGGER.warning("写入选择器草稿失败：%s", exc)
        return {"status": "ok", "selectors": draft, "controls": [self._control_payload(c) for c in controls]}

    def _create_task(self, task_id: str, mode: str, detail: str) -> tuple[SyncTask, bool]:
        """创建任务并返回是否首次创建；同一 taskId 重试保持幂等。"""
        with self._lock:
            if task_id in self.tasks:
                return self.tasks[task_id], False
            task = SyncTask(id=task_id, mode=mode)
            task.transition("checking", detail)
            # 建立任务即给出 0% 进度，使页面点下按钮后立刻显示进度条。
            task.set_progress(0, PROGRESS_TOTAL, "准备中：正在读取本地数据")
            self.tasks[task_id] = task
            return task, True

    def start_sync(self, task_id: str) -> SyncTask:
        """创建本地任务并异步执行。"""
        task, created = self._create_task(
            task_id, "sync", "已收到同步请求，正在扫描本地日线文件"
        )
        if created:
            threading.Thread(target=self.sync, args=(task_id,), daemon=True).start()
        return task

    def start_local_update(self, task_id: str) -> SyncTask:
        """只更新本地客户端数据，不上传服务端。"""
        task, created = self._create_task(
            task_id, "update", "已收到更新本地数据请求，正在扫描本地日线文件"
        )
        if created:
            threading.Thread(target=self.update_local, args=(task_id,), daemon=True).start()
        return task

    def start_local_upload(
        self, task_id: str, stock_keys: list[str] | None = None
    ) -> SyncTask:
        """把本地数据同步到服务端；指定 stock_keys 时只传选中标的，不调用客户端。"""
        task, created = self._create_task(
            task_id, "upload", "已收到同步本地数据请求，准备上传本地文件"
        )
        if created:
            task.stock_keys = list(dict.fromkeys(stock_keys or []))
            detail = (
                f"已收到同步本地数据请求，指定 {len(task.stock_keys)} 只标的"
                if task.stock_keys else "已收到同步本地数据请求，准备上传本地文件"
            )
            task.transition("checking", detail)
            threading.Thread(
                target=self.upload_local, args=(task_id, task.stock_keys), daemon=True
            ).start()
        return task

    def status(self, task_id: str) -> SyncTask | None:
        """查询任务；半自动状态下顺便观察一次进度。"""
        task = self.tasks.get(task_id)
        if task and task.state in {"waiting_manual", "waiting_confirm", "downloading"}:
            self._observe(task)
        return task

    def sync(self, task_id: str) -> SyncTask:
        """同步执行一次完整流程；测试可直接调用。"""
        with self._lock:
            task = self.tasks.setdefault(task_id, SyncTask(id=task_id))
        try:
            report = self.scan_files(progress=self._progress_reporter(task))
            task.report = report
            task.stale_keys = report.stale_keys
            baseline_item = report.items.get("sh000001")
            task.baseline_before = baseline_item.last_date if baseline_item else report.baseline_date
            task.missing_periods = self._financial_missing
            task.transition("checking", f"日线滞后 {len(task.stale_keys)} 只，财务缺 {len(task.missing_periods)} 期")

            if not task.stale_keys and not task.missing_periods:
                self._upload_and_finish(task, report)
                return task

            opened, reason = self._open_download_dialog()
            if not opened:
                task.transition("waiting_manual", reason)
                return task

            task.dialog_seen = True
            controls = self.driver.enum_children(self._required_dialog())
            if not self._selectors_hit(controls):
                task.transition("waiting_manual", "控件文本未命中白名单，已停止自动点击")
                return task
            if not self.config.auto_click:
                task.transition("waiting_manual", "自动点击默认关闭，请在客户端手工下载")
                return task

            self._click_whitelisted(controls)
            task.transition("downloading", "已点击开始下载")
            self._observe(task)
            return task
        except (OSError, ValueError, TdxFormatError) as exc:
            LOGGER.warning("同步 %s 失败：%s", task_id, exc)
            task.failed_keys.append(task.id)
            task.transition("failed", str(exc))
            return task

    def update_local(self, task_id: str) -> SyncTask:
        """只下载更新本地数据；完成后不向服务端上传。"""
        with self._lock:
            task = self.tasks.setdefault(task_id, SyncTask(id=task_id, mode="update"))
        try:
            report = self.scan_files(progress=self._progress_reporter(task))
            task.report = report
            task.stale_keys = report.stale_keys
            task.missing_periods = self._financial_missing
            task.transition(
                "checking",
                f"日线滞后 {len(task.stale_keys)} 只，财务缺 {len(task.missing_periods)} 期",
            )
            if not task.stale_keys and not task.missing_periods:
                task.transition("done", "本地数据已最新，无需更新")
                return task

            opened, reason = self._open_download_dialog()
            if not opened:
                task.transition("waiting_manual", reason)
                return task
            task.dialog_seen = True
            controls = self.driver.enum_children(self._required_dialog())
            if not self._selectors_hit(controls):
                task.transition("waiting_manual", "控件文本未命中白名单，已停止自动点击")
                return task
            if not self.config.auto_click:
                task.transition("waiting_manual", "自动点击默认关闭，请在客户端手工下载")
                return task

            self._click_whitelisted(controls)
            task.transition("downloading", "已点击开始下载")
            self._observe(task)
            return task
        except (OSError, ValueError, TdxFormatError) as exc:
            LOGGER.warning("更新本地数据 %s 失败：%s", task_id, exc)
            task.failed_keys.append(task.id)
            task.transition("failed", str(exc))
            return task

    def upload_local(self, task_id: str, stock_keys: list[str] | None = None) -> SyncTask:
        """把本地日线与财务上传到服务端，只落数据不触发计算。

        指定 stock_keys 时只上传选中股票的日线与单股财务；gpcw 全市场财务包始终整体上传。
        """
        with self._lock:
            task = self.tasks.setdefault(task_id, SyncTask(id=task_id, mode="upload"))
        selected = list(dict.fromkeys(stock_keys if stock_keys is not None else task.stock_keys))
        task.stock_keys = selected
        try:
            # 阶段一（0%-10%）：枚举文件，准备动作也有可见进度。
            prepare = self._scaled_reporter(task, 0, PROGRESS_PREPARE, "准备中：枚举本地日线文件")
            day_files = self._all_day_files(progress=prepare)
            if selected:
                day_files = [
                    path for path in day_files
                    if (identity := _day_identity(path.name)) is not None
                    and self._matches_selected_day(identity, selected)
                ]
                LOGGER.info(
                    "本地任务 %s 选股上传：%d 只标的，命中 %d 个日线文件",
                    task_id[:8], len(selected), len(day_files),
                )
            total = len(day_files)
            if total == 0:
                task.transition("failed", "本地没有可上传的日线文件")
                return task

            # 阶段二（10%-90%）：分批上传日线，只落数据不计算。
            day_report = self._scaled_reporter(
                task, PROGRESS_PREPARE, PROGRESS_DAY_UPLOAD, "上传日线"
            )
            chunk_files = (
                1
                if selected and len(selected) <= SELECTED_UPLOAD_PER_STOCK_LIMIT
                else UPLOAD_CHUNK_FILES
            )
            task.transition(
                "uploading",
                f"准备上传 {total} 个日线文件（每批最多 {chunk_files} 个）",
            )
            LOGGER.info(
                "本地任务 %s 开始同步本地数据：%d 个日线文件（每批最多 %d 个，不计算）",
                task_id[:8], total, chunk_files,
            )
            uploaded = 0
            batch: list[Path] = []
            batch_bytes = 0
            for path in day_files:
                try:
                    size = path.stat().st_size
                except OSError:
                    continue
                if batch and (
                    len(batch) >= chunk_files
                    or batch_bytes + size > UPLOAD_CHUNK_BYTES
                ):
                    uploaded += self._upload_day_batch(
                        task, batch, uploaded, total, day_report, compute=False
                    )
                    batch = []
                    batch_bytes = 0
                batch.append(path)
                batch_bytes += size
            if batch:
                uploaded += self._upload_day_batch(
                    task, batch, uploaded, total, day_report, compute=False
                )

            # 阶段三（90%-100%）：gpcw 整体财务包 + 选中股票的单股财务，均不计算。
            financial = self._latest_financial_file()
            single_files = self._single_stock_financial_files(selected) if selected else []
            financial_names: list[str] = []
            task.set_progress(
                PROGRESS_PREPARE + PROGRESS_DAY_UPLOAD,
                PROGRESS_TOTAL,
                "上传财务数据（不计算）",
            )
            upload_files: list[tuple[str, bytes]] = []
            if financial is not None:
                upload_files.append((financial.name, read_bytes_with_retry(financial)))
                financial_names.append(financial.name)
            for path in single_files:
                upload_files.append((path.name, read_bytes_with_retry(path)))
                financial_names.append(path.name)
            if upload_files:
                task.transition("uploading", f"上传财务数据 {len(upload_files)} 个文件")
                LOGGER.info(
                    "本地任务 %s 上传财务数据 %s", task_id[:8], "、".join(financial_names)
                )
                self.uploader.upload(upload_files, compute=False)

            task.uploaded_stock_keys = list(dict.fromkeys(task.uploaded_stock_keys))
            suffix = f"，财务 {len(financial_names)} 个" if financial_names else ""
            task.set_progress(PROGRESS_TOTAL, PROGRESS_TOTAL, f"上传完成 {total}/{total}（100%）")
            task.transition("done", f"已同步 {uploaded} 个日线文件{suffix}，等待计算")
            return task
        except (OSError, PermissionError, ValueError) as exc:
            LOGGER.warning("同步本地数据 %s 失败：%s", task_id, exc)
            task.failed_keys.append(task.id)
            task.transition("failed", f"同步本地数据失败: {exc}")
            return task

    def scan_files(
        self,
        progress: Callable[[int, int, str], None] | None = None,
    ) -> FreshnessReport:
        """扫描白名单目录，按指数基线判定日线与财务新鲜度。"""
        baseline_key = "sh000001"
        baseline_path = self.config.allowed_roots[0] / f"{baseline_key}.day"
        baseline_bars = parse_day_bytes(
            read_bytes_with_retry(baseline_path), baseline_key, "index"
        ) if baseline_path.exists() else None
        baseline_date = baseline_bars.last_date if baseline_bars else ""
        trading_dates = [bar.trade_date for bar in baseline_bars.bars] if baseline_bars else []

        day_files: list[Path] = []
        for root in self.config.allowed_roots[:3]:
            if root.exists():
                day_files.extend(sorted(root.glob("*.day")))
        total = len(day_files)
        if progress is not None:
            progress(0, total, "扫描本地日线")

        per_stock_last: dict[str, str] = {}
        for index, path in enumerate(day_files, 1):
            identity = _day_identity(path.name)
            if identity is not None and self.config.is_allowed(path):
                stock_key, _code, _market, _stock_type = identity
                last_date = _last_date(path, stock_key)
                if last_date:
                    per_stock_last[stock_key] = last_date
            if progress is not None and (index == total or index % 200 == 0):
                progress(index, total, "扫描本地日线")

        report = check_freshness(per_stock_last, baseline_date, trading_dates)
        self._financial_missing = self._scan_financial()
        return report

    # endregion

    # ==========================================
    #              Internal Helpers
    # ==========================================
    # region helpers
    def _progress_reporter(self, task: SyncTask) -> Callable[[int, int, str], None]:
        """把扫描进度写入任务并定期打印到本地 agent 日志。"""

        def report(done: int, total: int, text: str) -> None:
            percent = round(done * 100 / total) if total else 0
            task.set_progress(done, total, f"{text} {done}/{total}（{percent}%）")
            if done == total or (done > 0 and done % 1000 == 0):
                LOGGER.info("本地任务 %s 进度：%s", task.id[:8], task.progress_text)

        return report

    def _scaled_reporter(
        self, task: SyncTask, start: int, span: int, label: str
    ) -> Callable[[int, int, str], None]:
        """把一段 0..100 的子进度映射到全局刻度并写入任务。

        Args:
            task: 要更新的任务。
            start: 该段在全局刻度中的起始值。
            span: 该段占用的刻度宽度。
            label: 日志与文本前缀。

        Returns:
            进度回调，参数为（已完成、总数、描述）。
        """

        def report(done: int, total: int, text: str) -> None:
            percent = round(done * 100 / total) if total else 100
            task.set_progress(
                start + round(done * span / total) if total else start + span,
                PROGRESS_TOTAL,
                f"{label} {done}/{total}（{percent}%）",
            )
            if done == total or (done > 0 and done % 1000 == 0):
                LOGGER.info("本地任务 %s 进度：%s", task.id[:8], task.progress_text)

        return report

    def _all_day_files(
        self, progress: Callable[[int, int, str], None] | None = None
    ) -> list[Path]:
        """列出允许目录内的全部 `.day` 文件，供全量同步使用。

        Args:
            progress: 可选进度回调，参数为（已处理数、总数、描述）。

        Returns:
            允许上传的日线文件路径列表。
        """
        candidates: list[Path] = []
        for root in self.config.allowed_roots[:3]:
            if root.is_dir():
                candidates.extend(sorted(root.glob("*.day")))
        total = len(candidates)
        files: list[Path] = []
        for index, path in enumerate(candidates, 1):
            if self.config.is_allowed(path):
                files.append(path)
            if progress is not None and (index == total or index % 200 == 0):
                progress(index, total, "正在枚举本地日线文件")
        return files

    @staticmethod
    def _stock_code(stock_key: str) -> str:
        """把 stockKey（sh600000 / 600000）规范化为 6 位代码。"""
        digits = "".join(char for char in stock_key if char.isdigit())
        return digits[-6:] if len(digits) >= 6 else digits

    @classmethod
    def _matches_selected_day(
        cls, identity: tuple[str, str, str, str], stock_keys: list[str]
    ) -> bool:
        """判断日线文件是否属于选中标的，避免 000001 股票误带上 sh000001 指数。"""
        stock_key, code, market, stock_type = identity
        for selected in stock_keys:
            normalized = selected.strip().lower()
            if normalized.startswith(("sh", "sz", "bj")):
                if normalized in {stock_key, f"{market}{code}"}:
                    return True
            elif stock_type == "stock" and cls._stock_code(normalized) == code:
                return True
        return False

    def _single_stock_financial_files(
        self, stock_keys: list[str]
    ) -> list[Path]:
        """返回选中股票对应的单股扩展财务文件（gpsh/gpsz/gpbj）。"""
        cw_dir = self.config.allowed_roots[3]
        if not cw_dir.is_dir():
            return []
        codes = {self._stock_code(key) for key in stock_keys}
        files: list[Path] = []
        for path in sorted(cw_dir.glob("gps*.dat")):
            if not self.config.is_allowed(path):
                continue
            lower = path.name.lower()
            if not lower.startswith(("gpsh", "gpsz", "gpbj")):
                continue
            code = path.stem[4:10]
            if code in codes:
                files.append(path)
        return files

    def _latest_financial_file(self) -> Path | None:
        """返回本地最新一个有效财务包；占位文件不参与全量同步。"""
        cw_dir = self.config.allowed_roots[3]
        if not cw_dir.is_dir():
            return None
        latest: tuple[str, Path] | None = None
        for path in cw_dir.glob("gpcw*.dat"):
            if not self.config.is_allowed(path):
                continue
            try:
                if path.stat().st_size <= PLACEHOLDER_ZIP_BYTES:
                    continue
            except OSError:
                continue
            period = path.stem[4:]
            if len(period) != 8 or not period.isdigit():
                continue
            if latest is None or period > latest[0]:
                latest = (period, path)
        return latest[1] if latest is not None else None

    def _upload_day_batch(
        self,
        task: SyncTask,
        batch: list[Path],
        uploaded: int,
        total: int,
        report: Callable[[int, int, str], None] | None = None,
        *,
        compute: bool = True,
    ) -> int:
        """上传一批日线并更新任务进度；返回本批成功打包的文件数。"""
        payload: list[tuple[str, bytes]] = []
        for path in batch:
            try:
                payload.append((path.name, read_bytes_with_retry(path)))
            except OSError as exc:
                LOGGER.warning("读取 %s 失败，跳过：%s", path, exc)
        if not payload:
            return 0
        # 只记录真正上传成功的标的，页面据此启动逐股计算，避免对缺失文件空跑。
        for name, _content in payload:
            identity = _day_identity(name)
            if identity is not None and identity[0] not in task.uploaded_stock_keys:
                task.uploaded_stock_keys.append(identity[0])
        self.uploader.upload(payload, compute=compute)
        done = uploaded + len(payload)
        if report is not None:
            report(done, total, "上传日线")
        return len(payload)

    def _scan_financial(self) -> list[str]:
        """用 `gpcw.txt` 与本地 `.dat` 字节数比较缺哪些报告期。"""
        cw_dir = self.config.allowed_roots[3]
        manifest_path = cw_dir / "gpcw.txt"
        if not manifest_path.exists() or not self.config.is_allowed(manifest_path):
            return []
        try:
            text = manifest_path.read_text(encoding="utf-8", errors="ignore")
        except OSError as exc:
            LOGGER.warning("读取 gpcw.txt 失败：%s", exc)
            return []
        server_periods = [
            period
            for period, size in parse_gpcw_manifest(text)
            if size > PLACEHOLDER_ZIP_BYTES
        ]
        local_periods: list[str] = []
        for path in cw_dir.glob("gpcw*.dat"):
            if not self.config.is_allowed(path):
                continue
            try:
                if path.stat().st_size > PLACEHOLDER_ZIP_BYTES:
                    local_periods.append(path.stem[4:])
            except OSError:
                continue
        return missing_report_periods(server_periods, local_periods)

    def _wait_dialog(self, title: str) -> WindowInfo | None:
        """轮询等待目标对话框出现。"""
        deadline = time.monotonic() + max(self.wait_seconds, 0)
        while True:
            dialog = self.driver.find_dialog(title)
            if dialog is not None:
                return dialog
            if time.monotonic() >= deadline:
                return None
            time.sleep(0.05)

    def _required_dialog(self) -> WindowInfo:
        """返回已确认存在的下载对话框。"""
        dialog = self.driver.find_dialog("盘后数据下载")
        if dialog is None:
            raise ValueError("下载对话框已关闭")
        return dialog

    def _open_download_dialog(self) -> tuple[bool, str]:
        """优先 `.933` 键盘精灵，失败时返回可解释原因而非笼统的「选择器失配」。"""
        if self.driver.find_dialog("盘后数据下载") is not None:
            return True, ""
        main = self.driver.find_main_window()
        if main is None:
            if not self.config.tdx_exe.exists():
                return False, "未发现招商证券客户端主窗口，且客户端程序不存在"
            self.driver.launch(self.config.tdx_exe)
            main = self.driver.find_main_window()
            if main is None:
                return False, "已尝试启动招商证券客户端，但未发现主窗口"
        self.driver.send_command(main, ".933")
        if self._wait_dialog("盘后数据下载") is not None:
            return True, ""
        if self.driver.find_dialog("盘后数据下载") is not None:
            return True, ""
        return False, ".933 未打开「盘后数据下载」对话框，请手工打开后点击重新检测"

    def _selectors_hit(self, controls: list[ControlInfo]) -> bool:
        """下载项与开始按钮必须同时命中白名单文本。"""
        texts = " ".join(control.text for control in controls)
        has_target = any(text in texts for text in CLICK_TEXT_WHITELIST if "下载" in text)
        has_start = "开始下载" in texts
        return has_target and has_start

    def _click_whitelisted(self, controls: list[ControlInfo]) -> None:
        """只点击白名单文本控件，绝不发送其它按键。"""
        for control in controls:
            if any(text in control.text for text in CLICK_TEXT_WHITELIST):
                try:
                    self.driver.click(control)
                except Exception as exc:  # 第三方控件可能拒绝消息，继续其它白名单项
                    LOGGER.warning("点击控件 %s 失败：%s", control.control_id, exc)

    def _build_selectors(self, window: WindowInfo, controls: list[ControlInfo]) -> dict[str, Any]:
        """把控件采样结果整理成可手改的选择器草稿。"""
        return {
            "dialog": {"className": window.class_name, "titleContains": "盘后数据下载"},
            "checkboxes": [self._control_payload(c) for c in controls if "下载" in c.text],
            "buttons": [self._control_payload(c) for c in controls if "开始下载" in c.text or "取消下载" in c.text],
            "progress": [self._control_payload(c) for c in controls if "下载" in c.text or "进度" in c.text],
        }

    def _control_payload(self, control: ControlInfo) -> dict[str, Any]:
        """控件三元组：控件 id、类名、文本。"""
        return {
            "controlId": control.control_id,
            "className": control.class_name,
            "text": control.text,
        }

    def _observe(self, task: SyncTask) -> None:
        """根据控件进度与文件复检推进任务。"""
        dialog = self.driver.find_dialog("盘后数据下载")
        if dialog is None and task.state in {"downloading", "waiting_manual", "waiting_confirm"}:
            if task.state == "waiting_manual" and not task.dialog_seen:
                return
            task.dialog_seen = False
            refreshed = self.scan_files(progress=self._progress_reporter(task))
            task.stale_keys = refreshed.stale_keys
            task.missing_periods = self._financial_missing
            if refreshed.stale_keys or task.missing_periods:
                if task.state == "downloading":
                    task.transition("partial", "下载窗口已关闭但文件未达标")
                else:
                    task.transition("waiting_manual", "仍在等待客户端手工下载")
                return
            if task.mode == "update":
                task.transition("done", "本地数据已更新")
                return
            self._upload_and_finish(task, refreshed)
            return
        if dialog is None:
            return
        task.dialog_seen = True
        text = self.driver.read_text(dialog)
        task.progress_text = text
        state = progress_state(text)
        if state == "downloading":
            task.transition("downloading", "客户端正在下载")
            return
        if state == "waiting_confirm":
            task.transition("waiting_confirm", "检测到确认弹窗，请手工确认")
            return
        if state == "failed":
            task.failed_keys.extend(task.stale_keys)
            task.transition("failed", "客户端报告下载失败或行情断开")
            return
        if state == "done":
            refreshed = self.scan_files(progress=self._progress_reporter(task))
            unchanged = bool(task.baseline_before) and refreshed.baseline_date == task.baseline_before
            if refreshed.stale_keys or (unchanged and bool(task.stale_keys)):
                task.failed_keys.extend(refreshed.stale_keys)
                task.transition("partial", "控件报完成但文件未达标")
                return
            if task.mode == "update":
                task.transition("done", "本地数据已更新")
                return
            self._upload_and_finish(task, refreshed)
            return
        if task.state == "waiting_manual":
            task.transition("waiting_manual", "等待用户在客户端手工下载")

    def _day_path(self, stock_key: str) -> Path | None:
        """把统一键还原为客户端实际文件名，兼容带市场前缀的指数键。"""
        if len(stock_key) == 8 and stock_key[:2] in {"sh", "sz", "bj"}:
            candidates = [
                self.config.vipdoc_dir / stock_key[:2] / "lday" / f"{stock_key}.day"
            ]
        else:
            candidates = [
                self.config.vipdoc_dir / market / "lday" / f"{market}{stock_key}.day"
                for market in ("sh", "sz", "bj")
            ]
        for path in candidates:
            if path.exists() and self.config.is_allowed(path):
                return path
        return None

    def _collect_diff_files(self, task: SyncTask) -> list[tuple[str, bytes]]:
        """只打包滞后标的与缺失财务期，不整目录上传。"""
        files: list[tuple[str, bytes]] = []
        for stock_key in task.stale_keys:
            path = self._day_path(stock_key)
            if path is not None:
                files.append((path.name, read_bytes_with_retry(path)))
        cw_dir = self.config.allowed_roots[3]
        for period in task.missing_periods:
            path = cw_dir / f"gpcw{period}.dat"
            if not path.exists() or not self.config.is_allowed(path):
                continue
            try:
                if path.stat().st_size <= PLACEHOLDER_ZIP_BYTES:
                    continue
            except OSError:
                continue
            files.append((path.name, read_bytes_with_retry(path)))
        return files

    def _upload_and_finish(self, task: SyncTask, report: FreshnessReport | None) -> None:
        """打包差异文件、上传并推进到完成。"""
        del report
        files = self._collect_diff_files(task)
        if not files:
            if task.stale_keys or task.missing_periods:
                task.failed_keys.extend(task.stale_keys)
                task.transition("failed", "缺少可上传的差异文件，请检查客户端文件")
                return
            task.transition("done", "数据已最新，无需上传")
            return
        task.transition("uploading", f"上传 {len(files)} 个差异文件")
        try:
            self.uploader.upload(files, compute=False)
        except (OSError, PermissionError, ValueError) as exc:
            LOGGER.warning("上传失败：%s", exc)
            task.failed_keys.extend(task.stale_keys)
            task.transition("failed", f"上传失败: {exc}")
            return
        # 计算任务由页面在上传结束后统一启动，避免上传请求里同步重算阻塞服务端。
        task.uploaded_stock_keys = list(dict.fromkeys(
            identity[0]
            for name, _content in files
            if (identity := _day_identity(name)) is not None
        ))
        task.transition("done", "上传完成，等待计算")
# endregion
