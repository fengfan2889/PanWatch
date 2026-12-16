"""腾讯 K 线备用接口回归测试。

fqkline 复权接口在部分环境返回 501，导致自动支撑/压力同步整批失败；
这里锁定「主接口无数据时必须尝试未复权备用接口」的实际取数行为。

Example:
    pytest tests/test_tencent_kline_fallback.py -q
"""

# region imports
import pytest

from marketdata.vendors import kline
from marketdata.types import Bar
# endregion


_DAY_ROWS = [
    ["2026-12-15", "10.00", "10.50", "10.80", "9.90", "12345.0"],
    ["2026-12-16", "10.50", "11.00", "11.20", "10.40", "23456.0"],
]


def _fallback_payload(symbol: str) -> dict[str, object]:
    """构造备用接口的标准响应，避免测试依赖真实网络。"""
    return {"code": 0, "msg": "", "data": {symbol: {"day": _DAY_ROWS}}}


def test_fetch_tencent_kline_raw_uses_backup_when_fqkline_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    """主接口返回 None（HTTP 501）时，应改用备用接口返回真实日 K。"""
    calls: list[str] = []

    def fake_market_get(url: str, **kwargs: object) -> object:
        calls.append(url)
        if url == kline._TENCENT_URL:
            return None
        if url == kline._TENCENT_KLINE_URL:
            assert kwargs["params"] == {"param": "sh601138,day,,,30"}
            return _fallback_payload("sh601138")
        raise AssertionError(f"意外请求了 {url}")

    monkeypatch.setattr(kline, "market_get", fake_market_get)

    bars: list[Bar] = kline.fetch_tencent_kline_raw("sh601138", 30)

    assert calls == [kline._TENCENT_URL, kline._TENCENT_KLINE_URL]
    assert len(bars) == 2
    assert bars[0].date == "2026-12-15"
    assert bars[0].open == 10.0
    assert bars[0].close == 10.5
    assert bars[0].high == 10.8
    assert bars[0].low == 9.9
    assert bars[0].volume == 12345.0
    assert bars[-1].close == 11.0


def test_fetch_tencent_kline_raw_skips_backup_when_fqkline_succeeds(monkeypatch: pytest.MonkeyPatch) -> None:
    """主接口已有复权日 K 时不应额外请求备用接口。"""
    calls: list[str] = []

    def fake_market_get(url: str, **kwargs: object) -> object:
        calls.append(url)
        if url == kline._TENCENT_URL:
            return 'kline_dayqfq={"code":0,"data":{"sh601138":{"qfqday":' + str(_DAY_ROWS).replace("'", '"') + "}}}"
        raise AssertionError(f"主接口成功时不应请求 {url}")

    monkeypatch.setattr(kline, "market_get", fake_market_get)

    bars: list[Bar] = kline.fetch_tencent_kline_raw("sh601138", 30)

    assert calls == [kline._TENCENT_URL]
    assert len(bars) == 2
    assert bars[-1].close == 11.0
