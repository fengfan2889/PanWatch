"""账户资金变动流水：写入、查询与迁移回填的回归测试。"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from src.modules.portfolio.api import accounts as accounts_api
from src.modules.portfolio.api.accounts import (
    AccountCreate,
    AccountUpdate,
    create_account,
    delete_account_cash_flow,
    list_account_cash_flows,
    update_account,
)
from src.platform.persistence.database import Base, get_db
from src.platform.persistence.migrations import _m142_account_cash_flows
from src.platform.persistence.models import Account, AccountCashFlow


@pytest.fixture
def db():
    """内存 SQLite：每个用例独立建表，不碰开发/线上数据库。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


def _flows(db):
    return db.query(AccountCashFlow).order_by(AccountCashFlow.id).all()


def test_create_account_records_opening_flow(db):
    """创建带初始余额的账户时写入期初转入流水。"""
    account = create_account(AccountCreate(name="主账户", available_funds=5000), db)

    flows = _flows(db)
    assert len(flows) == 1
    assert flows[0].account_id == account.id
    assert flows[0].direction == "in"
    assert flows[0].amount == 5000
    assert flows[0].balance_before == 0
    assert flows[0].balance_after == 5000
    assert flows[0].source == "opening"


def test_update_balance_records_transfer_in_and_out(db):
    """余额调增记转入、调减记转出，并保留变动前后余额。"""
    account = create_account(AccountCreate(name="主账户", available_funds=1000), db)

    update_account(account.id, AccountUpdate(available_funds=3000, note="银行卡转入"), db)
    update_account(account.id, AccountUpdate(available_funds=2500, note="提现"), db)

    flows = _flows(db)
    assert [(f.direction, f.amount, f.source) for f in flows] == [
        ("in", 1000, "opening"),
        ("in", 2000, "edit"),
        ("out", 500, "edit"),
    ]
    assert flows[1].balance_before == 1000
    assert flows[1].balance_after == 3000
    assert flows[1].note == "银行卡转入"
    assert flows[2].balance_before == 3000
    assert flows[2].balance_after == 2500


def test_update_without_balance_change_adds_no_flow(db):
    """只改名称或余额未变化时不产生流水。"""
    account = create_account(AccountCreate(name="主账户", available_funds=1000), db)

    update_account(account.id, AccountUpdate(name="改名", available_funds=1000), db)

    assert len(_flows(db)) == 1


def test_list_account_cash_flows_filters_and_paginates(db):
    """查询接口按账户/方向过滤，按时间倒序并返回总数。"""
    first = create_account(AccountCreate(name="A", available_funds=1000), db)
    second = create_account(AccountCreate(name="B", available_funds=0), db)
    update_account(second.id, AccountUpdate(available_funds=800), db)
    update_account(second.id, AccountUpdate(available_funds=300), db)

    all_rows = list_account_cash_flows(db=db)
    assert all_rows["total"] == 3
    assert all_rows["flows"][0]["account_name"] == "B"

    only_in = list_account_cash_flows(direction="in", db=db)
    assert only_in["total"] == 2

    only_first = list_account_cash_flows(account_id=first.id, db=db)
    assert only_first["total"] == 1
    assert only_first["flows"][0]["account_name"] == "A"

    paged = list_account_cash_flows(limit=1, offset=1, db=db)
    assert paged["total"] == 3
    assert len(paged["flows"]) == 1


