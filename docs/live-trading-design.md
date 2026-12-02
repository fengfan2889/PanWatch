# Live Trading（实操盘）模块设计文档

> **版本**: v1.0  
> **日期**: 2026-11-11  
> **状态**: 评审中  

---

## 1. 背景与目标

### 1.1 问题陈述

PanWatch 当前有三套与"交易"相关但**完全独立**的模块：

| 模块 | 表 | 能做什么 | 不能做什么 |
|---|---|---|---|
| **Portfolio**（`src/modules/portfolio/`） | `accounts` + `positions` + `stocks` | 手动录入真实持仓快照、组合诊断、基准对比、归因分析 | ❌ 无历史流水、无止损止盈监控、无自动扫描 |
| **Paper Trading**（`src/modules/paper_trading/`） | `paper_trading_account` + `paper_trading_positions` + `paper_trading_trades` | 策略信号自动交易、模拟止盈止损、完整流水、绩效分析、Telegram 通知 | ❌ 专为虚拟账户设计，T+1 锁、自动引擎会干预，不适合真实持仓 |
| **Price Alerts**（`src/modules/market/api/price_alerts.py`） | `price_alert_rules` + `price_alert_hits` | 每 60 秒扫描、多条件组合（price/change_pct/volume/turnover）、冷却期、每日触发上限 | ❌ 规则挂在股票上而非持仓上，不知道成本价、不支持移动止损/时间止损、通知不带持仓上下文 |

**核心缺口**：用户录入真实持仓后，没有任何模块会主动"盯盘"并在触发风险规则时推送通知；也没有模块能完整记录真实交易流水并做绩效分析。

### 1.2 设计目标

新建一个独立模块 `live_trading`，**补齐两个能力**：

1. **真实交易流水记账 + 绩效分析**：支持 CSV/Excel/JSON 导入，FIFO 配对生成已平仓流水，复用已有绩效计算逻辑
2. **持仓级监控引擎**：每 60 秒扫描 open 持仓，按用户配置的止损/止盈/移动止损/时间止损规则触发 Telegram 提醒（只提醒，不自动平仓）

### 1.3 设计原则

- **完全隔离**：新建表、新建 API、新建 scheduler，不修改 `paper_trading`、`portfolio`、`price_alerts` 的任何业务代码
- **最大化复用**：行情拉取走现有 `marketdata` 包、通知走现有 `notifications` 模块、绩效计算抄 portfolio 的 benchmark 逻辑
- **最小代码量**：监控引擎从 `paper_trading_engine._check_exits` 搬逻辑改输出（平仓→提醒），不重写

---

## 2. 模块定位

### 2.1 和现有模块的边界

```
PanWatch
├── modules/
│   ├── portfolio/          ← 不动：手动录持仓快照，做组合诊断/归因/基准对比
│   ├── paper_trading/      ← 不动：策略自动交易 + 虚拟账户 + 自动平仓引擎
│   ├── market/price_alerts/ ← 不动：通用价格/量能条件提醒（挂在股票上，非持仓）
│   └── live_trading/       ← 【新增】真实交易流水 + 持仓级监控 + 绩效分析
```

### 2.2 为什么不改造现有模块

| 方案 | 问题 |
|---|---|
| 在 `portfolio` 加监控 | portfolio 的 Position 表没有 stop_loss/target_price 字段，没有流水表，没有 scheduler。要加的东西和 live_trading 一样多，且 portfolio 的 API 语义是"快照"，加监控后语义混乱 |
| 复用 `paper_trading` 表加 `is_real` 字段 | paper_trading_engine 的 `_check_entries`（自动建仓）、`sell_block_reason`（T+1 锁）、`_close_position` 都会干扰真实数据；paper_trading_account 是单账户，不支持多券商。最终要到处加 `if is_real: skip`，代码腐烂 |
| 复用 `price_alert` 加 position FK | price_alert 的 condition_group 是 JSON 自由结构（支持 and/or 组合），改成持仓专用规则后大部分字段用不上；移动止损/时间止损是动态规则，price_alert_engine 不支持 |

**结论**：在现有模块上加东西，等于把三套不同语义的东西揉在一起，维护成本 > 新建模块。

### 2.3 live_trading 和现有模块的协作关系

```
                    ┌─────────────────────────────┐
                    │       live_trading           │
                    │                             │
                    │  持仓监控 engine ──→ Telegram │
                    │       ↑                     │
                    │       │ 每 60s 拉行情         │
                    └───────┼─────────────────────┘
                            │
                    ┌───────┼─────────────────────┐
                    │       ↓                     │
            marketdata 包（行情抓取）      notifications 模块（推送）
            已有，直接 import             已有，直接 enqueue()
```

- **行情**：`from src.platform.marketdata.marketdata_client import md_quote_rows`，和 `price_alert_engine._fetch_quotes_map` 用同一个入口
- **通知**：`from src.modules.notifications.sources import xxx` 或走 price_alert 已有的 `alert_delivery.enqueue` 队列
- **绩效计算**：`portfolio_benchmark.build_portfolio_benchmark()` 接收 holdings 字典，和数据来源无关，可直接调用

---

## 3. 数据模型

### 3.1 ER 图

```
live_trading_account ──1:N──→ live_trading_position ──1:N──→ live_trading_trade
        │                              │
        │                              └──1:N──→ live_trading_alert
        │
        └── (1:N 隐式关联 account_id)
```

### 3.2 表定义

