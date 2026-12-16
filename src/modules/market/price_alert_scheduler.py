"""价格提醒调度器：独立于 Agent 调度。"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime

from apscheduler.schedulers.asyncio import AsyncIOScheduler

from src.modules.market.price_alert_engine import ENGINE
from src.modules.market.alert_delivery import AlertDeliveryWorker
from src.platform.scheduling.schedule_parser import parse_cron

logger = logging.getLogger(__name__)

# 每日同步支撑/压力位的 cron（App 时区）：开盘前 09:15。
SR_SYNC_CRON = "15 9 * * 1-5"


class PriceAlertScheduler:
    def __init__(self, timezone: str = "UTC", interval_seconds: int = 60):
        self.scheduler = AsyncIOScheduler(timezone=timezone)
        self.interval_seconds = max(15, int(interval_seconds))
        self._running = False
        self._delivering = False
        self._sr_syncing = False
        self.timezone = timezone
        self.delivery_worker = AlertDeliveryWorker()

    async def _delivery_job(self):
        if self._delivering:
            return
        self._delivering = True
        try:
            await self.delivery_worker.drain()
        except Exception:
            logger.exception("[价格提醒] 投递队列处理失败")
        finally:
            self._delivering = False

    async def _scan_job(self):
        if self._running:
            logger.debug("[价格提醒] 上轮扫描仍在执行，跳过本轮")
            return
        self._running = True
        try:
            result = await ENGINE.scan_once()
            triggered = result.get("triggered", 0)
            # 实际触发了告警才是业务事件,否则只是心跳。
            level = logging.INFO if triggered else logging.DEBUG
            logger.log(
                level,
                "[价格提醒] 扫描完成: rules=%s triggered=%s skipped=%s",
                result.get("total_rules", 0),
                triggered,
                result.get("skipped", 0),
            )
        except Exception as e:
            logger.exception(f"[价格提醒] 扫描异常: {e}")
        finally:
            self._running = False

    async def _sr_sync_job(self):
        """每日支撑/压力位同步；单实例 + 当日幂等，避免重启后重复执行。"""
        if self._sr_syncing:
            return
        from src.platform.persistence.database import SessionLocal
        from src.platform.persistence.models import AppSettings
        from src.modules.market.price_alert_sr_service import sync_once

        day_key = datetime.now().date().isoformat()
        setting_key = "price_alert_sr_last_sync_day"
        self._sr_syncing = True
        db = None
        try:
            db = SessionLocal()
            last = db.query(AppSettings).filter(AppSettings.key == setting_key).first()
            if last is not None and last.value == day_key:
                logger.debug("[S/R同步] 当日已同步，跳过")
                return
            result = await asyncio.to_thread(sync_once, db)
            db.commit()
            if last is None:
                last = AppSettings(key=setting_key, value=day_key, description="自动 S/R 最近同步日期")
                db.add(last)
            else:
                last.value = day_key
            db.commit()
            logger.info(
                "[S/R 同步] 完成: stocks=%s created=%s updated=%s unchanged=%s errors=%s",
                result.get("stocks"), result.get("created"), result.get("updated"),
                result.get("unchanged"), result.get("errors"),
            )
        except Exception:
            if db is not None:
                db.rollback()
            logger.exception("[价格提醒] S/R 同步失败")
        finally:
            if db is not None:
                db.close()
            self._sr_syncing = False

    async def trigger_sr_sync(self, *, dry_run: bool = False) -> dict:
        """手动触发一次 S/R 同步，忽略当日幂等保护。"""
        from src.modules.market.price_alert_sr_service import sync_once
        from src.platform.persistence.database import SessionLocal

        db = None
        try:
            db = SessionLocal()
            if dry_run:
                try:
                    return sync_once(db, source="manual")
                finally:
                    db.rollback()
            result = await asyncio.to_thread(sync_once, db, source="manual")
            db.commit()
            return result
        finally:
            if db is not None:
                db.close()

    async def trigger_once(self, *, dry_run: bool = False, rule_id: int | None = None) -> dict:
        return await ENGINE.scan_once(
            dry_run=dry_run, only_rule_id=rule_id, bypass_market_hours=True
        )

    def start(self):
        self.scheduler.add_job(
            self._delivery_job, "interval", seconds=10,
            id="price_alert_delivery", replace_existing=True,
            coalesce=True, max_instances=1,
        )
        self.scheduler.add_job(
            self._scan_job,
            "interval",
            seconds=self.interval_seconds,
            jitter=20,  # 抖动错峰,避免与模拟盘扫描每 60s 同刻并发写 SQLite
            id="price_alert_scan",
            replace_existing=True,
            coalesce=True,
            max_instances=1,
        )
        self.scheduler.add_job(
            self._sr_sync_job,
            trigger=parse_cron(SR_SYNC_CRON, timezone=self.timezone),
            id="price_alert_sr_sync",
            name="支撑压力位同步",
            replace_existing=True,
            coalesce=True,
            max_instances=1,
        )
        self.scheduler.start()
        from src.platform.scheduling.scheduler_registry import register
        register("price_alert", self.scheduler)
        logger.info(f"价格提醒调度器已启动，扫描间隔 {self.interval_seconds}s")

    def shutdown(self):
        try:
            self.scheduler.shutdown(wait=False)
        except Exception:
            pass
        logger.info("价格提醒调度器已关闭")
