"""本地同步组件发布包共用文件清单。

网页下载包与本机目录同步必须使用同一份清单，避免两边各改一处后漏文件。

Example:
    from tools.review_agent.package_files import AGENT_SOURCE_FILES
"""

# region constants
AGENT_PACKAGE_PREFIX = "panwatch-review-agent/"

AGENT_SOURCE_FILES = (
    "tools/review_agent/__init__.py",
    "tools/review_agent/__main__.py",
    "tools/review_agent/app.py",
    "tools/review_agent/config.py",
    "tools/review_agent/package_files.py",
    "tools/review_agent/protocol.py",
    "tools/review_agent/probe_client.py",
    "tools/review_agent/requirements.txt",
    "tools/review_agent/selectors.json",
    "tools/review_agent/service.py",
    "tools/review_agent/win32.py",
    "src/__init__.py",
    "src/modules/__init__.py",
    "src/modules/review/__init__.py",
    "src/modules/review/parsers/__init__.py",
    "src/modules/review/parsers/gbbq.py",
    "src/modules/review/parsers/day.py",
    "src/modules/review/parsers/gpcw.py",
    "src/modules/review/parsers/gpsh.py",
    "src/modules/review/services/__init__.py",
    "src/modules/review/services/freshness.py",
    "src/modules/review/services/store.py",
    "src/modules/review/services/sync_ticket.py",
)
# endregion