#### `live_trading_account`

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | Integer | PK, autoincrement | |
| name | String | NOT NULL | 账户名，如"华泰证券 主账户" |
| broker | String | NULL | 券商名称 |
| enabled | Boolean | default True | 是否启用监控 |
| initial_capital | Float | default 0 | 初始资金 |
| current_capital | Float | default 0 | 当前现金余额（用户可手动更新） |
| total_pnl | Float | default 0 | 累计已实现盈亏（自动计算） |
| total_trades | Integer | default 0 | 已平仓笔数（自动计算） |
| winning_trades | Integer | default 0 | 盈利笔数（自动计算） |
| peak_capital | Float | default 0 | 资金峰值（自动计算） |
| max_drawdown_pct | Float | default 0 | 最大回撤 %（自动计算） |
| created_at | DateTime | server_default func.now() | |
| updated_at | DateTime | server_default func.now(), onupdate func.now() | |

#### `live_trading_position`

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | Integer | PK, autoincrement | |
| account_id | Integer | FK → live_trading_account.id, CASCADE | 归属账户 |
| stock_symbol | String | NOT NULL | |
| stock_market | String | NOT NULL | CN / HK / US |
| stock_name | String | NULL | |
| quantity | Integer | NOT NULL | |
| entry_price | Float | NOT NULL | 建仓均价 |
| stop_loss | Float | NULL | 止损价（空=不监控） |
| target_price | Float | NULL | 止盈价（空=不监控） |
| trailing_stop_pct | Float | NULL | 移动止损回撤比例，如 0.10=从高点回撤 10%（空=不监控） |
| trailing_trigger_pct | Float | NULL | 移动止损启动浮盈比例，如 0.05=浮盈达 5% 后激活（空=默认 0.05） |
| max_holding_days | Integer | NULL | 最大持有天数（空/0=不监控） |
| highest_price | Float | NULL | 持仓期最高价（监控引擎自动维护） |
| current_price | Float | NULL | 现价（监控引擎刷新） |
| unrealized_pnl | Float | NULL | 浮动盈亏（监控引擎刷新） |
| status | String | NOT NULL, default "open" | open / closed |
| trade_style | String | default "manual" | 交易风格：short / swing / long / value / manual |
| opened_at | DateTime | NULL | 首次建仓时间 |
| closed_at | DateTime | NULL | 全部平仓时间 |
| created_at | DateTime | server_default func.now() | |
| updated_at | DateTime | server_default func.now(), onupdate func.now() | |

**索引**：
- `Index("ix_lt_position_account_status", "account_id", "status")`
- `Index("ix_lt_position_symbol", "stock_market", "stock_symbol")`

#### `live_trading_trade`

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | Integer | PK, autoincrement | |
| account_id | Integer | FK → live_trading_account.id, CASCADE | |
| position_id | Integer | FK → live_trading_position.id, NULL | 关联的持仓（FIFO 配对后主持仓） |
| stock_symbol | String | NOT NULL | |
| stock_market | String | NOT NULL | |
| stock_name | String | NULL | |
| quantity | Integer | NOT NULL | 本次平仓数量 |
| entry_price | Float | NOT NULL | 配对的建仓均价 |
| exit_price | Float | NOT NULL | 平仓成交价 |
| pnl | Float | NOT NULL | 盈亏额 = (exit - entry) * qty - fee |
| pnl_pct | Float | NOT NULL | 盈亏 % |
| fee | Float | default 0 | 手续费 |
| trade_style | String | default "manual" | 交易风格标签 |
| holding_days | Integer | default 0 | 持有自然日 |
| opened_at | DateTime | NULL | 配对的建仓时间 |
| closed_at | DateTime | NULL | 平仓成交时间 |
| source | String | default "imported" | imported / manual / broker_api |
| meta | JSON | default {} | 原始导入行、券商单号等 |
| created_at | DateTime | server_default func.now() | |

#### `live_trading_alert`

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | Integer | PK, autoincrement | |
| account_id | Integer | FK → live_trading_account.id, CASCADE | |
| position_id | Integer | FK → live_trading_position.id, CASCADE | 触发的持仓 |
| alert_type | String | NOT NULL | stop_loss / target_price / trailing_stop / time_stop |
| trigger_value | Float | NOT NULL | 触发时的实际值（价格或天数） |
| threshold_value | Float | NOT NULL | 用户配置的阈值 |
| current_price | Float | NULL | 触发时的现价 |
| acknowledged | Boolean | default False | 是否已读/已处理 |
| notified | Boolean | default False | 通知是否已发送 |
| notified_at | DateTime | NULL | |
| created_at | DateTime | server_default func.now() | |

**索引**：
- `Index("ix_lt_alert_position", "position_id")`
- `Index("ix_lt_alert_account_ack", "account_id", "acknowledged")`
- `UniqueConstraint("position_id", "alert_type", name="uq_lt_alert_position_type")` — 同一持仓同类型提醒不重复生成（除非旧的被 acknowledge）

### 3.3 和 paper_trading 表的字段对比

| 维度 | live_trading_position | paper_trading_position |
|---|---|---|
| 定位 | 真实持仓快照 | 引擎托管的虚拟持仓 |
| stop_loss | 用户配置的价格阈值 | 引擎自动计算（entry * 0.92） |
| target_price | 用户配置 | 引擎自动计算（entry * 1.15） |
| trailing_stop | ✅ 独立字段（回撤% + 启动浮盈%） | ❌ 内嵌在 `_check_exits` 逻辑里 |
| T+1 锁 | ❌ 无（券商管） | ✅ `sell_block_reason()` |
| signal_run_id | ❌ 无（不关联策略） | ✅ FK → strategy signal |
| settlement | ❌ 无 | ✅ `paper_trading_settlement` 表 |

