"""HTTP 方法覆盖中间件。

部分反向代理只放行 GET/POST，PUT/PATCH/DELETE 会被直接拦掉（nginx 404）。
前端把这些写请求统一发成 POST，并在 X-HTTP-Method-Override 头里带上原始方法；
本中间件在 ASGI 层把 scope["method"] 还原，业务路由无需任何改动。

只对 POST 生效，避免误伤原生 PUT/PATCH/DELETE 调用（脚本、MCP 客户端等）。
"""
from starlette.types import ASGIApp, Receive, Scope, Send

_OVERRIDABLE = frozenset({"PUT", "PATCH", "DELETE"})


class MethodOverrideMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] == "http" and scope.get("method") == "POST":
            for key, value in scope.get("headers", []):
                if key.lower() == b"x-http-method-override":
                    try:
                        method = value.decode("latin-1").strip().upper()
                    except Exception:
                        method = ""
                    if method in _OVERRIDABLE:
                        scope["method"] = method
                    break
        await self.app(scope, receive, send)
