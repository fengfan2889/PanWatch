"""实操盘监控调度器：60 秒扫描一次 open 持仓。"""

from __future__ import annotations

import logging

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from src.platform.persistence.database import SessionLocal
from src.platform.marketdata.models import MARKETS, MarketCode

logger = logging.getLogger(__name__)


def _any_market_trading() -> bool:
    for m in (MarketCode.CN, MarketCode.HK, MarketCode.US):
        md = MARKETS.get(m)
        if md and md.is_trading_time():
            return True
    return False


class LiveTradingScheduler:
    def __init__(self, timezone: str = "UTC", interval_seconds: int = 60):
        self.scheduler = AsyncIOScheduler(timezone=timezone)
        self.interval_seconds = max(15, int(interval_seconds))
        self._running = False

    async def _scan_job(self):
        if self._running:
            logger.debug("[实操盘] 上轮扫描仍在执行，跳过本轮")
            return
        if not _any_market_trading():
            logger.debug("[实操盘] 全市场休市,跳过本轮扫描")
            return
        self._running = True
        db = SessionLocal()
        try:
            from src.platform.persistence.models import LiveTradingPosition
            from .monitor import check_exits_for_positions, raise_alerts_for_hits

            open_positions = (
                db.query(LiveTradingPosition)
                .filter(LiveTradingPosition.status == "open")
                .all()
            )
            if not open_positions:
                logger.debug("[实操盘] 无 open 持仓，跳过监控")
                return

            hits = check_exits_for_positions(db, open_positions)
            alerts = raise_alerts_for_hits(db, hits)
            db.commit()

            level = logging.INFO if hits else logging.DEBUG
            logger.log(
                level,
                "[实操盘] 监控完成: positions=%s hits=%s alerts=%s",
                len(open_positions), len(hits), len(alerts),
            )
        except Exception as e:
            logger.exception("[实操盘] 监控异常: %s", e)
            db.rollback()
        finally:
            self._running = False
            db.close()

    def start(self):
        self.scheduler.add_job(
            self._scan_job,
            "interval",
            seconds=self.interval_seconds,
            jitter=20,
            id="live_trading_scan",
            replace_existing=True,
            coalesce=True,
            max_instances=1,
        )
        self.scheduler.start()
        try:
            from src.platform.scheduling.scheduler_registry import register
            register("live_trading", self.scheduler)
        except Exception:
            pass
        logger.info(f"实操盘调度器已启动，扫描间隔 {self.interval_seconds}s")

    def shutdown(self):
        try:
            self.scheduler.shutdown(wait=False)
        except Exception:
            pass
        logger.info("实操盘调度器已关闭")