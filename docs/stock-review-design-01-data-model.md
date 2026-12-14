# 个股与指数复盘（招商证券数据）设计文档 · 数据模型与数据库

> **版本**: v0.7　**日期**: 2026-12-14
> **本文件在整套设计中的位置**：第 2 份（共 8 份），数据模型与数据库
> **上游**：[索引与总览](stock-review-design.md)（关键决策 D1–D26、职责边界）
> **下游**：[文件存储](stock-review-design-02-storage.md)（§4.6 目录与文件格式依赖本表的 `stock_key`）、[上传解析](stock-review-design-03-parsers.md)（写入字段来自本表）、[策略引擎](stock-review-design-04-strategy.md)、[API](stock-review-design-05-api.md)
> **v0.7 变更**：① 策略数 6 → **7**（新增 `score_total` 总分策略，D26），单标的序列 18 → **21**，`review_strategy_summaries` 由 90,000 行变为 **113,400** 行、日结果上界 2,430 万 → **2,835 万** 行（§4.5 容量表）；② 日结果表新增 `score`（当日综合评分，仅总分策略写值），汇总表新增 `entry_score` / `exit_score` / `score_peak` / `score_trough`，用于「一次买入到卖出之间分值怎么变」的复核；③ 可选表 `review_score_logs`（分值构成明细，默认不落库，见 Q51）设计见 [列表与总分策略设计](stock-review-list-and-score-strategy-design.md) §2。新增列**全部 nullable**，其余策略写 NULL，不改变既有唯一键。
> **v0.5 变更**：策略结果改为**按日一条**——`review_strategy_results` 每行 = 某标的 × 某策略 × 某止损档位 × 某交易日，新增 `trade_date`；区间汇总独立成表 `review_strategy_summaries`（D18），表数量由 5 张变为 6 张；`review_strategy_trades` 的外键由日结果行改为汇总行。同版将全部 `instrument_*` 命名改为 `stock_*`，对照与同码区分规则见 §4.1.1。
> **v0.6 变更**（按 2026-12-11 评审修订）：① 价格/成交量量纲写实（指数价格同样 ÷100、指数成交量为「手」，S1/S2）；② `is_best` 口径改为「各策略默认止损档位切片内的第一名」（S7）；③ 新增列表默认视图索引 `ix_review_summaries_best`（M2）；④ 明确 DDL 只在迁移 142 里建，`create_all` 不做实际建表（M6）；⑤ 枚举示例去掉不存在的 `holdings`（L13）。
> **交叉引用约定**：章节号沿用原设计文档编号（如 `4.6.11`）；指向其他文件时写成「[文件名](链接) §x.y」，不写裸章节号。本文件不重复粘贴其他文件的表格与结论。
> **章节归属**：§1–§3 [索引](stock-review-design.md)｜§4.1–§4.5、§4.7 [数据模型](stock-review-design-01-data-model.md)｜§4.6、§4.8 [文件存储](stock-review-design-02-storage.md)｜§5 [策略引擎](stock-review-design-04-strategy.md)｜§6 [上传解析](stock-review-design-03-parsers.md)｜§7–§9 [API](stock-review-design-05-api.md)｜§10–§13 [测试与验收](stock-review-design-06-test-acceptance.md)｜§14 [待确认](stock-review-design-07-open-questions.md)

## 4. 数据模型与数据库

> 本章原为「数据模型与数据文件设计」的第 4 章。文件型存储（原 §4.6）与留存/幂等（原 §4.8）已移到 [文件存储](stock-review-design-02-storage.md)，章节号不变。

### 4.1 命名、单位与关联约定

> **术语定义**：本模块一律用 **stock** 指「证券标的」，**包含个股与指数**（后续可能纳入 ETF）。因此 `stock_code` / `stock_type` / `stock_key` / `stockKey` 里的 stock 都不是「个股」而是「标的」。需要按类型拆分计数时固定用三个名字：`totalCount`（合计）、`stockCount`（个股）、`indexCount`（指数）；`stock_type` 的取值仍是 `stock` / `index`，阅读时以类型取值为准。不使用 `instrument` 一词，理由见 4.1.1。

