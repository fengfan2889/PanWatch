"""绩效分析：收益曲线、胜率、归因、基准对比。"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

from src.platform.persistence.models import LiveTradingPosition, LiveTradingTrade


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def build_equity_curve(db: Session, account_id: int) -> list[dict]:
    """构造账户资金曲线。"""
    trades = (
        db.query(LiveTradingTrade)
        .filter(LiveTradingTrade.account_id == account_id)
        .order_by(LiveTradingTrade.closed_at.asc())
        .all()
    )
    from .service import LiveTradingService
    svc = LiveTradingService(db)
    acc = svc.get_account(account_id)
    if not acc:
        return []
    equity = acc.initial_capital or 0.0
    points = []
    for t in trades:
        equity += t.pnl
        dt = t.closed_at.strftime("%Y-%m-%d") if t.closed_at else ""
        points.append({
            "date": dt,
            "equity": round(equity, 4),
            "pnl": round(t.pnl, 4),
        })
    if not points:
        open_value = sum(
            (p.current_price or p.cost_price) * p.quantity
            for p in db.query(LiveTradingPosition).filter(
                LiveTradingPosition.account_id == account_id,
                LiveTradingPosition.status == "open",
            )
        )
        points.append({
            "date": _utc_now().strftime("%Y-%m-%d"),
            "equity": round(equity + open_value, 4),
            "pnl": 0,
        })
    return points


def summary_stats(db: Session, account_id: int) -> dict:
    svc = LiveTradingService(db)
    acc = svc.get_account(account_id)
    if not acc:
        return {}
    trades = (
        db.query(LiveTradingTrade)
        .filter(LiveTradingTrade.account_id == account_id)
        .all()
    )
    opens = (
        db.query(LiveTradingPosition)
        .filter(LiveTradingPosition.account_id == account_id, LiveTradingPosition.status == "open")
        .all()
    )

    total_pnl = sum(t.pnl for t in trades)
    wins = [t for t in trades if t.pnl > 0]
    losses = [t for t in trades if t.pnl < 0]
    win_rate = len(wins) / len(trades) * 100 if trades else 0

    avg_win = sum(t.pnl for t in wins) / len(wins) if wins else 0
    avg_loss = sum(t.pnl for t in losses) / len(losses) if losses else 0
    profit_factor = abs(avg_win * len(wins) / (avg_loss * len(losses))) if losses and avg_loss != 0 else 0

    avg_hold = (
        sum(t.holding_days for t in trades) / len(trades) if trades else 0
    )

    curve = build_equity_curve(db, account_id)
    max_dd = 0.0
    if curve:
        peak = curve[0]["equity"]
        for pt in curve:
            if pt["equity"] > peak:
                peak = pt["equity"]
            dd = (peak - pt["equity"]) / peak * 100 if peak > 0 else 0
            if dd > max_dd:
                max_dd = dd

    open_unrealized = sum(p.unrealized_pnl for p in opens)
    open_market_value = sum((p.current_price or p.cost_price) * p.quantity for p in opens)

    return {
        "total_trades": len(trades),
        "win_rate": round(win_rate, 2),
        "total_pnl": round(total_pnl, 4),
        "avg_win": round(avg_win, 4),
        "avg_loss": round(avg_loss, 4),
        "profit_factor": round(profit_factor, 2),
        "avg_holding_days": round(avg_hold, 1),
        "max_drawdown_pct": round(max_dd, 2),
        "open_positions": len(opens),
        "open_market_value": round(open_market_value, 4),
        "open_unrealized_pnl": round(open_unrealized, 4),
        "total_equity": round((acc.initial_capital or 0) + total_pnl + open_unrealized, 4),
    }


def style_analysis(db: Session, account_id: int) -> list[dict]:
    trades = (
        db.query(LiveTradingTrade)
        .filter(LiveTradingTrade.account_id == account_id)
        .all()
    )
    grouped: dict[str, list[LiveTradingTrade]] = defaultdict(list)
    for t in trades:
        grouped[t.trade_style or "swing"].append(t)

    result = []
    for style, ts in grouped.items():
        wins = [t for t in ts if t.pnl > 0]
        pnl = sum(t.pnl for t in ts)
        avg_hold = sum(t.holding_days for t in ts) / len(ts) if ts else 0
        result.append({
            "style": style,
            "count": len(ts),
            "win_rate": round(len(wins) / len(ts) * 100, 2) if ts else 0,
            "total_pnl": round(pnl, 4),
            "avg_pnl": round(pnl / len(ts), 4) if ts else 0,
            "avg_holding_days": round(avg_hold, 1),
        })
    return sorted(result, key=lambda x: x["total_pnl"], reverse=True)


def attribution(db: Session, account_id: int, top_n: int = 20) -> list[dict]:
    trades = (
        db.query(LiveTradingTrade)
        .filter(LiveTradingTrade.account_id == account_id)
        .all()
    )
    grouped: dict[tuple[str, str], list[LiveTradingTrade]] = defaultdict(list)
    for t in trades:
        grouped[(t.stock_symbol, t.stock_market)].append(t)

    items = []
    for (sym, mkt), ts in grouped.items():
        pnl = sum(t.pnl for t in ts)
        wins = [t for t in ts if t.pnl > 0]
        items.append({
            "symbol": sym,
            "market": mkt,
            "name": ts[0].stock_name if ts else "",
            "trades": len(ts),
            "win_rate": round(len(wins) / len(ts) * 100, 2) if ts else 0,
            "total_pnl": round(pnl, 4),
            "avg_pnl": round(pnl / len(ts), 4) if ts else 0,
        })
    items.sort(key=lambda x: x["total_pnl"], reverse=True)
    return items[:top_n]


def pnl_distribution(db: Session, account_id: int, bins: int = 10) -> list[dict]:
    trades = (
        db.query(LiveTradingTrade)
        .filter(LiveTradingTrade.account_id == account_id)
        .all()
    )
    if not trades:
        return []
    pnls = [t.pnl_pct for t in trades]
    mn = min(pnls)
    mx = max(pnls)
    width = (mx - mn) / bins if mx != mn else 1
    counts = [0] * bins
    for p in pnls:
        idx = int((p - mn) / width) if width > 0 else 0
        idx = min(idx, bins - 1)
        idx = max(idx, 0)
        counts[idx] += 1
    result = []
    for i, c in enumerate(counts):
        lo = round(mn + i * width, 2)
        hi = round(mn + (i + 1) * width, 2)
        result.append({"bin": f"{lo}%~{hi}%", "count": c, "min": lo, "max": hi})
    return result


def calendar_summary(db: Session, account_id: int, days: int = 90) -> list[dict]:
    cutoff = _utc_now() - timedelta(days=days)
    trades = (
        db.query(LiveTradingTrade)
        .filter(LiveTradingTrade.account_id == account_id)
        .filter(LiveTradingTrade.closed_at >= cutoff)
        .all()
    )
    daily: dict[str, dict] = {}
    for t in trades:
        if not t.closed_at:
            continue
        dt = t.closed_at.strftime("%Y-%m-%d")
        d = daily.setdefault(dt, {"date": dt, "pnl": 0.0, "trades": 0})
        d["pnl"] += t.pnl
        d["trades"] += 1
    result = list(daily.values())
    result.sort(key=lambda x: x["date"], reverse=True)
    return result


def benchmark_comparison(db: Session, account_id: int, benchmark: str = "沪深300") -> dict:
    curve = build_equity_curve(db, account_id)
    if not curve:
        return {"benchmark": benchmark, "account_return_pct": 0, "benchmark_return_pct": 0, "outperformance": 0, "data": []}

    start_equity = curve[0]["equity"]
    end_equity = curve[-1]["equity"]
    account_return = ((end_equity - start_equity) / start_equity * 100) if start_equity else 0

    benchmark_return = 0.0
    chart_data = [{"date": p["date"], "account_equity": p["equity"], "benchmark_value": None} for p in curve]

    try:
        from src.modules.portfolio.portfolio_benchmark import compare_with_benchmark
        bench_result = compare_with_benchmark(curve, benchmark_code=benchmark)
        benchmark_return = bench_result.get("benchmark_return_pct", 0)
        chart_data = bench_result.get("data", chart_data)
    except Exception:
        pass

    return {
        "benchmark": benchmark,
        "account_return_pct": round(account_return, 2),
        "benchmark_return_pct": round(benchmark_return, 2),
        "outperformance": round(account_return - benchmark_return, 2),
        "data": chart_data,
    }