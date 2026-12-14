# 个股与指数复盘（招商证券数据）设计文档 · API 与前端衔接

> **版本**: v0.7　**日期**: 2026-12-14
> **本文件在整套设计中的位置**：第 6 份（共 8 份），HTTP 接口、前端摘要与现有结构衔接
> **上游**：[索引与总览](stock-review-design.md)（D10、D11、D18、D24）、[数据模型](stock-review-design-01-data-model.md)（响应字段来源）、[策略引擎](stock-review-design-04-strategy.md)（结果字段与写入语义）
> **下游**：[前端规格](stock-review-frontend-spec.md)（页面级实现细节）、[测试与验收](stock-review-design-06-test-acceptance.md)
> **v0.7 变更**：① 新增 4 个同步接口——`POST /review/sync/preflight`（新鲜度校验 + 待下载清单）、`POST /review/sync/tasks`（创建同步任务，`trigger=manual|agent|schedule`）、`GET /review/sync/tasks/{id}`（状态机与进度）、`GET /review/sync/tasks`（任务历史），口径见 [上传自动化设计](stock-review-upload-automation-design.md) §3/§7；② 新增 `GET /review/stocks/{stockKey}/strategies/{strategyCode}/score-log`，**仅 `score_total`**，返回分值构成明细；③ `summary` 每行增 `strategyReturns`（7 策略各自默认档位的区间收益），供列表 6 个策略列一次带出，禁止前端为此发 N 个请求；④ `markets` 改为**多值**（默认 `sh,sz,cyb`）、新增 `sort=strategy:{code}`；⑤ `recompute.resultCount` 与示例自洽约束里的 `strategyCount` 改为 **7**（含总分策略），示例计数随之重算。前四项均为**新增**，不改既有响应字段语义。
> **v0.5 变更**：曲线改为读日结果表，曲线点的日期字段统一为 `tradeDate`（与交易明细一致）；策略详情支持 `start` / `end` 切片；新增策略详情响应示例。同版命名统一为 stock 口径：`stockKey` / `stockCode` / `stockType`、`failedStockKeys`、`scope=stock`、摘要计数 `totalCount`（对照见 [数据模型](stock-review-design-01-data-model.md) §4.1.1）。
> **v0.6 变更**（按 2026-12-11 评审修订）：① 示例全部改自洽并取自真实运行值（`volume` 改为股、`stockReturnPct` 符号统一、preview 计数与 `files[]` 对齐，M8/S2）；② `best` 补 `displayName`，档位改为各策略默认档（S7/M9）；③ `dataQuality` 统一为**五态**，补 `insufficient`（M7）；④ 明确 `board` / `q` 在内存过滤后分页，标的集合按 `bars/ ∪ _archive/`（M2/M3）；⑤ 绩效下沉 `platform/analytics`，架构边界测试改为真拦截（M5）。
> **交叉引用约定**：章节号沿用原设计文档编号（如 `4.6.11`）；指向其他文件时写成「[文件名](链接) §x.y」，不写裸章节号。本文件不重复粘贴其他文件的表格与结论。
> **章节归属**：§1–§3 [索引](stock-review-design.md)｜§4.1–§4.5、§4.7 [数据模型](stock-review-design-01-data-model.md)｜§4.6、§4.8 [文件存储](stock-review-design-02-storage.md)｜§5 [策略引擎](stock-review-design-04-strategy.md)｜§6 [上传解析](stock-review-design-03-parsers.md)｜§7–§9 [API](stock-review-design-05-api.md)｜§10–§13 [测试与验收](stock-review-design-06-test-acceptance.md)｜§14 [待确认](stock-review-design-07-open-questions.md)

## 7. API 设计