---

## 4. 模块结构

```
src/modules/live_trading/
├── __init__.py                    # 导出 router + scheduler 实例
├── models.py                      # 4 张新表的 SQLAlchemy 模型
├── migrations.py                  # 迁移函数（ALTER TABLE ADD COLUMN）
├── monitor.py                     # 持仓监控引擎（~150 行）
├── importer.py                    # CSV/Excel/JSON 导入 + FIFO 配对（~400 行）
├── service.py                     # 业务逻辑（账户统计、通知发送）（~200 行）
├── perf.py                        # 绩效计算（收益曲线、胜率、归因、基准对比）（~250 行）
└── api/
    ├── __init__.py
    └── live_trading.py           # 所有 FastAPI 端点（~400 行）
```

### 4.1 scheduler 注册模式

参照 `server.py:1543-1579` 的现有模式，新增一个独立的 `LiveTradingScheduler`：

```python
# src/modules/live_trading/__init__.py
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from .monitor import LiveTradingMonitor

class LiveTradingScheduler:
    def __init__(self, timezone=None, interval_seconds=60):
        self.sched = AsyncIOScheduler(timezone=timezone)
        self.interval = interval_seconds

    def start(self):
        self.sched.add_job(
            LiveTradingMonitor().scan_once,
            "interval", seconds=self.interval,
            id="live_trading_monitor",
            coalesce=True, max_instances=1,
        )
        self.sched.start()

    def shutdown(self):
        self.sched.shutdown(wait=False)
```

在 `server.py` 里按现有模式注册：

```python
# 全局变量新增
live_trading_scheduler: LiveTradingScheduler | None = None

# start_all() 里新增
try:
    from src.modules.live_trading import LiveTradingScheduler
    live_trading_scheduler = LiveTradingScheduler(
        timezone=settings.app_timezone,
        interval_seconds=60,
    )
    live_trading_scheduler.start()
except Exception as e:
    logger.error(f"实操盘调度器启动失败: {e}")

# shutdown 里新增
if live_trading_scheduler:
    live_trading_scheduler.shutdown()
```

在 `bootstrap/application.py` 里注册 router：

```python
from src.modules.live_trading.api import live_trading
app.include_router(
    live_trading.router,
    prefix="/api/live-trading",
    tags=["live-trading"],
    dependencies=protected,
)
```

---

## 5. API 设计

所有路由统一挂 `/api/live-trading`，需登录。

### 5.1 账户管理

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/accounts` | 列表 |
| POST | `/accounts` | 新建 |
| GET | `/accounts/{id}` | 详情含汇总统计 |
| PUT | `/accounts/{id}` | 更新 |
| DELETE | `/accounts/{id}` | 级联删持仓/流水/提醒 |

`POST /accounts` 请求体：
```json
{
    "name": "华泰主账户",
    "broker": "华泰证券",
    "initial_capital": 1000000.0,
    "enabled": true
}
```

### 5.2 持仓

| 方法 | 路径 | 查询参数 | 说明 |
|---|---|---|---|
| GET | `/positions` | `account_id`, `status`(open/closed/all), `market`, `limit`, `offset` | 列表 |
| POST | `/positions` | — | 手动新增一条 |
| PUT | `/positions/{id}` | — | 更新数量/成本价/止损止盈等监控配置 |
| DELETE | `/positions/{id}` | — | 删除 |

`POST /positions` 请求体：
```json
{
    "account_id": 1,
    "stock_symbol": "600519",
    "stock_market": "CN",
    "stock_name": "贵州茅台",
    "quantity": 100,
    "entry_price": 1680.0,
    "stop_loss": 1650.0,
    "target_price": 1800.0,
    "trailing_stop_pct": 0.10,
    "trailing_trigger_pct": 0.05,
    "max_holding_days": 30,
    "trade_style": "swing",
    "opened_at": "2026-10-20"
}
```

### 5.3 交易流水

| 方法 | 路径 | 查询参数 | 说明 |
|---|---|---|---|
| GET | `/trades` | `account_id`, `market`, `limit`, `offset` | 分页流水 |
| GET | `/trades/{id}` | — | 单条 |
| DELETE | `/trades/{id}` | — | 删错单 |

### 5.4 导入

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/import` | 文件上传（multipart/form-data），字段：`account_id`, `file`, `mode`(insert/replace) |
| POST | `/import/dry-run` | 同上但不落库，返回解析结果预览 |

支持格式：CSV / Excel (.xlsx) / JSON 数组

导入响应：
```json
{
    "ok": true,
    "imported_trades": 45,
    "opened_positions": 12,
    "closed_positions": 8,
    "errors": [
        {"row": 23, "message": "数量字段格式错误"},
        {"row": 67, "message": "无法识别市场: symbol=000001"}
    ]
}
```

### 5.5 提醒

| 方法 | 路径 | 查询参数 | 说明 |
|---|---|---|---|
| GET | `/alerts` | `account_id`, `acknowledged`, `limit` | 列表 |
| PUT | `/alerts/{id}/acknowledge` | — | 标记已处理 |
| DELETE | `/alerts/{id}` | — | 删除 |

### 5.6 绩效分析

