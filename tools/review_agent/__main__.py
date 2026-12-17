"""以模块方式启动 Local Agent。

Example:
    python -m tools.review_agent
"""

# region imports
from __future__ import annotations

import logging

import uvicorn

from tools.review_agent.app import create_app
from tools.review_agent.config import AgentConfig
# endregion


def main() -> None:
    """只监听本机回环地址。"""
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    config = AgentConfig.from_env()
    uvicorn.run(create_app(config), host="127.0.0.1", port=config.port, log_level="info")


if __name__ == "__main__":
    main()
