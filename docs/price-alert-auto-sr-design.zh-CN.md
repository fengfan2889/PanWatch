# 价格提醒自动跟随支撑/压力位 — 设计说明

状态：已确认（2026-12-16），进入实现
版本：1.0
日期：2026-12-16

## 0. 已确认决策

1. 周期：**20 日中期**（详情页 `support`/`resistance` 口径）。
2. 规则创建：**自动批量生成**——每日任务为每只自选股生成支撑+压力两条自动规则；用户删除后写入 optout，不再重建。
3. 日志：需要前端「同步日志」面板，可查看 old/new 值。
4. 执行时间：**开盘前 09:15（App 时区）**；若支撑/压力位相对上次变化 **超过 1%**，额外发一条页面通知汇总所有变化。

## 1. 目标

在现有「价格提醒」能力之上增加一种**自动跟随支撑/压力位**的规则模式：

1. 规则不再填固定价格，而是绑定「支撑位」或「压力位」；
2. 每天自动重算自选股的支撑/压力位（与股票详情页展示的口径一致）；
3. 当支撑/压力位发生变化时，自动更新规则中的触发价，并记录变更日志；
4. 现价跌破支撑位或突破压力位时触发提醒（不使用 ±1% 区间）；
5. 手动填写的固定价格规则保持原样，不受影响。

## 2. 关键口径（需确认）

| 项目 | 采用值 | 依据 |
| --- | --- | --- |
| 支撑/压力来源 | `KlineCollector.get_kline_summary()` 的 `support` / `resistance` | 详情页 `kline-summary-dialog.tsx` 展示的正是这两个字段 |
| 周期 | **20 日（中期）** | 后端 `support = support_m`、`resistance = resistance_m`，即最近 20 根日 K 的最低/最高价 |
| 触发方向 | 压力位：`价格 > 压力位`；支撑位：`价格 < 支撑位` | 用户 2026-12-16 确认「压力位大于，支撑位小于」，不使用区间 |
| 条件实现 | 现有 `price` + `>` / `<` 条件 | 引擎与表单已支持，无需新增条件类型 |
| 股票范围 | 自选股（即 `stocks` 表内股票）中有自动 S/R 规则的那些 | 用户确认「自选股」 |

> 若你希望跟的是 5 日短期或 60 日长期，需要改成 `support_s/resistance_s` 或 `support_l/resistance_l`，请在确认时说明。

## 3. 数据模型改动

### 3.1 `price_alert_rules` 新增列（迁移 v144）

| 列 | 类型 | 默认 | 用途 |
| --- | --- | --- | --- |
| `sr_auto_kind` | TEXT | `''` | `''`=手动；`support`/`resistance`=自动跟随 |
| `sr_band_pct` | FLOAT | `1.0` | 旧区间字段，保留兼容；方向触发不再使用，新建/更新规则写 `0.0` |
| `sr_last_value` | FLOAT | NULL | 上次应用的支撑/压力价位，用于变更检测 |
| `sr_last_sync_at` | DATETIME | NULL | 上次同步时间 |

### 3.2 新表 `price_alert_sr_sync_logs`

记录每次每日同步的结果，供审计与 UI 展示：

`id`, `rule_id`, `stock_id`, `sync_at`, `kind`(`support`/`resistance`), `old_value`, `new_value`, `old_lower`, `old_upper`, `new_lower`, `new_upper`, `trigger`(`daily`/`manual`), `status`(`updated`/`unchanged`/`failed`), `message`。

### 3.3 边界处理

- 触发价位按两位小数取整后写入，避免浮点抖动导致误判「已变化」；
- 同步只改 `condition_group` 与 S/R 字段，**不重置** `trigger_count_today` / `trigger_date` / 冷却时间，防止每日刷新绕过每日触发上限；
- K 线不足或取数失败时写 `failed` 日志并保留原阈值，不写入空值。

## 4. 调度与接口

### 4.1 每日任务

在 `PriceAlertScheduler` 内新增一个 cron 任务：

- 每天 **09:15（App 时区）**，先判断交易日后执行；
- 加「每个自然日只跑一次」的幂等保护，避免服务重启重复执行；
- 处理范围：所有自选股（`stocks` 表），每只生成/维护 `support`、`resistance` 两条自动规则；用户删除过的股票+方向写入 optout 表，不再重建；
- 流程：取 K 线摘要 → 取 `support`/`resistance` → 对比 `sr_last_value` → 变化则更新规则 + 写日志；
- 变化幅度 `abs(new-old)/old > 1%` 的条目汇总成一条页面通知（经通知服务 in_app 渠道）。