| 方法 | 路径 | 查询参数 | 说明 |
|---|---|---|---|
| GET | `/metrics` | `account_id`, `market` | 收益曲线 + 胜率 + 最大回撤 + 盈亏分布 |
| GET | `/benchmark` | `account_id`, `benchmark`(000300/000016/HSI), `days`(30/60/180) | 组合 vs 基准指数 |
| GET | `/attribution` | `account_id`, `days` | 个股贡献归因 |
| GET | `/calendar` | `account_id`, `start`, `end` | 交易日历热力图 |
| GET | `/holdings-period` | `account_id` | 平均持有天数分布 |
| GET | `/style-analysis` | `account_id` | 按 trade_style 分组的胜率/PnL |

---

## 6. 核心逻辑

### 6.1 监控引擎（`monitor.py`）

```python
class LiveTradingMonitor:
    """持仓级监控：扫描 open 持仓，匹配规则，生成提醒。"""

    RULE_TYPES = ("stop_loss", "target_price", "trailing_stop", "time_stop")

    async def scan_once(self):
        db = SessionLocal()
        try:
            open_positions = db.query(LiveTradingPosition).filter(
                LiveTradingPosition.status == "open"
            ).all()
            if not open_positions:
                return

            # 1. 批量拉行情（按市场分组，一次请求拿一批）
            quotes = await self._fetch_quotes_batch(open_positions)

            new_alerts: list[LiveTradingAlert] = []
            now = datetime.now(timezone.utc)

            for pos in open_positions:
                q = quotes.get((pos.stock_market, pos.stock_symbol))
                current = q.get("current_price") if q else None
                if not current or current <= 0:
                    continue

                # 2. 更新现价 + 浮动盈亏 + 持仓期最高价
                pos.current_price = current
                pos.unrealized_pnl = round((current - pos.entry_price) * pos.quantity, 2)
                if pos.highest_price is None or current > pos.highest_price:
                    pos.highest_price = current

                holding_days = (now - pos.opened_at).days if pos.opened_at else 0

                # 3. 逐规则检查，命中就生成 alert（但不重复生成同类型）
                if pos.stop_loss and current <= pos.stop_loss:
                    if not self._alert_exists(db, pos.id, "stop_loss"):
                        new_alerts.append(self._make_alert(pos, "stop_loss", current, pos.stop_loss))

                if pos.target_price and current >= pos.target_price:
                    if not self._alert_exists(db, pos.id, "target_price"):
                        new_alerts.append(self._make_alert(pos, "target_price", current, pos.target_price))

                if pos.trailing_stop_pct and pos.highest_price and pos.entry_price > 0:
                    trigger_pct = pos.trailing_trigger_pct or 0.05
                    profit_ratio = (pos.highest_price - pos.entry_price) / pos.entry_price
                    if profit_ratio >= trigger_pct:
                        trail_line = pos.highest_price * (1 - pos.trailing_stop_pct)
                        if current <= trail_line:
                            if not self._alert_exists(db, pos.id, "trailing_stop"):
                                new_alerts.append(self._make_alert(pos, "trailing_stop", current, trail_line))

                if pos.max_holding_days and holding_days >= pos.max_holding_days:
                    if not self._alert_exists(db, pos.id, "time_stop"):
                        new_alerts.append(self._make_alert(pos, "time_stop", float(holding_days), float(pos.max_holding_days)))

            # 4. 落库 alerts + 发通知 + 持仓现价更新
            if new_alerts:
                db.add_all(new_alerts)
                db.commit()
                for alert in new_alerts:
                    await self._send_notification(db, alert)
            else:
                db.commit()  # 只更新持仓的 current_price/unrealized_pnl
        finally:
            db.close()
```

### 6.2 导入器（`importer.py`）