| 约定 | 内容 | 理由 |
|---|---|---|
| 表前缀 | 全部 `review_` | 与 `live_trading_*` / `strategy_*` 区分，一眼看出归属模块 |
| 列名风格 | 数据库 `snake_case`，HTTP / DTO `camelCase` | 项目现状（SQLAlchemy 列 snake_case，前端 camelCase）；两者机械对应，如 `stock_key` ↔ `stockKey` |
| 标的键 | 库里存三列：`stock_code`（6 位代码）、`market`（`sh`/`sz`/`bj`）、`stock_type`（`stock`/`index`）；对外统一用 `stock_key`（个股 = 6 位代码，指数 = `{market}{code}`） | 代码是稳定键、名称会变（更名、ST）。6 位代码在个股内部唯一，指数需要市场前缀才唯一，因此三者分工：code 用于展示与字典匹配，key 用于文件定位与关联，type 用于区分页面语义（4.6.1） |
| 名称 | **不入库**，接口读取时由外部字典补齐 `displayName`（Q40） | 名称来源多样，落库即多一份需要同步的副本 |
| 市场字段 | `market` 同时写库（汇总表）与 `manifest.json` | 指数与个股同码时，市场是消歧的必要信息；个股上它是冗余但便宜的校验位（4.6.1） |
| 与现有字段的关系 | 现有表用 `stock_symbol` + `stock_market` 双列；复盘用 `stock_code` + `market` + `stock_type` + `stock_key` | 复盘要同时容纳个股与指数，单列 `stock_code` 不够；不与现有 `stocks` 表共用，避免耦合 |
| 日期 | `String(10)`，`YYYY-MM-DD` | 与项目现有 `snapshot_date` 等字符串日期一致，SQLite 下可直接排序比较 |
| 价格 | `Float`，单位**元**（指数为**点**），2 位小数 | `.day` 内一律是「分」（指数也是 0.01 点），导入时**统一 ÷100**；实测 `sh000001` 20261209 `close=363507` → `3635.07` |
| 成交量 | `Integer`，单位**股** | **个股 / 北交所：`.day` 直接给股**（实测 `amount ÷ (close÷100) ÷ volume ≈ 1.00`）；**指数：`.day` 给的是「手」**（×100 才是股，实测上证 434,697,901 手 × 100 × 均价 15.8 元 ≈ 成交额 6,859 亿）。入库统一折成股，指数需 ×100；前端展示个股时 ÷100 转「手」 |
| 成交额 | `Float`，单位**元** | `.day` 的 float32；千亿级只有千元精度，仅作展示 |
| 收益率 | `Float`，百分数（`12.34` 表示 +12.34%） | 与截图数值直接对应 |
| 回撤 | `Float`，正数表示回撤幅度（`42.63` = -42.63%） | 避免符号歧义，展示层补负号 |
| `win_rate` | `Float`，0–1 | 与 `metrics.py` 一致 |
| 枚举 | 小写英文（`strict` / `holding` / `flat` 等） | 前后端与日志统一，展示文案由 i18n 负责；`current_status` 取值为 `holding` / `flat`，无 `holdings` |

#### 4.1.1 命名对照、同码区分与「为什么不用 instrument」

| 旧名（已废弃） | 现名 | 出现位置 |
|---|---|---|
| `instrument_code` | `stock_code` | 库列、`manifest.json` |
| `instrument_type` | `stock_type` | 库列、`manifest.json`、接口 `stockType` |
| `instrument_key` | `stock_key` | 库列、`manifest.json`、目录名 |
| `instrumentCode` / `instrumentType` / `instrumentKey` | `stockCode` / `stockType` / `stockKey` | 接口、DTO、前端、路由参数 `:stockKey` |
| `InstrumentTypeChips` | `StockTypeChips` | 前端组件 |
| `failedInstrumentKeys` | `failedStockKeys` | 接口字段 |
| `instruments.py` / `resolve_instrument()` | `stocks.py` / `resolve_stock()` | 新增模块（03-parsers §6.2） |
| `scope=instrument` | `scope=stock` | `POST /review/recompute` |
| `REVIEW_INSTRUMENT_CONFLICT` | `REVIEW_STOCK_CONFLICT` | 错误码（02-storage §4.6.1） |
| `instrumentCount` | `totalCount` | 预览与重算摘要 |
| `bars_instrument_count` | `bars_total_count` | `review_import_batches` |

**同码区分规则（`sh000001` 上证指数 vs `sz000001` 平安银行）**

1. 库里三列并存：`stock_code`（数字部分，两者都是 `000001`）、`market`（`sh` / `sz`）、`stock_type`（`index` / `stock`）。唯一键一律用 `stock_key`，不用 `stock_code`。
2. `stock_key` 是派生键，规则单一：**个股 = 6 位代码（`601138`），指数 = 市场前缀 + 代码（`sh000001`）**。目录 `bars/{stockKey}/` 因此天然是两个目录：`bars/000001/` 与 `bars/sh000001/`。
3. 跨类型查询怎么拼：已知 `stockKey` 就直接等值查（最常用）；只知道 `stockCode` 时必须带 `market` 与 `stock_type`（`stock_code='000001' AND market='sh' AND stock_type='index'`），否则会返回两行。接口层不允许只传 6 位代码去指代指数（前端规格 9.3）。

**为什么不用单一字符串键**：若只存 `stock_code` 作主键/唯一键，`000001` 会同时属于指数与个股，唯一键直接冲突；若只存 `stock_key` 而不留 `stock_code`/`market`/`stock_type`，则无法按「个股 / 指数」筛选、无法与外部字典按 6 位代码匹配、也无法在 `manifest.json` 里表达市场。派生键负责**定位与关联**，三列负责**展示与筛选**，分工不能合并。

**将来引入 ETF**：ETF 是 6 位代码，与个股号段不重叠（`510300` 等），`stock_key` 仍是 6 位，`stock_type` 增加 `etf` 取值即可，**不需要再加一层目录**。若真出现 ETF 与个股同号（当前不存在），升级路径是把 `stock_key` 规则整体改成 `{market}{code}`（个股也带前缀），只改 `resolve_stock` 的生成函数与目录名，表结构与唯一键不动。

**为什么不用 `instrument`**：项目里 `instrument` 已经被 `platform/marketdata/instruments.py` 占用，含义是「`stock` / `etf` 二元推断」，不认识指数，也无法消解同码。同一份代码库里两套 `instrument` 语义（一套认指数、一套不认）是最容易踩的坑，因此本模块不引入该词；`stocks.py` 与既有模块职责不同、名字不同，也顺带消除了同名隐患。

### 4.2 表清单与表名解释