def test_cash_flow_endpoint_returns_rows_and_filters():
    """GET /accounts/cash-flows 可访问且不被 /accounts/{id} 抢占，返回列表字段。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    app = FastAPI()
    app.include_router(accounts_api.router)
    app.dependency_overrides[get_db] = lambda: session
    try:
        client = TestClient(app)
        created = client.post("/accounts", json={"name": "主账户", "available_funds": 1000})
        account_id = created.json()["id"]
        client.put(f"/accounts/{account_id}", json={"available_funds": 500, "note": "提现"})

        resp = client.get(f"/accounts/cash-flows?account_id={account_id}")
        assert resp.status_code == 200
        body = resp.json()
        assert body["total"] == 2
        assert body["flows"][0]["direction"] == "out"
        assert body["flows"][0]["account_name"] == "主账户"
        assert body["flows"][0]["note"] == "提现"
        assert body["flows"][0]["balance_before"] == 1000
        assert body["flows"][0]["balance_after"] == 500

        only_out = client.get(f"/accounts/cash-flows?account_id={account_id}&direction=out")
        assert only_out.json()["total"] == 1
    finally:
        session.close()
        engine.dispose()


def test_delete_flow_removes_record_without_touching_balance(db):
    """按确认口径：删除只移除流水，账户可用资金与余额快照不受影响。"""
    account = create_account(AccountCreate(name="主账户", available_funds=1000), db)
    update_account(account.id, AccountUpdate(available_funds=3000, note="转入"), db)
    target = _flows(db)[-1]

    result = delete_account_cash_flow(target.id, db)

    assert result == {"success": True}
    assert db.query(AccountCashFlow).filter(AccountCashFlow.id == target.id).first() is None
    assert db.query(Account).filter(Account.id == account.id).one().available_funds == 3000


def test_delete_flow_does_not_affect_other_accounts(db):
    """删除一个账户的流水不改动其它账户的流水与余额。"""
    first = create_account(AccountCreate(name="A", available_funds=1000), db)
    second = create_account(AccountCreate(name="B", available_funds=2000), db)
    update_account(second.id, AccountUpdate(available_funds=2500), db)
    target = db.query(AccountCashFlow).filter(
        AccountCashFlow.account_id == first.id
    ).one()

    delete_account_cash_flow(target.id, db)

    assert db.query(AccountCashFlow).filter(AccountCashFlow.account_id == first.id).count() == 0
    assert db.query(AccountCashFlow).filter(AccountCashFlow.account_id == second.id).count() == 2
    assert db.query(Account).filter(Account.id == second.id).one().available_funds == 2500


def test_delete_missing_flow_raises_404(db):
    """不存在的流水按 404 处理，不误删其它记录。"""
    account = create_account(AccountCreate(name="主账户", available_funds=1000), db)
    flow = _flows(db)[0]

    with pytest.raises(Exception) as exc:
        delete_account_cash_flow(flow.id + 999, db)

    assert getattr(exc.value, "status_code", None) == 404
    assert len(_flows(db)) == 1


def test_delete_cash_flow_endpoint_route():
    """DELETE /accounts/cash-flows/{id} 可访问且不被 /accounts/{id} 抢占。"""
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    app = FastAPI()
    app.include_router(accounts_api.router)
    app.dependency_overrides[get_db] = lambda: session
    try:
        client = TestClient(app)
        client.post("/accounts", json={"name": "主账户", "available_funds": 1000})
        flow_id = client.get("/accounts/cash-flows").json()["flows"][0]["id"]

        resp = client.delete(f"/accounts/cash-flows/{flow_id}")
        assert resp.status_code == 200
        assert resp.json() == {"success": True}
        assert client.get("/accounts/cash-flows").json()["total"] == 0
        assert client.get("/accounts").json()[0]["available_funds"] == 1000

        missing = client.delete(f"/accounts/cash-flows/{flow_id}")
        assert missing.status_code == 404
    finally:
        session.close()
        engine.dispose()


def test_list_account_cash_flows_allows_page_size_1000(db):
    """分页栏默认 1000 行时，后端不能把结果截到旧的 200 上限。"""
    account = create_account(AccountCreate(name="主账户", available_funds=1000), db)
    db.add_all(
        AccountCashFlow(
            account_id=account.id,
            direction="in",
            amount=1.0,
            balance_before=float(i),
            balance_after=float(i + 1),
            source="edit",
        )
        for i in range(1000)
    )
    db.commit()

    page = list_account_cash_flows(limit=1000, db=db)
    assert page["total"] == 1001
    assert len(page["flows"]) == 1000


def test_migration_backfills_opening_flow_for_existing_accounts(tmp_path):
    """迁移 142 为存量非零余额账户补期初流水。"""
    engine = create_engine(f"sqlite:///{tmp_path / 'migration.db'}")
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE accounts (
                    id INTEGER PRIMARY KEY,
                    name VARCHAR NOT NULL,
                    available_funds FLOAT DEFAULT 0,
                    created_at DATETIME
                )
                """
            )
        )
        conn.execute(text("INSERT INTO accounts (id, name, available_funds) VALUES (1, 'A', 5000)"))
        conn.execute(text("INSERT INTO accounts (id, name, available_funds) VALUES (2, 'B', 0)"))

        _m142_account_cash_flows(conn)

        rows = conn.execute(
            text("SELECT account_id, direction, amount, balance_after, source FROM account_cash_flows")
        ).all()
    engine.dispose()

    assert [tuple(row) for row in rows] == [(1, "in", 5000, 5000, "opening")]
