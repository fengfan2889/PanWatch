"""Local Agent 的运行时配置。

路径、端口、密钥与自动点击开关全部来自环境变量或显式参数，便于在测试里
用临时目录和假窗口驱动替换真实客户端。

Example:
    config = AgentConfig.from_env()
    config.allowed_roots
"""

# region imports
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse

from src.modules.review.services.sync_ticket import get_agent_secret
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
DEFAULT_CLIENT_DIR = Path("C:/zd_zsone")
DEFAULT_PORT = 27531
DEFAULT_SERVER_URL = "http://127.0.0.1:27292/pw"
CLICK_TEXT_WHITELIST = (
    "开始下载",
    "下载所有沪深京品种的日线数据",
    "下载所有AB股类品种的日线数据",
    "取消下载",
    "最小化",
)
CONFIRM_TEXTS = ("是否继续?", "您确定清空品种吗?", "是否继续？")
DONE_TEXTS = ("下载完毕.", "下载完毕。")
FAIL_TEXTS = ("下载失败.", "下载失败。", "行情断开")
PROGRESS_TEXTS = ("正在下载", "正在转档盘后数据")
# endregion


@dataclass(frozen=True)
class AgentConfig:
    """本地同步代理配置。

    Attributes:
        client_dir: 招商证券客户端安装目录。
        tdx_exe: 客户端主程序。
        port: 仅绑定 127.0.0.1 的监听端口。
        server_url: PanWatch 服务端地址，用于上传与提交重算。
        auth_token: 服务端登录 token；缺省时上传会被拒绝并记 failed。
        secret: 与服务端共用的票据密钥。
        auto_click: 是否允许自动点击白名单按钮，默认关闭。
        selectors_path: 控件选择器草稿位置。
        allowed_origins: 额外允许的浏览器来源；服务端 origin 会自动加入。
    """

    client_dir: Path = DEFAULT_CLIENT_DIR
    tdx_exe: Path = DEFAULT_CLIENT_DIR / "TdxW.exe"
    port: int = DEFAULT_PORT
    server_url: str = DEFAULT_SERVER_URL
    auth_token: str = ""
    secret: str = ""
    auto_click: bool = False
    selectors_path: Path = Path("selectors.json")
    allowed_origins: tuple[str, ...] = ()

    @classmethod
    def from_env(cls) -> AgentConfig:
        """从环境变量构造配置。"""
        client_dir = Path(os.environ.get("PANWATCH_TDX_DIR", str(DEFAULT_CLIENT_DIR))).expanduser()
        default_exe = client_dir / "TdxW.exe"
        selectors_default = Path(__file__).resolve().parent / "selectors.json"
        return cls(
            client_dir=client_dir,
            tdx_exe=Path(os.environ.get("PANWATCH_TDX_EXE", str(default_exe))).expanduser(),
            port=int(os.environ.get("PANWATCH_REVIEW_AGENT_PORT", str(DEFAULT_PORT))),
            server_url=os.environ.get("PANWATCH_SERVER_URL", DEFAULT_SERVER_URL),
            auth_token=os.environ.get("PANWATCH_AUTH_TOKEN", ""),
            secret=get_agent_secret(),
            auto_click=os.environ.get("PANWATCH_REVIEW_AGENT_AUTO_CLICK", "") == "1",
            selectors_path=Path(
                os.environ.get("PANWATCH_REVIEW_AGENT_SELECTORS", str(selectors_default))
            ).expanduser(),
            allowed_origins=tuple(
                origin.strip()
                for origin in os.environ.get("PANWATCH_REVIEW_AGENT_ALLOWED_ORIGINS", "").split(",")
                if origin.strip()
            ),
        )

    @property
    def vipdoc_dir(self) -> Path:
        """客户端数据目录。"""
        return self.client_dir / "vipdoc"

    @property
    def server_origin(self) -> str:
        """浏览器所在服务端 origin，用于跨域访问本地 agent。"""
        parsed = urlparse(self.server_url)
        return f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""

    @property
    def allowed_roots(self) -> tuple[Path, ...]:
        """允许读取的数据根目录，拒绝其它任意路径。"""
        return (
            self.vipdoc_dir / "sh" / "lday",
            self.vipdoc_dir / "sz" / "lday",
            self.vipdoc_dir / "bj" / "lday",
            self.vipdoc_dir / "cw",
        )

    def is_allowed(self, path: Path) -> bool:
        """判断路径是否落在白名单根目录下。"""
        candidate = path.resolve()
        return any(candidate.is_relative_to(root.resolve()) for root in self.allowed_roots)