| 表 | 为什么叫这个名 | 存什么 | 谁写 | 谁读 |
|---|---|---|---|---|
| `review_import_batches` | `review` 模块 + `import`（导入）+ `batches`（批次）；一次上传 = 一个批次 | 批次号、原始文件清单（含每只票的行数与日期范围）、解析与写入计数、状态 | 导入服务 | 列表页批次记录、审计、覆盖面对账、重算入口 |
| `review_strategy_configs` | 策略配置：文案、参数、启停、顺序 | 每个策略一行配置（可被数据库覆盖） | 启动播种 + 人工调整 | 策略列表、排行、详情文案 |
| `review_runs` | 一次「计算运行」 | 本次计算的范围、策略、状态、失败标的、写入计数 | 导入后 / 手动重算 | 轮询进度、失败排查、结果溯源 |
| `review_strategy_summaries` | `summaries`（汇总）：一条序列一句话结论 | 标的 × 策略 × 止损档位一行：区间、收益率、回撤、夏普、胜率、状态、数据质量、参数快照 | 计算引擎 | 列表页排行、个股页策略排行、最优策略、策略详情头部 |
| `review_strategy_results` | 策略结果（**逐日**）：每天一条 | 某序列某个交易日的累计收益率、期间股价 / 点位收益率、是否持仓 | 计算引擎 | 收益率曲线、持仓区间、区间末值核对 |
| `review_strategy_trades` | 策略交易明细 | 每笔买入 / 卖出的日期、方向、价格、股数、原因 | 计算引擎 | 交易详情、胜率核算 |

原始日线、复权事件、财务数据**都不在这张清单里**，全部以文件保存（4.6）；标的覆盖面（含指数）由 `review_import_batches.file_manifest` 推算（4.8）。

「汇总」与「逐日」分成两张表而不是一张表加一个 JSON 列：排行与最优策略要按收益率排序，必须每序列一行且能走索引；曲线要按日期范围取点、要能落在唯一键上防重，必须每天一行。两种粒度混在一张表里，要么排序时扫 JSON，要么曲线要拆 JSON（SQLite 的 JSON 函数用不上索引）。

### 4.3 表结构

> 每个字段给出：类型、约束 / 默认、含义与取值范围。时间戳统一 `DateTime`，写入用 `server_default=func.now()`，更新用 `onupdate`。

#### 4.3.1 `review_import_batches`（批次）

| 字段 | 类型 | 约束 / 默认 | 含义与取值 |
|---|---|---|---|
| `id` | Integer | PK, autoincrement | 批次自增主键；被 `review_runs.batch_id` 引用，也是行情 / 财务文件头与 `manifest.json` 里 `batchId` 的取值域 |
| `batch_no` | String(32) | NOT NULL, UNIQUE | 对外批次号，格式 `RB{YYYYMMDD}-{3 位当日序号}`，如 `RB20261210-001`；用于人工核对与日志定位 |
| `source` | String(12) | default `"upload"` | 数据来源：`upload`（人工上传）/ `tdx_dir`（同机目录直读，预留）/ `manual`（人工补录） |
| `file_count` | Integer | default 0, ≥0 | 本批原始文件个数（`.day` + zip + gbbq + gpcw + gpsh） |
| `total_bytes` | Integer | default 0, ≥0 | 原始文件总字节数，用于容量观测与上传上限判断 |
| `file_manifest` | JSON | default `[]` | 文件明细数组，元素：`{fileName, kind, sha256, bytes, market, stockCode, stockType, stockKey, reportPeriod, rows, dataStart, dataEnd, status}`；`kind` 取 `bars` / `adjust` / `fundamental` / `ext`；`stockType` 取 `stock` / `index`；`stockKey` 个股为 6 位代码、指数为 `{market}{code}`（4.6.1）；`status` 取 `ok` / `rejected` / `ignored`（基金、债券、占位财务文件）/ `unsupported`；`reportPeriod` 仅财务文件有值。这是标的覆盖面的唯一库内依据 |
| `parser_code` | String(32) | default `"cms_day_v1"` | 主解析器：`cms_day_v1` / `cms_day_zip_v1` / `cms_gpcw_v1` / `cms_gpsh_v1` / `cms_gbbq_v1` / `cms_csv_v1`；混合上传时取首个并另在 `file_manifest` 逐文件记录 |
| `import_mode` | String(12) | default `"auto"` | `auto`（按文件类型判定）/ `replace`（整文件替换，`.day` 主路径）/ `merge`（与已有文件合并，CSV 增量兜底） |
| `data_start_date` | String(10) | default `""` | 本批日线覆盖的最早交易日，`YYYY-MM-DD`；无日线时为空串 |
| `data_end_date` | String(10) | default `""` | 本批日线覆盖的最晚交易日；用于判断数据滞后 |
| `bars_total_count` | Integer | default 0, ≥0 | 本批写入 / 替换了行情的标的数（个股 + 指数） |
| `fundamental_stock_count` | Integer | default 0, ≥0 | 本批写入财务数据的标的数；`gpcw` 一个文件覆盖全市场，按实际写入行数计 |
| `row_count` | Integer | default 0, ≥0 | 写入的日线行数（替换后文件的总行数） |
| `inserted_count` | Integer | default 0, ≥0 | 与替换前文件比对得出的新增行数 |
| `updated_count` | Integer | default 0, ≥0 | 与替换前文件比对得出的覆盖行数（同 `tradeDate` 值变化或同值重写） |
| `skipped_count` | Integer | default 0, ≥0 | 文件内重复日期、被丢弃的重复行数 |
| `error_count` | Integer | default 0, ≥0 | 记录级校验失败的行数（`skip_row` 模式下被跳过） |
| `rejected_file_count` | Integer | default 0, ≥0 | 文件级校验失败、整文件未导入的个数 |
| `adjust_event_count` | Integer | default 0, ≥0 | 本批写入的除权除息事件数（写入 `corporate_actions.csv.gz`） |
| `fundamental_row_count` | Integer | default 0, ≥0 | 本批写入的财务报告期记录数（`ytd.csv.gz`） |
| `ext_series_count` | Integer | default 0, ≥0 | 本批写入的扩展指标序列条数（`ext.csv.gz`） |
| `status` | String(12) | default `"pending"` | 状态机：`pending` → `parsed` → `imported` → `computing` → `succeeded` / `partial` / `failed` |
| `error_message` | Text | default `""` | 失败摘要，截断到 2 KB；完整错误在预览/日志中 |
| `created_at` | DateTime | server_default now() | 批次创建时间（用户点击导入的时刻） |
| `finished_at` | DateTime | nullable | 全链路（落文件 + 写库 + 计算）结束时间；未结束为 NULL |