```python
class TradeImporter:
    """券商交易流水导入器：解析 + 配对 + 落库。"""

    # 券商列名映射（可扩展）
    BROKER_COLUMN_MAP = {
        "default": {
            "trade_date": ["成交日期", "交易日期", "trade_date", "date"],
            "symbol":     ["证券代码", "股票代码", "symbol", "code"],
            "name":       ["证券名称", "股票名称", "name"],
            "side":       ["买卖标志", "交易方向", "side"],
            "quantity":   ["成交数量", "数量", "quantity", "qty"],
            "price":      ["成交价格", "成交价", "price"],
            "fee":        ["手续费", "fee", "commission"],
            "trade_style": ["交易风格", "style", "trade_style"],
        },
    }

    def import_file(self, account_id, file_bytes, filename, mode="insert"):
        # 1. 按扩展名选解析器（csv / openpyxl / json.loads）
        rows = self._parse(file_bytes, filename)
        # 2. 标准化字段（用 BROKER_COLUMN_MAP 匹配列名）
        normalized = [self._normalize(row) for row in rows]
        # 3. 按 (market, symbol) 分组
        groups = self._group_by_symbol(normalized)
        # 4. FIFO 配对 buy/sell
        new_positions, new_trades, errors = self._fifo_match(groups, account_id)
        # 5. 落库
        if mode == "replace":
            self._clear_account_data(account_id)
        db.add_all(new_positions)
        db.add_all(new_trades)
        # 6. 回填 account 统计
        recalc_account_stats(account_id)
        db.commit()
        return ImportResult(
            imported_trades=len(new_trades),
            opened_positions=sum(1 for p in new_positions if p.status == "open"),
            closed_positions=sum(1 for p in new_positions if p.status == "closed"),
            errors=errors,
        )

    def _fifo_match(self, groups, account_id):
        """每组内按日期排序，FIFO 配对 buy 和 sell。"""
        all_positions, all_trades, errors = [], [], []
        for (market, symbol), trades in groups.items():
            trades.sort(key=lambda t: t["trade_date"])
            open_buys = []  # [{trade_date, price, remaining_qty}]
            for t in trades:
                if t["side"] == "buy":
                    open_buys.append({
                        "trade_date": t["trade_date"],
                        "price": t["price"],
                        "remaining_qty": t["quantity"],
                        "fee_share": t.get("fee", 0) / max(t["quantity"], 1),
                    })
                else:  # sell
                    sell_qty = t["quantity"]
                    matched_entry_prices = []  # [(qty, avg_entry_price)]
                    total_cost = 0
                    total_fee = t.get("fee", 0)
                    while sell_qty > 0 and open_buys:
                        oldest = open_buys[0]
                        matched = min(sell_qty, oldest["remaining_qty"])
                        total_cost += oldest["price"] * matched
                        total_fee += oldest["fee_share"] * matched
                        matched_entry_prices.append((matched, oldest["price"]))
                        oldest["remaining_qty"] -= matched
                        sell_qty -= matched
                        if oldest["remaining_qty"] <= 0:
                            open_buys.pop(0)
                    if sell_qty > 0:
                        errors.append(f"{symbol}: 卖出数量({t['quantity']})超过可配对买入，剩余 {sell_qty} 股无法配对")
                        continue
                    avg_entry = total_cost / t["quantity"]
                    pnl = round((t["price"] - avg_entry) * t["quantity"] - total_fee, 2)
                    holding_days = (t["trade_date"] - matched_entry_prices[0][0]).days  # 简化：用第一笔 buy 的日期
                    all_trades.append(LiveTradingTrade(
                        account_id=account_id,
                        stock_symbol=symbol,
                        stock_market=market,
                        stock_name=t.get("name", ""),
                        quantity=t["quantity"],
                        entry_price=round(avg_entry, 3),
                        exit_price=t["price"],
                        pnl=pnl,
                        pnl_pct=round((t["price"] - avg_entry) / avg_entry * 100, 2) if avg_entry else 0,
                        fee=round(total_fee, 2),
                        trade_style=t.get("trade_style", "manual"),
                        holding_days=holding_days,
                        opened_at=matched_entry_prices[0]["trade_date"],
                        closed_at=t["trade_date"],
                        source="imported",
                        meta=t,
                    ))
            # 剩下未配对的 buys → open positions
            for b in open_buys:
                all_positions.append(LiveTradingPosition(
                    account_id=account_id,
                    stock_symbol=symbol,
                    stock_market=market,
                    entry_price=round(b["price"], 3),
                    quantity=b["remaining_qty"],
                    status="open",
                    trade_style="manual",
                    opened_at=b["trade_date"],
                ))
        return all_positions, all_trades, errors
```

### 6.3 账户统计自动回填

每次导入、手动修改持仓、监控引擎刷新时，都调用：

```python
def recalc_account_stats(account_id: int):
    account = db.get(LiveTradingAccount, account_id)
    if not account:
        return
    trades = db.query(LiveTradingTrade).filter_by(account_id=account_id).all()
    account.total_trades = len(trades)
    account.winning_trades = sum(1 for t in trades if t.pnl > 0)
    account.total_pnl = round(sum(t.pnl for t in trades), 2)
    account.peak_capital = ...  # 按日聚合权益曲线取 max
    account.max_drawdown_pct = ...  # peak → trough 最大回撤
    db.commit()
```

---

## 7. 代码复用清单

| 能力 | 来源 | 复用方式 | 位置 |
|---|---|---|---|
| 行情批量拉取 | `price_alert_engine._fetch_quotes_map` | 直接搬（改一下返回结构） | `monitor.py` |
| 汇率换算（HKD→CNY, USD→CNY） | `portfolio/api/accounts.py` 的 `get_hkd_cny_rate` | `from src.modules.portfolio.api.accounts import get_hkd_cny_rate` | `perf.py` |
| 收益曲线 | `portfolio_benchmark.build_portfolio_equity_curve` | 接收 holdings 字典，和来源无关 | `perf.py` |
| 基准对比 | `portfolio_benchmark.build_portfolio_benchmark` | 同上 | `perf.py` |
| 归因分析 | `portfolio_benchmark.build_attribution` | 同上 | `perf.py` |
| 组合诊断 | `portfolio_diagnostics.diagnose_positions` | 同上 | 可选 |
| 通知推送 | `notifications.sources` / Telegram bot | 直接调用 send_message | `service.py` |
| 价格/量能行情字段 | `marketdata` 包的 quote_rows | `from src.platform.marketdata.marketdata_client import md_quote_rows` | `monitor.py` |
| 数据库 Session | `database.SessionLocal` | 和所有现有模块一样 | 全部文件 |
| 调度器基类 | `apscheduler.AsyncIOScheduler` | 和 `PriceAlertScheduler` / `PaperTradingScheduler` 同模式 | `__init__.py` |

---

## 8. 依赖新增

`requirements-runtime.txt` 末尾新增：

```
pandas>=2.0
openpyxl>=3.1
```

> 说明：pandas 用于 CSV/Excel 解析（比 csv 模块处理多编码、多分隔符更鲁棒），openpyxl 是 pandas 读 xlsx 的后端。如果不想加 pandas，可以只用 csv 模块 + openpyxl，但处理券商导出文件的兼容性会差一些。

---

## 9. 实施计划

### 阶段 0：准备（0.5 天）

- [ ] 确认现有 migration 框架的工作模式（找一个已有的 `_migrate_xxx` 函数抄结构）
- [ ] 确认 `notifications.sources` 里 Telegram 推送的调用方式
- [ ] 确认 `price_alert_engine._fetch_quotes_map` 的返回结构，能不能直接 import

### 阶段 1：数据层（1 天）