### 4.2 API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/price-alerts/sr/preview?stock_id=` | 预览该股当前 S/R 与触发方向（供展示） |
| `POST` | `/price-alerts/sr/sync` | 手动触发一次同步（支持 `dry_run`） |
| `GET` | `/price-alerts/sr/logs?limit=` | 查询同步日志 |

现有 `POST/GET /price-alerts` 的响应返回 `sr_kind`、`sr_last_value`、`sr_last_sync_at`；`sr_band_pct` 仅作旧字段兼容返回，不再参与触发判断。

### 4.3 规则创建方式（已确认：方案 B）

每日任务自动为每只自选股创建支撑+压力两条规则（首次运行时），之后维护；用户删除后写 optout，不再重建。
价格提醒表单不增加「跟随」选项；自动规则在页面上只读展示与删除/启停。

删除行为：用户手动删除一条自动规则时，记录 `(stock_id, sr_kind)` 到 optout 表；后续同步跳过该组合。
若用户重新手动创建普通价格提醒，不受影响。

## 5. 前端改动

- `price-alert-form-dialog.tsx`：新增「自动跟随」选择（无 / 支撑位 / 压力位），选择后用预览接口填充区间并锁定价格输入；
- `PriceAlerts.tsx`：规则卡片显示「跟随支撑/压力」标记与最近同步值；新增「同步日志」面板调用 `/sr/logs`；
- i18n：`configuration` / `bizUi` 中英文补充相关文案；
- 不改动 K 线评分与详情页展示逻辑。

## 6. 影响范围

- 后端：`models.py`、`migrations.py`(v144)、`price_alert_service.py`、`price_alert_engine.py`（仅同步入口，评估逻辑不变）、`price_alert_scheduler.py`、新增 `price_alert_sr_service.py`、`api/price_alerts.py`；
- 前端：上述 2 个组件 + i18n；
- 测试：S/R 区间计算与变更检测单测、服务层校验、同步任务幂等与失败保留、API 路由测试；
- 不涉及：通知渠道、投递队列、Agent 调度、模拟盘。

## 7. 验收口径

1. 新建「跟随支撑位」规则 → 条件为 `价格 < 支撑位`；新建「跟随压力位」规则 → 条件为 `价格 > 压力位`，详情页 S/R 值与之一致；
2. 手动触发同步，S/R 未变 → 状态 `unchanged`，规则值不变；
3. 用 mock K 线让 S/R 变化 → 规则阈值更新为新值，日志写入 old/new；
4. 现价跌破支撑/突破压力 → 引擎正常触发提醒（沿用现有去重/冷却/每日上限）；
5. 固定价格规则在同步前后完全一致；
6. K 线取数失败 → 规则值保持，日志 `failed`，无异常抛出；
7. 每日任务同一天重复触发只生效一次；
8. 相关 pytest 与前端 tsc/build 通过。

## 8. 风险与缓解

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 20 日极值频繁滚动 | 新低/新高会让 S/R 每天小幅变化，提醒区间跟着漂移 | 只在两位小数口径下真的变化才更新；沿用冷却与每日上限 |
| 触发价漂移 | 20 日极值滚动会改变支撑/压力位 | 按两位小数取整；沿用冷却与每日上限，避免频繁打扰 |
| 多市场时区差异 | 单一每日执行时间未必覆盖所有市场收盘 | K 线摘要带 `asof`，同步基于最新可用日线；执行时间可配置 |
| 批量改造成本 | 自动为所有自选股建规则会产生大量通知 | 默认方案 A，不批量建规则；如选 B/C 需设置默认渠道与上限 |
| 数据库迁移 | 新增列与表 | 迁移 v144，`ALTER TABLE` + `CREATE TABLE IF NOT EXISTS`，幂等 |

## 9. 实施顺序

1. 递增版本号（`scripts/release.py bump --kind patch --no-auto-entry`）；
2. 后端：模型/迁移 → 服务层 → 调度器 → API → 通知；
3. 前端：规则标记 + 同步日志面板 + i18n；
4. 快速回归：后端 pytest + 前端 tsc/build；
5. 本地验收并交付（不提交、不推送，除非明确要求）。