#### 4.3.2 `review_strategy_configs`（策略配置）

| 字段 | 类型 | 约束 / 默认 | 含义与取值 |
|---|---|---|---|
| `id` | Integer | PK, autoincrement | 自增主键 |
| `strategy_code` | String(64) | NOT NULL, UNIQUE | 策略标识：`dual_ma` / `long_ma` / `short_ma` / `boll` / `macd` / `kdj`；API 中为 `strategyCode` |
| `display_name` | String(64) | NOT NULL | 展示名，如「双周期均线」；可被数据库覆盖 |
| `description` | Text | default `""` | 说明段落（详情页第一段） |
| `buy_rules` | JSON | default `[]` | 买点条件数组，元素为文案 key 或纯文本；前端按序渲染为红色标签 |
| `sell_rules` | JSON | default `[]` | 卖点条件数组，含「触及止损线」；渲染为蓝色标签 |
| `panel_code` | String(16) | default `""` | 副图指标组：`macd` / `boll` / `ma` / `kdj` / `none`；决定详情页副图画哪组序列 |
| `params` | JSON | default `{}` | 参数覆盖，如 `{"fast":5,"slow":60}`；为空时用代码默认值 |
| `default_stop_mode` | String(8) | default `"normal"` | 默认止损档位：`strict` / `normal` / `none` |
| `enabled` | Boolean | default true | 是否参与计算与展示；停用后不再产生新结果，旧结果保留 |
| `display_order` | Integer | default 100, ≥0 | 升序排列，用于策略排行与选择弹层 |
| `strategy_version` | String(16) | default `"v1"` | 口径版本；写入每条结果，口径变更必须升版并全量重算 |
| `created_at` | DateTime | server_default now() | |
| `updated_at` | DateTime | onupdate now() | |

#### 4.3.3 `review_runs`（计算运行）

| 字段 | 类型 | 约束 / 默认 | 含义与取值 |
|---|---|---|---|
| `id` | Integer | PK, autoincrement | 运行主键；被 `review_strategy_summaries.run_id` 引用 |
| `batch_id` | Integer | FK → `review_import_batches.id`, ondelete SET NULL, nullable | 由哪次上传触发；手动重算时为空 |
| `trigger_type` | String(16) | default `"import"` | `import`（上传后）/ `manual`（手动重算）/ `startup`（补算缺失） |
| `scope` | String(12) | default `"incremental"` | `incremental`（受影响标的）/ `full`（全量）/ `stock`（单个标的） |
| `stock_keys` | JSON | default `[]` | 本次计算的标的列表（个股 6 位键、指数 8 位键）；空数组表示全部已有标的 |
| `strategy_codes` | JSON | default `[]` | 本次计算的策略；空数组表示全部启用策略 |
| `status` | String(12) | default `"queued"` | `queued` / `running` / `succeeded` / `partial` / `failed` |
| `total_summaries` | Integer | default 0, ≥0 | 成功写入的**汇总**条数（标的 × 策略 × 3 档）；页面「结果数」显示此值 |
| `total_daily_points` | Integer | default 0, ≥0 | 本次写入的**日结果点数**（约等于汇总数 × 窗口交易日数）；用于进度显示与写入量核对，不参与页面数值 |
| `failed_stock_keys` | JSON | default `[]` | 计算失败或数据缺失的标的（`stockKey`）；为空表示全成功 |
| `error_message` | Text | default `""` | 失败摘要（首个致命错误） |
| `started_at` | DateTime | nullable | 开始执行时间 |
| `finished_at` | DateTime | nullable | 结束时间；用于页面提示耗时区间 |
| `created_at` | DateTime | server_default now() | 创建时间（入队时刻） |

#### 4.3.4 `review_strategy_results`（策略日结果，每序列每天一行）

> 粒度：`标的 × 策略 × 止损档位 × 交易日`。身份列（标的、策略、档位、版本、窗口）由父表 4.3.5 提供，本表只存「这一天怎么样」，用 `summary_id` 关联，避免百万行级表重复存 40 字节文本。

| 字段 | 类型 | 约束 / 默认 | 含义与取值 |
|---|---|---|---|
| `id` | Integer | PK, autoincrement | 日结果主键 |
| `summary_id` | Integer | FK → `review_strategy_summaries.id`, ondelete CASCADE, NOT NULL | 所属序列（某标的的某策略某止损档位）；重算删除汇总即级联清空该序列的全部日点 |
| `trade_date` | String(10) | NOT NULL | 交易日 `YYYY-MM-DD`；必须落在所属汇总行的 `[window_start, window_end]` 内 |
| `strategy_pct` | Float | NOT NULL | 截至当日的**累计**策略收益率（%）= `(equity − 1) × 100`；窗口首日恒为 0 |
| `stock_pct` | Float | NOT NULL | 截至当日的**累计**股价（指数为点位）收益率（%）；窗口首日恒为 0 |
| `position` | Integer | NOT NULL, 0/1 | 当日**收盘后**是否持仓；1 = 持仓。用于曲线的持仓区间底色与买卖区间判断 |
| `score` | SmallInt | nullable | 当日综合评分（−9~+9）；**仅 `score_total` 策略写值**，其余策略为 NULL。供分值曲线与买卖阈值判定，口径见 [列表与总分策略设计](stock-review-list-and-score-strategy-design.md) §2 |
| `computed_at` | DateTime | server_default now() | 写入时间；同一序列各点相同 |