- [ ] `models.py`：新增 4 张表
- [ ] `migrations.py`：新增迁移函数
- [ ] 本地启动 server，确认迁移自动执行，`sqlite3 .schema live_trading_account` 验证

### 阶段 2：CRUD + 调度器注册（1 天）

- [ ] `api/live_trading.py`：账户/持仓/流水/提醒的增删改查端点
- [ ] `service.py`：recalc_account_stats
- [ ] `bootstrap/application.py`：router 注册（+2 行）
- [ ] `server.py`：scheduler 全局变量 + start + shutdown（+15 行）
- [ ] 用 curl 手动 POST 一条持仓，GET 验证

### 阶段 3：监控引擎（1 天）

- [ ] `monitor.py`：scan_once 核心逻辑 + Telegram 通知
- [ ] 手动往 DB 插一条 `stop_loss=1650` 的持仓，现价拉到 1640，等 60 秒看是否生成 alert + 收到 Telegram 消息

### 阶段 4：导入器（1.5 天）

- [ ] `importer.py`：CSV 解析 + Dry-Run + FIFO 配对 + 落库 + account 统计回填
- [ ] `/import` 和 `/import/dry-run` 端点
- [ ] 用一份真实券商 CSV（华泰/富途）跑通

### 阶段 5：绩效分析（1 天）

- [ ] `perf.py`：收益曲线、胜率、归因、基准对比、交易日历
- [ ] `/metrics` `/benchmark` `/attribution` `/calendar` `/holdings-period` `/style-analysis` 端点
- [ ] 用导入的数据验证数值正确性（手动算对比）

### 合计：约 6 天

---

## 10. 风险与待定项

### 风险

| # | 风险 | 缓解 |
|---|---|---|
| 1 | 券商 CSV 格式差异大 | 先支持华泰/富途两种主流格式，加 `BROKER_COLUMN_MAP` 配置，后续逐步扩 |
| 2 | `marketdata` 包行情拉取对海外市场（YFinance）可能偶发超时 | 监控引擎里单只股票拉不到就跳过，不阻塞整个批次；current_price 保持上次值 |
| 3 | 港股/美股汇率换算时效性 | 复用 portfolio 已有的 CNY/HKD/USD 日中间价缓存，监控引擎用缓存值即可（不需要实时） |
| 4 | 大账户（上百条流水）导入性能 | FIFO 配对是 O(n)，百级流水没问题；如果上千条考虑分批 commit |

### 待定项（MVP 不做，后续迭代）

| 事项 | 原因 |
|---|---|
| 前端导入页面 | MVP 先用 curl/Postman 跑通后端逻辑 |
| 券商 API 自动拉取 | 依赖 easytrader / xtquant / futu-api，各家接口差异大，先手动 CSV |
| AI 组合体检（live_trading 版） | portfolio 已有 AI review，改数据源即可复用，优先级低 |
| 实时资金曲线推送（WebSocket） | 现有模块都是 REST 轮询，WebSocket 是架构升级 |
| 移动端适配 | 前端已有响应式布局，不需要后端做额外 |

---

## 11. 文件改动汇总

| 操作 | 文件 | 预估行数 | 说明 |
|---|---|---|---|
| **新建** | `src/modules/live_trading/__init__.py` | ~30 | scheduler 类 + router 导出 |
| **新建** | `src/modules/live_trading/models.py` | ~120 | 4 张表 |
| **新建** | `src/modules/live_trading/migrations.py` | ~60 | 迁移函数 |
| **新建** | `src/modules/live_trading/monitor.py` | ~200 | 监控引擎 |
| **新建** | `src/modules/live_trading/importer.py` | ~500 | 导入 + FIFO |
| **新建** | `src/modules/live_trading/service.py` | ~200 | 业务逻辑 |
| **新建** | `src/modules/live_trading/perf.py` | ~350 | 绩效计算 |
| **新建** | `src/modules/live_trading/api/__init__.py` | ~5 | router 导出 |
| **新建** | `src/modules/live_trading/api/live_trading.py` | ~500 | 所有端点 |
| **修改** | `src/bootstrap/application.py` | +3 | 加 1 行 router import + 1 行 include_router |
| **修改** | `server.py` | +15 | 加 scheduler 全局变量 + start + shutdown |
| **修改** | `requirements-runtime.txt` | +2 | 加 pandas + openpyxl |
| **合计** | | **~1985** | |

> 零修改现有模块的业务逻辑（除了 application.py 加路由注册、server.py 加 scheduler 注册、requirements 加 2 行依赖——这些是"接线"性质）

---

## 12. 附录：和现有模块 API 对照表

| 能力 | portfolio 现有端点 | paper_trading 现有端点 | live_trading 新增端点 |
|---|---|---|---|
| 账户 CRUD | `GET /api/accounts` | `GET /api/paper-trading/account`（单账户） | `GET /api/live-trading/accounts`（多账户） |
| 持仓列表 | `GET /api/accounts/{id}/positions` | `GET /api/paper-trading/positions` | `GET /api/live-trading/positions` |
| 历史流水 | ❌ 无 | `GET /api/paper-trading/trades` | `GET /api/live-trading/trades` |
| 止损止盈监控 | ❌ 无 | ✅ 引擎自动平仓 | ✅ 只提醒（不自动平仓） |
| 移动止损 | ❌ 无 | ✅ `_check_exits` 内嵌 | ✅ 独立字段配置 |
| 时间止损 | ❌ 无 | ✅ `time_stop` 退出原因 | ✅ 独立字段配置 |
| 绩效分析 | 部分（benchmark/attribution） | `GET /api/paper-trading/metrics` | `GET /api/live-trading/metrics` 系列 |
| 导入 | ❌ 无 | ❌ 无（只有策略信号自动生成） | ✅ CSV/Excel/JSON |
| Telegram 通知 | ❌ 无 | ✅ `paper_trading_notifier` | ✅ 复用 notifications 模块 |
| T+1 约束 | ❌ 无 | ✅ 引擎强制 | ❌ 无（券商管） |

