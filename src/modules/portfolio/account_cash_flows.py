"""账户资金变动流水的写入口径。

只记录银行转入/转出这类现金变动，股票买卖的现金影响不在这里。
余额是绝对值字段，因此流水一律由「变动前 → 变动后」的差额推导：
差额为正记转入，为负记转出，金额始终为正数。
"""

from __future__ import annotations

from sqlalchemy.orm import Session

from src.platform.persistence.models import Account, AccountCashFlow

# 余额是浮点数，差额小于 1 分视为未变化，避免无意义的流水。
CASH_FLOW_EPSILON = 0.01


def record_cash_flow(
    db: Session,
    account: Account,
    balance_before: float,
    balance_after: float,
    *,
    source: str,
    note: str = "",
) -> AccountCashFlow | None:
    """余额实际变化时落一条流水；未变化返回 None。调用方负责 commit。"""
    before = float(balance_before or 0.0)
    after = float(balance_after or 0.0)
    delta = after - before
    if abs(delta) < CASH_FLOW_EPSILON:
        return None
    flow = AccountCashFlow(
        account_id=account.id,
        direction="in" if delta > 0 else "out",
        amount=abs(delta),
        balance_before=before,
        balance_after=after,
        source=source,
        note=note or "",
    )
    db.add(flow)
    return flow