- 唯一索引 `(summary_id, trade_date)`：同一序列同一交易日只能有一条（4.4）。
- 不存 `equity`：净值与 `strategy_pct` 是仿射关系（`equity = 1 + strategy_pct/100`），派生量再落库只会多一处需要同步的真相。回撤、夏普、末值全部由 `strategy_pct` 序列复算，与汇总行交叉校验（5.7）。
- 不存标的 / 策略 / 档位 / 窗口 / 数据质量：这些是序列级属性，重复到每一天在 2400 万行量级上是纯浪费，且一旦汇总行被更新会出现同序列内不一致。

#### 4.3.5 `review_strategy_summaries`（策略汇总，每序列一行）

> 粒度：`标的 × 策略 × 止损档位`。同一序列只保留**最新一次成功计算**的一份；历史 run 只留 `review_runs` 行与计数，不留汇总快照（与 4.4 的覆盖式写入一致）。

| 字段 | 类型 | 约束 / 默认 | 含义与取值 |
|---|---|---|---|
| `id` | Integer | PK, autoincrement | 序列主键；被日结果与交易明细引用 |
| `run_id` | Integer | FK → `review_runs.id`, ondelete SET NULL, nullable | 最近一次计算它的运行；溯源用 |
| `stock_code` | String(6) | NOT NULL | 6 位代码（指数取数字部分，如 `000001`）；用于展示与外部名称字典匹配 |
| `market` | String(4) | NOT NULL | `sh` / `sz` / `bj`；与 `stock_code` 一起唯一确定一只证券 |
| `stock_type` | String(8) | NOT NULL | `stock` / `index`；页面据此加「指数」徽标，指数不产生可交易结论（5.5） |
| `stock_key` | String(12) | NOT NULL | 统一键：个股 = `stock_code`，指数 = `{market}{code}`；与目录 `bars/{stockKey}/` 逻辑对应，不指向任何表 |
| `strategy_code` | String(64) | NOT NULL | 策略标识；与 `review_strategy_configs.strategy_code` 关联 |
| `strategy_version` | String(16) | NOT NULL | 计算时的口径版本；解释历史结果差异 |
| `stop_mode` | String(8) | NOT NULL | 止损档位：`strict`（5%）/ `normal`（10%）/ `none`（不止损） |
| `window_start` | String(10) | NOT NULL | 统计区间首日（含），默认最近一个自然年，数据不足取最早（Q13）；等于日结果的最小 `trade_date` |
| `window_end` | String(10) | NOT NULL | 统计区间末日（含），取文件内最后一个交易日；等于日结果的最大 `trade_date` |
| `trade_date_count` | Integer | default 0, ≥0 | 窗口内实际有结果的交易日数（= 日结果行数）；停牌日不计，因此一般略小于自然日跨度 |
| `strategy_return_pct` | Float | default 0 | 策略区间收益率（%），含期末浮动收益；**必须等于窗口末日的 `strategy_pct`** |
| `stock_return_pct` | Float | default 0 | 期间股价（点位）收益率（%）；**必须等于窗口末日的 `stock_pct`** |
| `max_drawdown_pct` | Float | default 0, ≥0 | 策略最大回撤幅度（正数）；`42.63` 展示为 -42.63%；由日序列复算 |
| `stock_max_drawdown_pct` | Float | default 0, ≥0 | 期间股价的最大回撤幅度（正数）；对应截图右卡「最大回撤 -55.19%」；由日序列复算 |
| `sharpe` | Float | default 0 | 夏普比率，年化 252 日、无风险利率 0（Q3）；由日序列复算 |
| `trade_count` | Integer | default 0, ≥0 | 已完成买卖的笔数（按卖出计）；等于该序列 `direction='sell'` 的交易行数 |
| `win_count` | Integer | default 0, ≥0 | 盈利笔数（`return_pct > 0`） |
| `win_rate` | Float | default 0, 0–1 | `win_count / trade_count`；无交易为 0 |
| `current_status` | String(8) | default `"flat"` | 区间末状态：`holding` / `flat` |
| `current_entry_date` | String(10) | default `""` | 当前持仓的建仓日；`flat` 时为空串 |
| `current_entry_price` | Float | nullable | 当前持仓的建仓价（**原始价**，非复权）；`flat` 时为 NULL |
| `entry_price_adj` | Float | nullable | 当前持仓建仓价的**复权价**，止损与浮动收益用它比较；`flat` 时为 NULL（D20） |
| `data_quality` | String(12) | default `"ok"` | `ok` / `insufficient`（指标窗口不足）/ `data_missing`（文件缺失）/ `stale`（数据已更新未重算）/ `unknown_batch`（manifest 指向的批次已不存在） |
| `is_best` | Boolean | default false | **口径统一为「默认止损档位切片内的第一名」**：只在该标的「各策略 × 各自默认档位」（即 `review_strategy_configs` 里配的默认 `stop_mode`，如 MACD=strict、双周期均线=normal）这一横向切片里，按 `strategy_return_pct` 取最高的一行。同标的并列时按 `display_order` 取第一个。**不是「同一档位内比较」**——那样 7 个策略可能落在不同档位，最优策略与排行第一不是同一行 |
| `params_snapshot` | JSON | default `{}` | 本次计算参数快照（策略参数、止损比例、费用、复权模式），用于解释历史结果 |
| `equity_curve` | JSON | default `[]` | **已废弃**：曲线改由 4.3.4 逐日存储；此列不再写入，迁移 142 不创建。保留此行仅用于说明「为什么删掉它」 |
| `computed_at` | DateTime | server_default now() | 本条汇总的计算完成时间；与 `updated_at` 区分（后者可能因标记 stale 而变化） |
| `created_at` | DateTime | server_default now() | 首次生成时间 |
| `updated_at` | DateTime | onupdate now() | 最近覆盖时间 |