---

## 13. 前端设计

### 13.1 技术栈与代码风格

直接沿用项目现有技术栈，**不引入任何新依赖**：

| 层 | 项目现有 | live_trading 复用 |
|---|---|---|
| React | 18.3 + react-router-dom v6 | ✅ |
| UI 组件 | Radix UI + shadcn 风格的 `@panwatch/base-ui`（Dialog/Switch/Button/Tabs/Toast/ConfirmDialog） | ✅ 全套复用 |
| 图标 | `lucide-react` | ✅ |
| 样式 | TailwindCSS | ✅ |
| 国际化 | `react-i18next` + `src/i18n/locales/{zh-CN,en-US}/navigation.ts` | ✅ 新增 label key |
| API 调用 | 页面内直接 `fetch('/api/xxx')`（无 axios，无独立 api client 包） | ✅ |
| 图表 | `html-to-image`（PaperTradingPage 的 EquityChart 用纯 div 画，无 Chart.js/ECharts） | ✅ |

### 13.2 页面结构

参照 `PaperTradingPage`（807 行，4 个 tab）的模式，新建一个单文件页面组件 `LiveTradingPage.tsx`，内部用 Radix Tabs 切换 5 个区域：

```
/live-trading
├── 账户切换器（顶部下拉，多账户）
├── Tab 1: 概览（账户资金曲线 + 统计卡片 + 今日提醒）
├── Tab 2: 持仓（open 持仓列表 + 止损止盈配置入口）
├── Tab 3: 流水（已平仓历史 + 分页）
├── Tab 4: 绩效（收益曲线 + 胜率 + 归因 + 基准对比）
└── Tab 5: 导入（文件上传 + Dry-Run 预览 + 导入确认）
```

### 13.3 导航注册

**修改 `frontend/src/App.tsx`**（+2 行）：

```tsx
import LiveTradingPage from './pages/LiveTradingPage'

// navItems 数组里新增一项（建议放在 PaperTrading 后面）
{ to: '/live-trading', icon: Wallet, labelKey: 'liveTrading' },

// Routes 里新增
<Route path="/live-trading" element={<LiveTradingPage />} />
```

选一个 lucide 图标：`Wallet`（钱包）或 `LineChart` 或 `Building2`。

### 13.4 国际化 key

**修改两个文件**（各 +5 行）：

`frontend/src/i18n/locales/zh-CN/navigation.ts`：
```ts
liveTrading: '实操盘',
liveTradingDesc: '真实交易记账与持仓监控',
```

`frontend/src/i18n/locales/en-US/navigation.ts`：
```ts
liveTrading: 'Live Trading',
liveTradingDesc: 'Real trade log & position monitoring',
```

页面内部的 i18n key 按现有 `PaperTradingPage` 模式，继续往 `biz-ui.ts` 里加。

### 13.5 各 Tab 详情

#### Tab 1: 概览

| 区块 | 数据来源 API | 现有参考 |
|---|---|---|
| 账户统计卡片（总资产 / 已实现盈亏 / 胜率 / 最大回撤） | `GET /api/live-trading/accounts/{id}` | PaperTradingPage 顶部的 4 个 stat card |
| 资金曲线（权益曲线） | `GET /api/live-trading/metrics` → `equity_curve` 字段 | PaperTradingPage 里的 `EquityChart` 组件（纯 div 画折线） |
| 今日未处理提醒 | `GET /api/live-trading/alerts?acknowledged=false` | PriceAlertsPage 的 hit 列表样式 |

#### Tab 2: 持仓

| 区块 | 数据来源 API | 交互 |
|---|---|---|
| open 持仓表格（代码/名称/数量/成本价/现价/浮盈浮亏/止损价/止盈价/最高持有天数） | `GET /api/live-trading/positions?status=open` | 每行有一个"编辑监控"按钮 → Dialog |
| 编辑监控 Dialog | `PUT /api/live-trading/positions/{id}` | 表单：stop_loss / target_price / trailing_stop_pct / trailing_trigger_pct / max_holding_days / trade_style |
| 手动新增持仓 Dialog | `POST /api/live-trading/positions` | 从 `components/portfolio/PositionDialog.tsx` 改（已有类似组件） |
| closed 持仓列表（可折叠） | `GET /api/live-trading/positions?status=closed` | 只读 |

#### Tab 3: 流水

| 区块 | 数据来源 API |
|---|---|
| 已平仓流水表格（代码/买卖价/数量/盈亏/持有天数/交易风格/平仓时间） | `GET /api/live-trading/trades?account_id=&limit=&offset=` |
| 分页控件 | 手动实现（PaperTradingPage 的流水 tab 用了简单分页） |
| 删除单条 | `DELETE /api/live-trading/trades/{id}`（带 confirm dialog） |

#### Tab 4: 绩效