路由前缀 `/review`，由 `src/modules/review/api/review.py` 暴露，`bootstrap/application.py` 注册。响应沿用项目现有包装与错误约定；参数校验失败 400，资源不存在 404，数据不一致 409（`REVIEW_DATA_STALE`）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/review/imports/preview` | 上传预览，`multipart/form-data`，字段 `files`（日线 / zip / `gpcw` / `gpsh` 混传）、`adjustFile?`；不写库、不落文件 |
| POST | `/review/imports` | 确认导入，字段 `files`、`adjustFile?`、`importMode?`（`auto` / `replace` / `merge`）、`onInvalid?`；返回批次与运行摘要 |
| GET | `/review/imports` | 批次列表，`limit` / `offset` / `status?` |
| GET | `/review/imports/{batchId}` | 批次详情：`file_manifest` 逐文件展开、错误明细 |
| GET | `/review/strategies` | 策略配置列表（文案、默认档位、启用状态、顺序） |
| GET | `/review/summary` | 标的列表与最优策略；`stockType`（`all` / `stock` / `index`）、`markets`（**多值**：`sh` / `sz` / `cyb` / `kcb` / `bj`，默认 `sh,sz,cyb`）、`q` / `sort` / `order` / `dataQuality` / `limit` / `offset`；`sort` 支持 `strategy:{code}` 按该策略默认档位收益排序。标的集合来自 `bars/` ∪ `_archive/` 目录与批次清单的**交集**。`markets` / `q`（名称）**在内存里过滤后再分页**——`board` 不入库、名称来自外部字典，无法走索引，页大小上限固定 1000，避免全量 11.3 万行出网（M2、[列表设计](stock-review-list-and-score-strategy-design.md) §1.4） |
| GET | `/review/stocks/{stockKey}` | 标的复盘总览 + 策略排行；`stopMode?`；个股与指数共用，响应带 `stockType` |
| GET | `/review/stocks/{stockKey}/strategies/{strategyCode}` | 策略详情：汇总卡、日收益曲线、副图、当前状态；`stopMode`、`start?` / `end?`（只切曲线与交易，不改变汇总数值） |
| GET | `/review/stocks/{stockKey}/strategies/{strategyCode}/trades` | 交易明细分页；`limit` / `offset` |
| GET | `/review/bars/{stockKey}` | 从 `bars/{stockKey}/` 加载行情 + 复权序列 + 指标；`start` / `end` |
| GET | `/review/fundamentals/{stockCode}` | 财务序列（只读，用于排查与后续扩展）；`fieldsVersion?`（默认 `raw658_v1`）、`limit`；返回 `f000`–`f657` 原始数组，不做语义化 |
| GET | `/review/consistency` | 三方对账报告：`missing` / `orphan` / `modified` / `unknownBatch` 清单；只读 |
| POST | `/review/recompute` | 手动重算；`scope`（`stock` / `all`）、`stockKey?`、`stockType?`、`strategyCode?` |
| GET | `/review/runs/{runId}` | 运行状态（大上传 / 后台计算轮询） |
| POST | `/review/sync/preflight` | 数据新鲜度校验，返回待下载清单（日线逐票滞后 / 财务报告期落后）；见 [上传自动化设计](stock-review-upload-automation-design.md) §3 |
| POST | `/review/sync/tasks` | 创建同步任务（`trigger=manual\|agent\|schedule`）；返回任务 id |
| GET | `/review/sync/tasks/{id}` | 任务状态机与进度（`checking` / `launching` / `waiting_network` / `downloading` / `waiting_confirm` / `waiting_manual` / `uploading` / `computing` / `done` / `partial` / `failed`）；状态含义见 [上传自动化](stock-review-upload-automation-design.md) §7 |
| GET | `/review/sync/tasks` | 任务历史（`limit` / `offset` / `status?`） |
| GET | `/review/stocks/{stockKey}/strategies/{strategyCode}/score-log` | **仅 `score_total`**：分值构成明细；`start` / `end`；默认按需重算，开启落库后读 `review_score_logs` |

- 所有路径参数为 `stockKey`（个股 6 位、指数 8 位），前端原样回填 `summary` 返回的值，不做拼接或截断。
- **`summary` 每行增 `strategyReturns`**：`{"dual_ma": 1.62, "long_ma": -6.02, "short_ma": -23.44, "boll": -16.61, "macd": -22.77, "kdj": -23.64, "score_total": 0.84}`——7 个策略**各自默认档位**的区间收益，一次带出，供列表的 6 个策略列直接渲染；前端**不得**为此再发 N 个请求（[列表设计](stock-review-list-and-score-strategy-design.md) §4）。
- 不提供标的清单接口：没有标的表，标的清单从 `bars/` 目录与批次 `file_manifest` 推导，搜索、类型与板块筛选在 `/review/summary` 内完成。
- `displayName` 有**两个来源，别混**：**标的名**不由库提供，接口读取时用外部字典（项目现有股票字典 / 外部名称服务）补齐，查不到时为 `null`，前端只显示代码、不阻塞渲染（Q40）；**策略名**来自 `review_strategy_configs.display_name`（配置表，可被数据库覆盖），不是外部字典。

`GET /review/stocks/601138` 响应：

```json
{
  "stockKey": "601138",
  "stockCode": "601138",
  "stockType": "stock",
  "market": "sh",
  "displayName": "工业富联",
  "board": "SH",
  "latestClose": 35.88,
  "changePct": -2.34,
  "dataStart": "2025-12-11",
  "dataEnd": "2026-12-10",
  "dataQuality": "ok",
  "adjustMode": "qfq_ratio",
  "barCount": 243,
  "best": {"strategyCode": "dual_ma", "displayName": "双周期均线", "stopMode": "normal", "returnPct": 1.62},
  "stockReturnPct": -38.73,
  "stockMaxDrawdownPct": 55.19,
  "chart": {
    "points": [{"tradeDate": "2025-12-11", "stockPct": 0.0, "strategyPct": 0.0, "position": 0}],
    "trades": [{"tradeDate": "2026-11-18", "direction": "buy", "price": 37.96}]
  },
  "strategies": [
    {"strategyCode": "dual_ma", "displayName": "双周期均线", "stopMode": "normal",
     "returnPct": 1.62, "maxDrawdownPct": 29.17, "sharpe": -0.11,
     "currentStatus": "flat", "isBest": true}
  ]
}
```

指数响应同构，只换键与语义：

```json
{
  "stockKey": "sh000001",
  "stockCode": "000001",
  "stockType": "index",
  "market": "sh",
  "displayName": "上证指数",
  "board": null,
  "latestClose": 3418.02,
  "changePct": -0.10,
  "adjustMode": "none",
  "barCount": 243,
  "best": {"strategyCode": "macd", "displayName": "MACD", "stopMode": "strict", "returnPct": 3.21},
  "stockReturnPct": 5.42,
  "stockMaxDrawdownPct": 12.08,
  "chart": {
    "points": [{"tradeDate": "2025-12-11", "stockPct": 0.0, "strategyPct": 0.0, "position": 0}],
    "trades": [{"tradeDate": "2026-11-18", "direction": "buy", "price": 3390.12, "shares": 0}]
  },
  "strategies": [
    {"strategyCode": "macd", "displayName": "MACD", "stopMode": "strict",
     "returnPct": 3.21, "maxDrawdownPct": 8.44, "sharpe": 0.27,
     "currentStatus": "flat", "isBest": true}
  ]
}
```

- 指数沿用同一组字段名（`stockReturnPct` / `stockMaxDrawdownPct`），含义是**点位涨幅与回撤**，前端按 `stockType` 把标签换成「期间点位」，避免两套契约；指数 `board` 为 `null`，`trades[].shares` 恒为 `0`（5.5）。
- `chart.points[]` 直接读日结果表（01-data-model §4.3.4）：每个交易日一个点，按 `trade_date` 升序，**点数 = 该窗口交易日数**；首点两个收益率恒为 `0`。`chart.trades[]` 取该序列交易明细。
- 头部 `stockReturnPct` / 最佳策略的 `returnPct` 读汇总表，**等于日序列末点**——区间以最新数据日结束，所以「最新一天」与「区间末值」在本设计里是同一个点；若将来支持按历史日期回看，规则是「取该日期当天或之前最近的一个日点」，届时在 07-open-questions 另开条目。

`GET /review/stocks/601138/strategies/macd?stopMode=none` 响应：

```json
{
  "stockKey": "601138",
  "stockType": "stock",
  "strategyCode": "macd",
  "strategyVersion": "v1",
  "stopMode": "none",
  "windowStart": "2025-12-11",
  "windowEnd": "2026-12-10",
  "dayCount": 243,
  "strategyReturnPct": -36.35,
  "maxDrawdownPct": 42.63,
  "sharpe": -0.94,
  "stockReturnPct": -38.73,
  "stockMaxDrawdownPct": 55.19,
  "tradeCount": 12,
  "winRate": 0.25,
  "currentStatus": "flat",
  "dataQuality": "ok",
  "adjustMode": "qfq_ratio",
  "equityCurve": [
    {"tradeDate": "2025-12-11", "stockPct": 0.0, "strategyPct": 0.0, "position": 0},
    {"tradeDate": "2025-12-12", "stockPct": 0.42, "strategyPct": 0.0, "position": 0}
  ],
  "trades": [{"tradeDate": "2026-11-18", "direction": "buy", "price": 37.96, "shares": 2600}]
}
```

- `dayCount` 等于汇总的 `trade_date_count`，也等于 `equityCurve.length`（未加 `start` / `end` 时）。前端拿它核对「曲线点数是否等于交易日数」。
- `start` / `end` 只做切片：切片后 `equityCurve` 变短，但 `strategyReturnPct`、`maxDrawdownPct`、`sharpe` **仍是整窗口的值**，不得由切片后首末点反推（9.3 禁止事项）。

`POST /review/imports/preview` 响应：

```json
{
  "parserCode": "cms_day_zip_v1",
  "files": [
    {"fileName": "sh601138.day", "kind": "bars", "market": "sh", "stockCode": "601138",
     "stockType": "stock", "stockKey": "601138",
     "rows": 2064, "dataStart": "2018-06-08", "dataEnd": "2026-12-09",
     "lastClose": 37.28, "includesToday": false, "status": "ok"},
    {"fileName": "sh000001.day", "kind": "bars", "market": "sh", "stockCode": "000001",
     "stockType": "index", "stockKey": "sh000001",
     "rows": 2412, "dataStart": "2017-01-03", "dataEnd": "2026-12-09",
     "lastClose": 3418.02, "includesToday": false, "status": "ok"},
    {"fileName": "gpcw20260930.dat", "kind": "fundamental", "reportPeriod": "2026-09-30",
     "stockCount": 5382, "rows": 5382, "status": "ok"},
    {"fileName": "gpsh601138.dat", "kind": "ext", "stockCode": "601138",
     "rows": 412, "dataStart": "2019-03-31", "dataEnd": "2026-09-30", "status": "ok"},
    {"fileName": "sh510300.day", "kind": "bars", "market": "sh", "stockCode": "510300",
     "status": "ignored", "reason": "基金，本期不纳入复盘"},
    {"fileName": "sz000060.day", "kind": "bars", "market": "sz", "stockCode": "000060",
     "status": "rejected", "reason": "第 37 条记录日期非法（2026-02-30），整文件拒绝"}
  ],
  "summary": {
    "totalCount": 2, "stockCount": 1, "indexCount": 1, "rowCount": 4476,
    "insertCount": 4406, "updateCount": 70, "skippedCount": 0, "errorCount": 1,
    "ignoredFiles": 1, "rejectedFiles": 1,
    "fundamentalStockCount": 5382, "fundamentalRowCount": 5382,
    "fundamentalSliceCount": 1, "extSeriesCount": 412
  },
  "suggestedMode": "auto",
  "overlap": {"rows": 70, "ratio": 0.016},
  "fundamental": {"reportPeriods": ["2026-09-30"], "newPeriods": ["2026-09-30"],
                  "overwrittenPeriods": [], "fieldsVersion": "raw658_v1", "columns": 659},
  "adjust": {"hasGbbq": false, "eventCount": 0, "adjustMode": "none"},
  "recompute": {"totalCount": 2, "stockCount": 1, "indexCount": 1,
                "strategyCount": 7, "resultCount": 42},
  "errors": [{"fileName": "sz000060.day", "record": 37, "date": "2026-02-30", "message": "日期非法"}],
  "duplicateFile": false
}
```

> **示例自洽约束**：`files[]` 里 `status=ok` 的 bars 行数必须等于 `summary.totalCount`（`stockCount + indexCount`），`rowCount` 等于这些文件的 `rows` 之和，`recompute.resultCount = totalCount × strategyCount × 3`（止损三档，`strategyCount` 本期为 7，含总分策略）。上面的例子是 2 个可导入标的（1 个股 + 1 指数）× 7 策略 × 3 档 = 42。示例一律取自一次真实运行输出，不手编数字。

`GET /review/bars/601138` 响应（文件加载）：

```json
{
  "stockKey": "601138",
  "stockCode": "601138",
  "stockType": "stock",
  "displayName": "工业富联",
  "market": "sh",
  "batchId": 12,
  "adjustMode": "qfq_ratio",
  "dataStart": "2025-12-11",
  "dataEnd": "2026-12-10",
  "bars": [{"tradeDate": "2026-12-09", "open": 38.0, "high": 38.3, "low": 37.01,
            "close": 37.28, "volume": 117723680, "amount": 4420553728}],
  "panels": {"macd": {"dif": [], "dea": [], "macd": []}}
}
```

`GET /review/fundamentals/601138` 响应（本期只有原始下标）：

```json
{
  "stockKey": "601138",
  "fieldsVersion": "raw658_v1",
  "columns": 659,
  "maxReportDate": "2026-09-30",
  "periods": [
    {"reportDate": "2026-09-30", "raw": [511800000000.0, 21040000000.0, 1.06, null]}
  ]
}
```

- `raw` 长度恒为 658，位置即 `f000`–`f657`；`null` 来自空串。接口**不做字段名映射**，前端本期不展示该数据（仅排查用）。

---

## 8. 前端设计（摘要）

页面级规格（布局、区块字段、组件状态、文案、生成指令）见 [stock-review-frontend-spec.md](./stock-review-frontend-spec.md)；本节只记录与后端耦合的部分。

| 路由 | 层 | 内容 | 数据来源 |
|---|---|---|---|
| `/review` | 列表（唯一页面，始终在最底层） | 类型 chips（全部 / 个股 / 指数）、板块与关键词筛选、上传入口 | `GET /review/summary`、`GET /review/imports` |
| `/review/:stockKey` | 第一层弹窗（覆盖列表） | 收益卡、对比曲线、策略排行 | `GET /review/stocks/{stockKey}`、`GET /review/bars/{stockKey}` |
| `/review/:stockKey/:strategyCode` | 第二层弹窗（叠在第一层上） | 策略七段、副图、交易明细 | 上面的接口 + `.../strategies/{strategyCode}`、`.../trades` |

- 三个地址是同一页面的三种「层打开状态」，不是三个独立页面；**接口不变**，变的只是前端把页面跳转改为按层开弹窗（页面级规则见 [前端规格](stock-review-frontend-spec.md) 2.1、4.9、5.8）。
- 历史语义：每打开一层压一条历史记录；关闭按钮、`Esc`、浏览器后退、PWA 返回手势统一映射为「关最上层」。`stopMode` 与 P5 选中策略用替换，不压栈。
- 请求边界：第二层额外只取 `/strategies/{strategyCode}` 与 `/trades`；`/bars` 两层共用，切档位不重取；关闭第二层不重取 `/stocks/{stockKey}`，复用第一层已有的 `strategies[]`。
- 数据来源分层：**曲线点**来自日结果表（每序列最多约 250 点，点数可控，可一次返回）；**排行、最优策略、卡片数值**来自汇总表（每序列一行，能走排序索引）。前端不得用曲线点自行复算收益率或回撤。
- 深链接：直接访问带 `strategyCode` 的地址时，第一层必须先渲染（否则第二层没有可压暗的底），这与「一个 URL 对应一次页面加载」的常规做法不同，需在前端路由层显式处理。

与后端耦合的四点：

1. `stockKey` 一律从 `summary` 原样带回，前端不拼接、不截断——个股 6 位、指数 8 位（4.6.1）；
2. `stockType` 决定文案与图标：指数显示「指数 · 点位复盘」，不展示板块、不展示成交量 / 成交额（4.6.1、Q41）；收益字段仍用 `stockReturnPct` / `stockMaxDrawdownPct`，前端按类型换标签（5.5）；
3. `dataQuality` **统一五态**（`ok` / `insufficient` / `data_missing` / `stale` / `unknown_batch`）直接映射提示条，文案与颜色见前端规格。**接口与前端必须都含 `insufficient`**——指标窗口不足是最常见的真实状态，此前 4 态词表把它漏掉，会让「窗口不足」被前端当成 `ok` 静默展示空曲线。对账内部的 `missing` / `archived` / `event_only` 是文件层判定，不进入这个枚举，`missing` 对外统一映射为 `data_missing`；Q31 里提过的 `gap` 不再使用；
4. `board` 由后端按 6.12 计算后下发，前端不自行按代码前缀推导（指数为 `null`）。

## 9. 与现有结构的衔接

| 位置 | 改动 |
|---|---|
| `src/platform/persistence/models.py` | 追加 6 个 ORM 类（`review_import_batches` / `review_strategy_configs` / `review_runs` / `review_strategy_summaries` / `review_strategy_results` / `review_strategy_trades`） |
| `src/platform/persistence/migrations.py` | 追加 `142 review_tables` 与 `_m142_review_tables` |
| `src/platform/marketdata/indicators.py` | 新增公开指标序列函数；`kline_collector.py` 改为调用 |
| `src/modules/review/` | 新模块（目录见 3.2），含 `storage.py` / `adjust.py` / `parsers/`，`parsers/tdx_gpcw.py` 内置 `FIELD_COUNT=658` 与 `FIELDS_VERSION="raw658_v1"` 常量 |
| `src/bootstrap/application.py` | 注册 review router；启动时调用 `ensure_review_strategy_configs()`，清理过期 staging，触发一次对账（4.6.11） |
| `src/ARCHITECTURE.md` / `.en.md` | 模块表与 router 表增加 `review` |
| `frontend/src/router/page-loaders.ts`、`App.tsx` | 新增路由与导航 |
| `frontend/src/i18n/locales/*` | 新增 `navigation.items.review` 与 `review` 命名空间 |
| `docs/` | 本文、产品文档、前端规格；实现后补 CHANGELOG |
| `src/platform/analytics/metrics.py` | **新增**：从 `backtest/metrics.py` 下沉 `total_return` / `max_drawdown` / `sharpe` / `win_rate` 四个纯函数；`backtest` 改为调用，`review` 只依赖 platform（M5） |
| `tests/test_architecture_boundaries.py` | **需要改动**：现有规则只拦 `modules/*/{models,repository,api}`，`backtest.metrics` 这类跨模块导入根本不被检查。新增「`modules/review` 不得 import `modules.backtest` / `modules.strategy`」的断言，把约束变成可执行的测试 |

依赖：`.day` 解析、gzip CSV、zip 解包、gbbq 解密、`gpcw` / `gpsh` 解析全部用标准库（`struct` / `gzip` / `csv` / `zipfile` / `json` / 自带实现的 3DES 轮变换），**不新增运行时依赖**；CSV 兜底沿用已有 pandas。

---