- `turnover`（周转率）**不设列**：它依赖个人成交流水（Q4），本期无数据来源，落列即为永远为 0 的假字段。
- 汇总行是「快照」，不是「历史」：`is_best`、排行、个股页头部数值都读它；口径变化靠升级 `strategy_version` 后覆盖，而不是保留多版本（4.4）。

#### 4.3.6 `review_strategy_trades`（交易明细）

| 字段 | 类型 | 约束 / 默认 | 含义与取值 |
|---|---|---|---|
| `id` | Integer | PK, autoincrement | 自增主键 |
| `summary_id` | Integer | FK → `review_strategy_summaries.id`, ondelete CASCADE, NOT NULL | 所属序列；重算时删除汇总即级联清理明细，避免孤儿行 |
| `stock_code` | String(6) | NOT NULL | 冗余代码，便于「某标的最新交易」跨策略查询与按标的清理；与汇总表一致 |
| `market` | String(4) | NOT NULL | 冗余市场，与汇总表一致 |
| `stock_type` | String(8) | NOT NULL | 冗余类型，与汇总表一致 |
| `stock_key` | String(12) | NOT NULL | 冗余统一键，按标的一次性清理交易明细时使用 |
| `strategy_code` | String(64) | NOT NULL | 冗余策略标识，便于筛选与排查 |
| `stop_mode` | String(8) | NOT NULL | 冗余档位，便于筛选 |
| `trade_date` | String(10) | NOT NULL | 成交日（信号次日或顺延后的可交易日） |
| `direction` | String(4) | NOT NULL | `buy` / `sell` |
| `price` | Float | NOT NULL, >0 | 成交价，**原始价（不复权）**；页面展示与真实成交一致 |
| `price_adj` | Float | NOT NULL, >0 | 同一笔成交的**复权价**（与 `price` 同一天、同一价格域下换算）；`return_pct`、止损比较、净值曲线都只用它，避免与原始价混算（04 §5.5、D20） |
| `shares` | Integer | default 0, ≥0 | 成交股数；按板块 `lot` 向下取整（主板 100、科创板 200 起、北交所 100 起），指数恒为 0 |
| `reason` | String(16) | default `"signal"` | `signal`（策略信号）/ `stop_loss`（触及止损）/ `final_liquidation`（区间末强制结算） |
| `holding_days` | Integer | nullable, ≥0 | 卖出时的持仓交易日数；买入行为 NULL |
| `return_pct` | Float | nullable | 卖出时该笔收益率（%）；买入行为 NULL |
| `equity_after` | Float | nullable | 成交后净值（区间首日归一化为 1.0）；用于核对曲线 |
| `entry_score` / `exit_score` | SmallInt | nullable | 建仓当日 / 卖出当日的综合评分；**仅总分策略写值**（其它策略 NULL） |
| `score_peak` / `score_trough` | SmallInt | nullable | 持仓期内评分最高 / 最低值；仅总分策略写值，用于「为什么这笔卖在弱区」的复核 |
| `created_at` | DateTime | server_default now() | |

- 交易明细挂在**汇总行**而不是日结果行：一笔交易属于整条序列，不属于某一天；若挂到日结果，重算重排日期后外键会指向错误的交易日。

### 4.4 主键、外键与索引设计理由

