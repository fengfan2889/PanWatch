"""本地同步票据的签发与校验。

浏览器从服务端任务接口拿到短期票据后交给客户端 Local Agent；Agent 只信任
同一密钥签发的票据，避免任意网页触发本机客户端操作。票据绑定任务 id，
有效期默认 5 分钟。

Example:
    ticket = create_local_ticket("task-1", secret="dev-secret")
    claims = verify_local_ticket(ticket, "task-1", secret="dev-secret")
"""

# region imports
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from dataclasses import dataclass
# endregion

# ==========================================
#                 Constants
# ==========================================
# region constants
SECRET_ENV = "PANWATCH_REVIEW_AGENT_SECRET"
DEFAULT_SECRET = "panwatch-review-agent-dev-secret"
TICKET_TTL_SECONDS = 300
# endregion


@dataclass(frozen=True)
class TicketClaims:
    """票据载荷。"""

    task: str
    issued_at: int
    expires_at: int


def get_agent_secret(secret: str | None = None) -> str:
    """返回服务端与 Agent 共用的密钥。

    Args:
        secret: 显式密钥；缺省读环境变量，再退回开发默认值。

    Returns:
        str: HMAC 密钥。
    """
    if secret is not None and secret:
        return secret
    return os.environ.get(SECRET_ENV, "").strip() or DEFAULT_SECRET


def _encode(raw: bytes) -> str:
    """base64url 编码并去掉 padding。"""
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _decode(value: str) -> bytes:
    """补齐 padding 后解码 base64url。"""
    padding = "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(value + padding)


def _sign(payload: str, secret: str) -> str:
    """计算 HMAC-SHA256 签名。"""
    digest = hmac.new(secret.encode("utf-8"), payload.encode("ascii"), hashlib.sha256)
    return _encode(digest.digest())


def create_local_ticket(
    task_id: str,
    *,
    secret: str | None = None,
    ttl_seconds: int = TICKET_TTL_SECONDS,
    now: int | None = None,
) -> str:
    """签发绑定任务的短期票据。

    Args:
        task_id: 服务端任务 id。
        secret: HMAC 密钥。
        ttl_seconds: 有效秒数。
        now: 可选固定签发时间，便于测试。

    Returns:
        str: `<payload>.<signature>` 形式的票据。
    """
    issued = int(now if now is not None else time.time())
    claims = TicketClaims(task=task_id, issued_at=issued, expires_at=issued + ttl_seconds)
    payload = _encode(
        json.dumps(
            {"task": claims.task, "iat": claims.issued_at, "exp": claims.expires_at},
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    )
    return f"{payload}.{_sign(payload, get_agent_secret(secret))}"


def verify_local_ticket(
    ticket: str,
    task_id: str,
    *,
    secret: str | None = None,
    now: int | None = None,
) -> TicketClaims:
    """校验票据签名、任务绑定与有效期。

    Args:
        ticket: 待校验票据。
        task_id: 请求携带的任务 id。
        secret: HMAC 密钥。
        now: 可选固定当前时间，便于测试。

    Returns:
        TicketClaims: 解析后的载荷。

    Raises:
        ValueError: 格式、签名、任务或有效期任一校验失败。
    """
    try:
        payload, signature = ticket.split(".", 1)
    except ValueError as exc:
        raise ValueError("票据格式错误") from exc

    expected = _sign(payload, get_agent_secret(secret))
    if not hmac.compare_digest(signature, expected):
        raise ValueError("票据签名无效")

    try:
        data = json.loads(_decode(payload))
        claims = TicketClaims(
            task=str(data["task"]),
            issued_at=int(data["iat"]),
            expires_at=int(data["exp"]),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("票据载荷无效") from exc

    if claims.task != task_id:
        raise ValueError("票据与任务不匹配")
    current = int(now if now is not None else time.time())
    if current < claims.issued_at or current >= claims.expires_at:
        raise ValueError("票据已过期")
    return claims