| 区块 | 数据来源 API | 现有参考 |
|---|---|---|
| 收益曲线（和概览 tab 同一张图但更大） | `GET /api/live-trading/metrics` | EquityChart |
| 盈亏分布直方图 | `GET /api/live-trading/metrics` → `pnl_distribution` 字段 | 无直接参考，需新建（纯 div 条形图） |
| 按交易风格分组的胜率/PnL | `GET /api/live-trading/style-analysis` | 无直接参考，简单表格 |
| 组合 vs 基准指数（沪深300） | `GET /api/live-trading/benchmark` | Dashboard 里的 BenchChart |
| 个股归因 | `GET /api/live-trading/attribution` | 复用 portfolio 已有组件 |
| 交易日历热力图 | `GET /api/live-trading/calendar` | Dashboard 里的 MarketCalendarStatus |
| 平均持有天数分布 | `GET /api/live-trading/holdings-period` | 无直接参考 |

#### Tab 5: 导入

| 区块 | 数据来源 API | 交互 |
|---|---|---|
| 文件上传区（支持 CSV / xlsx / JSON） | `POST /api/live-trading/import/dry-run` | 选文件 → 点击"预览" → 后端解析返回 |
| 预览表格（标准化后的前 20 行 + 解析错误） | 同上返回 | 展示列：原始行号 / 日期 / 代码 / 方向 / 数量 / 价格 / 手续费 |
| 账户选择 + 模式选择（insert / replace） | — | Radio 或 Select |
| 确认导入按钮 | `POST /api/live-trading/import` | 带 confirm dialog（replace 模式特别提示会清空旧数据） |
| 导入结果（成功笔数 / 错误列表） | 同上返回 | Toast 通知 + 错误详情可折叠 |

### 13.6 实时提醒推送

现有项目有两种实时机制：

| 机制 | 现有用途 | live_trading 怎么用 |
|---|---|---|
| WebSocket | Assistant 对话流式输出 | 太重，live_trading 不需要 |
| `setInterval` 定时轮询 | PaperTradingPage 的持仓现价每 N 秒刷新 | ✅ 复用这个模式，每 30 秒 poll `GET /api/live-trading/alerts?acknowledged=false` |

`hooks/useQuoteRefresh.ts` 已经封装好了 quote 轮询逻辑，可以照着写一个 `useLiveTradingAlertsPolling`。

### 13.7 前端文件改动汇总

| 操作 | 文件 | 预估行数 | 说明 |
|---|---|---|---|
| **新建** | `src/pages/LiveTradingPage.tsx` | ~1200 | 主页面（5 个 tab，参考 PaperTradingPage） |
| **新建** | `src/components/live-trading/PositionMonitorDialog.tsx` | ~250 | 编辑持仓监控配置的 Dialog |
| **新建** | `src/components/live-trading/ImportDialog.tsx` | ~300 | 文件上传 + 预览 + 确认 |
| **新建** | `src/components/live-trading/AccountSelect.tsx` | ~80 | 多账户下拉切换器 |
| **新建** | `src/components/live-trading/types.ts` | ~60 | 前端类型定义（Account/Position/Trade/Alert/Metrics） |
| **新建** | `src/components/live-trading/PnlDistribution.tsx` | ~120 | 盈亏分布直方图（纯 div） |
| **修改** | `src/App.tsx` | +3 | import Page + navItems + Route |
| **修改** | `src/i18n/locales/zh-CN/navigation.ts` | +2 | liveTrading label |
| **修改** | `src/i18n/locales/en-US/navigation.ts` | +2 | liveTrading label |
| **修改** | `src/i18n/locales/zh-CN/biz-ui.ts` | +30 | 页面内部文案 |
| **修改** | `src/i18n/locales/en-US/biz-ui.ts` | +30 | 页面内部文案 |
| **合计** | | **~2074** | |

### 13.8 前端实施阶段

| 阶段 | 内容 | 依赖后端阶段 | 工作量 |
|---|---|---|---|
| **F0** | 导航注册 + i18n key | 无 | 0.5 天 |
| **F1** | Account 切换器 + 概览 tab（账户统计 + 资金曲线） | 后端阶段 2（CRUD） | 1 天 |
| **F2** | 持仓 tab（列表 + 编辑监控 + 手动新增） | 后端阶段 2 + 3（监控引擎） | 1.5 天 |
| **F3** | 流水 tab + 分页 | 后端阶段 2 | 0.5 天 |
| **F4** | 导入 tab（上传 + Dry-Run + 确认导入） | 后端阶段 4（导入器） | 1 天 |
| **F5** | 绩效 tab（收益曲线 + 盈亏分布 + 归因 + 基准 + 日历 + 风格分组） | 后端阶段 5（绩效分析） | 1.5 天 |
| **F6** | 实时提醒轮询 + 通知气泡 | 后端阶段 3 | 0.5 天 |
| **合计** | | | **~6.5 天** |

> 可以和后端并行开发：后端每阶段落一个 API，前端就跟着接。不需要等后端全部完成。

### 13.9 前端风险

| # | 风险 | 缓解 |
|---|---|---|
| 1 | 绩效图表（盈亏分布、交易日历热力图）需用纯 div 实现（项目无 Chart.js/ECharts） | PaperTradingPage 的 EquityChart 已经有先例，纯 div + tailwind 画折线/柱状/热力图可行，但美观度有限。如果实在需要专业图表，加一个 ECharts（~1MB gzip） |
| 2 | 导入预览表格行数多时性能 | 后端 `/import/dry-run` 只返回前 20 行 + 总数，前端不渲染全部 |
| 3 | 移动端（375px 宽度）5 个 tab 横向排不下 | 现有项目 PaperTrading 也是多 tab 布局，可能已有 overflow-x 处理；真放不下就把 导入 tab 移到一个独立按钮触发的 Dialog 里 |