| 对象 | 类型 | 为什么这样定 |
|---|---|---|
| 各表 `id` | 自增主键 | SQLite 下 `INTEGER PRIMARY KEY` 即 rowid，写入最快；业务唯一性由各自的唯一约束保证，不用业务字段做 PK，避免代码变更时的连锁更新 |
| `review_import_batches.batch_no` | 唯一索引 | 批次号是对外可见的定位符，重复会让审计与日志无法对齐 |
| `review_strategy_configs.strategy_code` | 唯一索引 | 策略注册表以 code 为键，配置不能出现两份 |
| `review_strategy_summaries (stock_key, strategy_code, stop_mode)` | 唯一索引 | 每个序列只保留最新一份汇总：重算覆盖而非追加，避免历史 run 堆积与「取最新」排序开销。用 `stock_key` 而不是 `stock_code`，指数与个股同码时才不会撞唯一键。**批次号与 run_id 不进唯一键**：一次结果可能由多个批次的数据拼成，run 只是执行记录；进了唯一键就会让同一序列按 run 分裂成多份，页面还得再挑最新 |
| `uq_review_summaries_market_code (stock_code, market, strategy_code, stop_mode)` | 唯一索引（备用约束） | 防御性：即使 `stock_key` 生成逻辑出错，也无法把两只证券写进同一档位 |
| `review_strategy_results (summary_id, trade_date)` | 唯一索引 | 一次命中三个需求：①唯一性——同序列同日不可重复，曲线不会出现两个同日期点；②按日期范围拉曲线——前缀 `summary_id` 定位序列、后缀 `trade_date` 范围扫描，无临时表；③取最新一天——SQLite 可反向扫描同一索引（`ORDER BY trade_date DESC LIMIT 1`），不需要额外 DESC 索引。**标的 / 策略 / 档位三元组不写进日表**：它们由父表唯一键保证，写进来只是把约 40 字节 × 2400 万行重复一遍 |
| `review_runs.batch_id` | 外键 | 一次上传对应一次运行；批次删除后置空而不是删运行，保留计算痕迹 |
| `review_strategy_summaries.run_id` | 外键 | 汇总溯源到运行；运行清理不影响结果 |
| `review_strategy_results.summary_id` | 外键 + CASCADE | 日点不能脱离序列存在；重算删除汇总即清空日点，避免孤儿行与「半条曲线」 |
| `review_strategy_trades.summary_id` | 外键 + CASCADE | 交易明细同属一条序列；级联删除口径与日点一致 |
| `ix_review_batches_created(created_at DESC)` | 普通索引 | 批次列表默认按时间倒序取最近 N 条，避免全表排序 |
| `ix_review_batches_status(status, created_at)` | 普通索引 | 轮询「正在计算」、清扫「失败」批次都按状态过滤 |
| `ix_review_configs_enabled(enabled, display_order)` | 普通索引 | 排行与弹层按「启用 + 顺序」取列表 |
| `ix_review_runs_status(status, created_at)` | 普通索引 | 后台计算轮询与失败清扫 |
| `ix_review_summaries_rank(strategy_code, stop_mode, strategy_return_pct DESC)` | 普通索引 | 「同一策略同一档位的全市场排行」与最优策略查询；DESC 索引让排序无需临时表 |
| `ix_review_summaries_stock(stock_key, strategy_return_pct DESC)` | 普通索引 | 个股 / 指数页策略排行（单标的 18 行，仍保证固定顺序） |
| `ix_review_summaries_type(stock_type, strategy_code, stop_mode, strategy_return_pct DESC)` | 普通索引 | 列表页按「全部 / 个股 / 指数」筛选后仍能命中排序索引，避免筛完再全表排序 |
| `ix_review_summaries_best(stock_type, is_best, strategy_return_pct DESC)` | 普通索引 | **列表页默认视图专用**：`WHERE stock_type=? AND is_best=1 ORDER BY strategy_return_pct DESC`。上面三个索引都以 `strategy_code` + `stop_mode` 等值为前缀，这个查询一个都用不上，只能对 9.7 万行做临时表排序（M2） |
| `ix_review_trades_summary(summary_id, trade_date DESC)` | 普通索引 | 交易明细分页按序列 + 时间倒序 |
| `ix_review_trades_stock(stock_key, trade_date DESC)` | 普通索引 | 跨策略查「某标的最新交易」与按标的清理 |
| 不建 `trade_date` 单列索引 | — | 目前没有「某一天全市场横截面」的查询；单列索引在 2400 万行表上只增写入成本。将来若做，按流程新增迁移 |
| 不建标的表 / 不建 `display_name` 索引 | — | 标的覆盖面由批次 `file_manifest` 推导（几百条批次 × 数千条目，扫描成本可忽略）；名称来自外部字典，`LIKE '%x%'` 前缀通配本就用不上索引；多一张表就多一处需要与文件同步的状态 |
| 不建 `board` 于汇总表 | — | 板块由代码前缀推导（6.12），是纯函数；落库会随规则调整而失真。指数没有板块，`board` 返回 `null` |

外键在 SQLite 需要 `PRAGMA foreign_keys=ON`；项目现有模型已广泛使用 `ForeignKey`，沿用同一连接配置即可。

#### 4.4.1 结果侧容量估算与保留口径

按「全市场都有近一年数据」的上界估算（标的数 × 策略数 × 档位数 × 交易日数）：

| 表 | 计算式 | 行数 | 估算体积（含索引） |
|---|---|---|---|
| `review_strategy_summaries` | 5,400 标的 × 7 策略 × 3 档 | **113,400** | ≈ 60–100 MB（`params_snapshot` 为主要占用） |
| `review_strategy_results` | 113,400 序列 × 250 交易日 | **2,835 万** | ≈ 1.5–2.5 GB |
| `review_strategy_trades` | 113,400 × 约 20 笔 | ≈ 227 万 | ≈ 200 MB |

- 上界不随运行次数增长：汇总按唯一键覆盖，日点按 `summary_id` 整段重建（5.7），只保留最新一次 run 的窗口内点。
- 若窗口放宽到三年，日结果线性增长到约 8,505 万行（> 5.5 GB），SQLite 已不合适；`Q47` 就是为这件事设的闸门。
- 若全市场上界不可接受，**备选作用域**（需 Q47 确认，不得静默切换）：只对「页面真正打开过」的标的物化日序列（首次打开时按需计算并写入，21 条序列 × 250 点 = 5,250 行/标的），汇总仍全量生成——排行不受影响，曲线首开多一次计算。
- 日表刻意做「瘦」就是为了这个量级：去掉标的 / 策略 / 档位 / 窗口等文本后单行约 40 字节；若沿用旧结构（身份列 + JSON 曲线），同样数据会膨胀 3–4 倍，且无法按日期做唯一约束。

### 4.5 ER 图与实体关系

库内共 6 张表，关系是「批次 → 运行 → 汇总 → （日点 / 交易）」这条计算链，加上一条「策略配置 → 汇总」的取默认值关系：

