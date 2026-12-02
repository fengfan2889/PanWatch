from fastapi import APIRouter

from .live_trading import router as live_trading_router

__all__ = ["api_router"]

api_router = APIRouter()
api_router.include_router(live_trading_router)