```mermaid
erDiagram
    review_import_batches ||--o{ review_runs : "batchId 触发"
    review_strategy_configs ||--o{ review_strategy_summaries : "strategyCode"
    review_runs ||--o{ review_strategy_summaries : "runId 产出"
    review_strategy_summaries ||--o{ review_strategy_results : "summaryId 逐日"
    review_strategy_summaries ||--o{ review_strategy_trades : "summaryId 包含"

    review_import_batches {
        int id PK
        string batch_no UK
        json file_manifest
        string status
        string data_end_date
    }
    review_strategy_configs {
        int id PK
        string strategy_code UK
        string default_stop_mode
        int display_order
    }
    review_runs {
        int id PK
        int batch_id FK
        string status
        string scope
        int total_summaries
        int total_daily_points
    }
    review_strategy_summaries {
        int id PK
        int run_id FK
        string stock_key
        string stock_code
        string market
        string stock_type
        string strategy_code
        string stop_mode
        string window_end
        float strategy_return_pct
        float max_drawdown_pct
    }
    review_strategy_results {
        int id PK
        int summary_id FK
        string trade_date
        float strategy_pct
        float stock_pct
        int position
    }
    review_strategy_trades {
        int id PK
        int summary_id FK
        string stock_key
        string trade_date
        string direction
        float price
    }
```

`review_strategy_summaries.stock_key` 是**逻辑关联**：它不指向任何表（没有标的表），只与文件目录 `bars/{stockKey}/` 对应，因此图中不画连线，避免被误读为外键。`stock_code` / `market` / `stock_type` 是从同一个键拆出的冗余列，用于展示、消歧与按类型筛选。

日结果表在图中只有 4 个业务列，这不是简化画法：它确实只存「这一天相对窗口首日的两个累计收益率与是否持仓」，身份全部指回汇总行（4.3.4）。

行情、复权事件、财务数据都不是数据库实体。它们与库的唯一连接点是批次表 `file_manifest`（本批写了哪些标的、各自哈希与行数）以及文件目录里的 `manifest.json`（该标的当前状态），两者互为索引：

```mermaid
flowchart LR
    B["review_import_batches<br/>file_manifest: stockKey / stockType / sha256 / rows / dataStart / dataEnd"]
    S["DATA_DIR/review/bars/{stockKey}/"]
    BF["bars.csv.gz<br/>全历史不复权日线（个股与指数同构）"]
    BM["manifest.json<br/>batchId / stockType / sha256 / rowCount / 区间"]
    BA["corporate_actions.csv.gz<br/>除权除息事件（仅个股）"]
    FD["DATA_DIR/review/fundamentals/{stockCode}/<br/>ytd.csv.gz（f000–f657） / ext.csv.gz / manifest.json（仅个股）"]
    G["计算引擎<br/>ReviewStore 加载 → 等比复权（指数跳过） → 指标 → 回放"]

    B -- "声明本批写了哪些标的" --> S
    S --- BF
    S --- BM
    S --- BA
    BM -- "batchId 回指批次" --> B
    BF -- "原始价日线（个股）/ 点位序列（指数）" --> G
    BA -- "复权因子（指数无此文件）" --> G
    FD -- "财务原始 658 列（本期策略不依赖，预留）" --> G
```

对账方向固定为三方：`file_manifest`（库）→ 目录（文件系统）→ `manifest.json`（文件）。三者一致才允许进入计算，不一致的判定与处理见 4.6.11 与 4.8。

### 4.7 迁移

- 当前最新迁移为 `141 live_tx_fee_components`（实现 `migrations.py:2276-2289`，注册 `migrations.py:2333`），新增 `142 review_tables`。
- 只新增 **6 张表**与索引，不改旧表；使用 `_has_table`（`migrations.py:35`）与 `_create_index_if_missing`（`migrations.py:68`）保证可重复执行。行情、复权事件、财务都不建表，因此迁移只做 DDL，没有数据搬迁。
- 142 尚未在任何环境执行过（复盘仍是设计阶段），因此结果侧两张表**按最终结构一次建好**，不写「先建汇总结果表、再补日表」的过渡脚本；`equity_curve` 列（4.3.5）不进入 DDL。

```python
def _m142_review_tables(conn: Connection) -> None:
    for ddl in (
        "CREATE TABLE IF NOT EXISTS review_import_batches (...)",
        "CREATE TABLE IF NOT EXISTS review_strategy_configs (...)",
        "CREATE TABLE IF NOT EXISTS review_runs (...)",
        "CREATE TABLE IF NOT EXISTS review_strategy_summaries (...)",
        "CREATE TABLE IF NOT EXISTS review_strategy_results (...)",
        "CREATE TABLE IF NOT EXISTS review_strategy_trades (...)",
    ):
        conn.execute(text(ddl))
    _create_index_if_missing(conn, "uq_review_batches_no",
                             "CREATE UNIQUE INDEX ... ON review_import_batches(batch_no)")
    _create_index_if_missing(conn, "uq_review_results_daily",
                             "CREATE UNIQUE INDEX ... ON review_strategy_results(summary_id, trade_date)")
    # 其余索引同理（4.4）
```

ORM 类追加到 `platform/persistence/models.py` 末尾，共 6 个类，命名与现有风格一致。**DDL 归属必须唯一：只在迁移 142 里建表建索引**——现有 `get_engine()` 是「先 `Base.metadata.create_all()` 再跑迁移」，在既有库上 6 张表会被 ORM 先建出来（带 ORM 生成的索引名），迁移里的 `CREATE TABLE IF NOT EXISTS` 随即变成空操作、`_create_index_if_missing` 还可能建出重复索引，验收第 1 条就验不到迁移。因此：① 迁移里显式 `CREATE TABLE` / `CREATE INDEX` 并校验列与索引集合；② 测试断言「空库迁移后」与「已有库迁移后」的表集合、列集合、索引集合完全一致且无重复；③ `create_all` 只对未登记的新库兜底，兜底后同样跑迁移。若后续版本要恢复标的级索引或改变结果粒度，只能新增迁移，不得修改 142。
