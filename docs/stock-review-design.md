# 个股与指数复盘（招商证券数据）设计文档

> **版本**: v0.7
> **日期**: 2026-12-14
> **状态**: 设计阶段，已完成只读评审并按结论修订（2026-12-11 评审 → v0.6 修订）；v0.7 追加两份增补设计（上传自动化、列表与总分策略），本文不含任何代码改动
> **关联文档**: [stock-review-product-design.md](./stock-review-product-design.md)、[stock-review-frontend-spec.md](./stock-review-frontend-spec.md)、[评审报告](./stock-review-design-review-20261211.md)、[上传自动化设计](./stock-review-upload-automation-design.md)、[列表与总分策略设计](./stock-review-list-and-score-strategy-design.md)
>
> 本文是整套设计的**索引与总览**（8 份分册 + 2 份增补，见 §0 文档地图）：只保留定位、关键决策、架构约束与总体设计；完整内容覆盖数据模型（6 张表 + 行情 / 财务 / 复权事件文件）、策略扩展点、上传解析与计算保存流程、接口与前端衔接。数据格式依据对招商证券客户端 `vipdoc` 的实证分析（产品文档 1.5 节），界面依据 7 张截图；无证据处标注「待确认」，对应产品文档第 10 节的 Q 编号。
>
> v0.4 两处口径变更：**指数纳入**（目录改用 `stockKey` 命名空间，`sh000001` 与 `sz000001` 不再冲突，见 4.6.1）；**`gpcw` 658 个下标不做语义映射**，按原始下标全量落盘，字段含义核对降为后续项（Q34，见 4.6.6）。Q41、Q42 为本版新增。
>
> v0.5 一处粒度变更：**策略结果按日一条**——`review_strategy_results` 每行 = 标的 × 策略 × 止损档位 × 交易日，区间汇总独立成 `review_strategy_summaries`（D18、01-data-model §4.3.4–4.3.5），表数量由 5 张变 6 张；曲线读日序列、排行读汇总，作用域与体量见 Q47。
>
> v0.5 命名变更：全模块统一为 **stock 口径**（`stock` = 证券标的，含指数），`instrument_*` / `instrumentKey` 等旧名全部废弃；新增模块为 `stocks.py` / `resolve_stock()`。新旧对照与同码区分规则见 [数据模型](stock-review-design-01-data-model.md) §4.1.1。
>
> v0.6 评审修订（2026-12-11 只读评审的落地）：新增 5 条关键决策 **D19–D23**——量纲（指数价格 ÷100、指数成交量为手）、价格域分离（复权价算股数与止损）、行情覆盖「旧行 ∪ 新行」、`is_best` 与排行同一切片、窗口固定锚点 + 日常增量。分册同步：01 v0.6、02 v0.6、03 v0.5、04 v0.6、05 v0.6、06 v0.6、07 v0.6、产品 v0.7、前端规格 v0.6。原评审报告见 [stock-review-design-review-20261211.md](./stock-review-design-review-20261211.md)（严重 8 / 中等 14 / 轻微 15，已逐条处理，详见 §0.1）。
>
> v0.7 功能增补：**上传两种触发**（手工 / 客户端机器任务）+ 上传前新鲜度校验 + 客户端联动降级链 + 上传后增量计算（D24、D25）；**列表改版**（9 主列 + 6 策略列、逐列排序、市场多选）；**新增总分策略**（D26，只做买卖两端切换 + 分值变化可见）。策略数 6 → **7**，单标的序列 18 → **21**，全市场日结果上界 2,430 万 → **2,835 万** 行。两份增补文档不占分册编号，见 §0 文档地图「增补 A / B」。分册同步：01 v0.7、02 v0.6（磁盘布局无变化）、03 v0.7、04 v0.7、05 v0.7、06 v0.7、07 v0.7、产品 v0.7、前端规格 v0.7。
>
> v0.7 增补修订（客户端联动，D27）：推翻「必须登录后自动补数」与「界面控件读不到」两条错误前提——实测 `TdxW.exe` 内嵌 `#32770` 标准对话框类名与「盘后数据下载 / 开始下载 / 下载完毕.」等文本，`FindWindow` + `EnumChildWindows` + `GetWindowText` 可读可点；财务新鲜度改用 `vipdoc\cw\gpcw.txt`（服务端清单，`字节数 > 164` 的最大报告期）与本地 `.dat` 比对，不读界面即可判定。增补 A 升 v0.4（`.933` 命令直达 + `user.ini` 配置探测）；并对照 `tdx-research` 研究笔记修正 03 的 `gpcw` 文件头布局（报告期在偏移 2、条数 4 字节）。

---


## 0. 文档地图

本文是整套设计的**索引与总览**，只保留定位、决策与边界；具体到可实现的细节拆到下列文件。所有文件的章节号沿用原编号（`4.6.11` 永远指「数据文件存储」那一节），跨文件引用统一写成「[文件名](链接) §x.y」，不出现裸章节号；每份分册顶部有一行「章节归属」，按章节号即可定位到文件。

| # | 文件 | 承担内容 | 覆盖章节 |
|---|---|---|---|
| 0 | [stock-review-design.md](./stock-review-design.md)（本文） | 定位、关键决策 D1–D27、架构约束与可复用能力、模块职责与数据流总览、阅读顺序、评审处理台账 | §1–§3 |
| 1 | [stock-review-design-01-data-model.md](./stock-review-design-01-data-model.md) | 命名与单位约定、6 张表逐字段、索引与唯一键理由、结果侧容量估算、ER 图、迁移脚本 | §4.1–§4.5、§4.7 |
| 2 | [stock-review-design-02-storage.md](./stock-review-design-02-storage.md) | 目录命名空间与 `stockKey`、目录树、bars/actions/manifest/fundamentals 格式、生命周期、并发、损坏检测、容量、三方对账、加载、留存与幂等 | §4.6、§4.8 |
| 3 | [stock-review-design-03-parsers.md](./stock-review-design-03-parsers.md) | 数据来源边界、`.day` / `gbbq` / `gpcw` / `gpsh` 格式、行映射、校验、dry-run 预览、两阶段写入、覆盖合并、失效重算、板块判定 | §6 |
| 4 | [stock-review-design-04-strategy.md](./stock-review-design-04-strategy.md) | 策略接口与类型、注册表、7 个内置策略（含总分策略）、配置播种、计算语义（含指数口径）、指标复用 | §5 |
| 5 | [stock-review-design-05-api.md](./stock-review-design-05-api.md) | HTTP 接口、响应示例、前端路由与组件摘要、与现有模块的衔接 | §7–§9 |
| 6 | [stock-review-design-06-test-acceptance.md](./stock-review-design-06-test-acceptance.md) | 测试计划、风险与对策、实施顺序、验收清单 | §10–§13 |
| 7 | [stock-review-design-07-open-questions.md](./stock-review-design-07-open-questions.md) | Q1–Q56 待确认项与已落定结论（§14.1 收录 2026-12-11 评审关闭的 S1/S2/S5/S7/S8/M7） | §14 |
| 增补 A | [stock-review-upload-automation-design.md](./stock-review-upload-automation-design.md) | **上传触发**（手工 / 客户端机器任务）、可行性判断、上传前新鲜度校验、客户端联动与降级链、上传后增量指标计算、同步任务状态机 | 独立增补 |
| 增补 B | [stock-review-list-and-score-strategy-design.md](./stock-review-list-and-score-strategy-design.md) | **列表改版**（9 主列 + 6 策略列、逐列排序、市场多选）、**总分策略**（评分→买卖切换、分值变化日志、前后端一致性 fixture） | 独立增补 |

**建议阅读顺序**：本文（决策）→ 数据模型 → 文件存储 → 解析 → 策略 → API → 测试验收 → 待确认。

**与产品、前端文档的关系**：产品文档（[stock-review-product-design.md](./stock-review-product-design.md)）定范围与页面行为，前端规格（[stock-review-frontend-spec.md](./stock-review-frontend-spec.md)）定页面实现细节；两份文档引用设计时，一律指向上面 1–7 号文件的具体章节，不再指向本文。

### 0.1 评审处理台账（2026-12-11 评审 → v0.6 修订）

原评审 37 项，逐条处理结果如下。**已改**指文档口径已改；**已验证**指用真实数据/代码核实后写入结论；**保持**指评审判断不成立或维持原样并说明理由。

| 项 | 结论 | 处理位置 |
|---|---|---|
| S1 指数价格不 ÷100 | **已改 + 已验证**：指数同样 ÷100（`sh000001` 20261209 `363507` → `3635.07`） | D19、01 §4.1、02 §4.6.1/§4.6.3、03 §6.2/§6.6、06 §10、产品 §1.5 |
| S2 成交量单位 | **已改 + 已验证**：个股=股、指数=手，入库统一折股；示例值改为真实 117,723,680 | D19、01 §4.1、02 §4.6.3、03 §6.2、05 示例、产品 §1.5/§9 |
| S3 复权价与原始价混用 | **已改**：新增「价格域」口径，股数/止损/收益用 `price_adj`，原始价只展示 | D20、04 §5.5 |
| S4 指数净值「卖出回到 1.0」 | **已改**：卖出后净值连续，删除「回到 1.0」 | 04 §5.5 |
| S5 `.day` 覆盖语义冲突 | **已改**：默认「旧行 ∪ 新行」，覆盖才 `replace`，预览提示截断行数 + `deleted_count` | D21、03 §6.10、06 §10 |
| S6 gbbq 全市场事件造孤儿 | **已改**：只写「本批有行情或已有 bars」的标的，其余进 `events_pending.jsonl`；对账新增 `event_only` 状态 | 03 §6.3/§6.9、02 §4.6.11 |
| S7 `is_best` 三处不一致 | **已改**：统一定义为「各策略默认档位切片内第一」，示例档位改为 `strict` | D22、01 §4.3、05 示例、06 §13-20、产品 §5.8 |
| S8 gpcw 按代码判指数 | **已改**：改为「整行全 0/全 NaN 丢弃」，不按代码判类型 | 03 §6.4 |
| M1 每天全市场重建 | **已改**：窗口固定为「上一年最后一个交易日」锚点，日常只追加、跨年才重建；补全市场规模与耗时基线 | D23、04 §5.5/§5.7、06 §10 |
| M2 列表排序用不上索引 | **已改**：新增 `ix_review_summaries_best`；`board`/`q` 明确为内存过滤后分页 | 01 §4.4、05 §7 |
| M3 归档标的被判缺失 | **已改**：活跃集合 = `bars/ ∪ _archive/`，对账区分 `archived` / `missing` | 02 §4.6.7/§4.6.11 |
| M4 Windows `os.replace` 语义 | **已改**：Windows 下目标被占用会抛 `PermissionError`，改为短句柄 + 退避重试 | 02 §4.6.8 |
| M5 metrics 架构约束是纸面的 | **已改**：绩效下沉 `platform/analytics/metrics.py`，`backtest` 改为调用；边界测试改为真拦截 | 04 §5.5、05 §9、06 §10 |
| M6 DDL 归属 | **已改**：只在迁移 142 建表建索引，补「空库 vs 既有库一致」断言 | 01 §4.7 |
| M7 `dataQuality` 三套词表 | **已改**：统一五态（含 `insufficient`），`gap` 废弃 | 05 §8、07 Q31 |
| M8 示例不自洽 | **已改**：符号统一为 −38.73、preview 计数与 `files[]` 对齐、加「示例自洽约束」 | 05 示例 |
| M9 `best.displayName` 缺失 | **已改**：两个 `best` 都补 `displayName` | 05 示例 |
| M10 数据状态筛选没入口 | **已改**：筛选行补数据状态 chips、列表补数据状态列 | 产品 §4.1/§5.7 |
| M11 未建模涨跌停 | **已改**：开盘涨停不买、跌停不卖，顺延最多 10 个交易日 | 04 §5.5 |
| M12 科创板 200 股起 | **已改**：按板块取 `lot`，写进 `params_snapshot.lotRule` | 04 §5.5 |
| M13 复权因子 `P₀` 边界 | **已改**：取事件日前最后一个有行情的交易日，缺失/≤0 跳过并记 `adjust_warnings` | 04 §5.5 |
| M14 `stock_list.py` 描述不全 | **已改**：补北交所/港股/美股，注明不含指数名称 | 索引 §2.2 |
| L1 表数量与版本号 | **已改**：02 改「6 张业务表」并升到 v0.6 | 02 头部 |
| L2 `f000`–`f658` | **已改**：改为 `f000`–`f657` | 产品 §1.5 |
| L3 07 缺 Q43–Q46 | **已改**：补齐 Q43–Q46，索引改 Q1–Q47 | 07 §14、索引 §0 |
| L4 验收「逐条对应」不成立 | **已改**：改成覆盖映射表 | 06 §13 开头 |
| L5 近一期收益率残留 | **已改**：Q1 定「暂不展示」，列表删除该列 | 产品 §4.4/§10 |
| L6 数据状态列不一致 | **已改**：产品列表补该列，与前端规格对齐 | 产品 §4.1 |
| L7 D6 措辞 | **已改**：「一条按日序列」→「每个交易日一条」 | 索引 §1 D6 |
| L8 CSV 兜底死规格 | **已改**：CSV 兜底明确为同一合并路径，不再单独承诺 | 03 §6.10 |
| L9 北交所无筛选入口 | **已改**：板块 chips 补「其他」 | 产品 §4.1/§5.7、03 §6.12 |
| L10 保留策略三种口径 | **已改**：明确「文件只归档不裁剪」，「近三年」仅为容量对照 | 02 §4.6.10 |
| L11 上传条数 144/162 | **已改**：统一按 `totalCount × 6 × 3` 推导 | 前端规格 §6.3/§12.4 |
| L12 `displayName` 措辞 | **已改**：区分「标的名（外部字典）」与「策略名（配置表）」 | 05 §7 |
| L13 枚举示例 `holdings` | **已改**：改为 `holding` / `flat` | 01 §4.1 |
| L14 原型与现设计不符 | **已改**：原型标注为「v0.5 前的交互参考，不作为验收依据」 | 前端规格 §1、原型页脚 |
| L15 `page-loaders.ts` 行号 | **已改**：3–20（loaders）/ 43–60（matchers） | 索引 §2.2 |

## 1. 摘要与关键决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | 新增业务模块 `src/modules/review/`，不改写现有 `strategy` 模块 | 复盘是独立产品能力（文件导入、原始数据留存、结果物化）；`strategy` 服务选股打分，口径不同。符合 `src/ARCHITECTURE.md` 的模块所有权规则 |
| D2 | 逐行日线**不入库**，按 `stockKey` 目录存 gzip CSV 文件 | 用户明确要求；日线量大、只按标的整体读取、无 SQL 查询需求；文件比大表更易备份与追溯（详见 4.6） |
| D3 | 除权除息事件**不入库**，与行情文件同目录落盘（`corporate_actions.csv.gz`），计算时读取并做**等比前复权** | `.day` 是不复权价，页面要求「前复权」；等比复权保持收益率不变；事件天然属于某一标的，与它的 bar 同生命周期，放一起才不会出现「事件在、行情没了」 |
| D4 | 不建标的表，**名称不入库**：接口返回 `displayName` 由外部字典在读取时补齐，缺字典时只显示代码 | 关联字段统一 `stock_key`；名称会变、来源多样，落库即多一份需要同步的副本。标的覆盖面由批次清单推导（4.8） |
| D5 | 策略采用「接口 + 注册表 + 数据库配置」三层 | 新增策略不改页面、不改存储；配置层可启停、排序、覆盖参数与文案 |
| D6 | 每个「标的 × 策略 × 止损档位」物化**一条区间汇总 + 每个交易日一条日结果**，三档一次算完 | 页面切换档位只读库，不重算、不重新上传；汇总服务于排行（可按收益率排序），日序列服务于曲线（每个交易日一个点，见 D18） |
| D7 | 上传采用「预览（dry-run）+ 确认导入」两段式 | 复用实操盘导入的交互范式；二进制文件更需要预览暴露问题 |
| D8 | 指标计算下沉为 `platform/marketdata` 的公开纯函数 | 避免复制 MA/MACD/KDJ/BOLL 实现，复盘与 K 线摘要共用一套口径 |
| D9 | 默认「当日收盘确认信号、次日开盘全仓成交」 | 与现有回测内核「信号次日开盘入场」一致，避免未来函数；最终以 Q10 确认 |
| D10 | 前端三个路由 `/review`、`/review/:stockKey`、`/review/:stockKey/:strategyCode` | 与 `page-loaders.ts` 懒加载模式一致；页面细节交给前端规格文档 |
| D11 | 数据获取只做「人工上传客户端文件」；同机目录直读预留扩展；券商接口不做 | `.day` 由客户端登录补数，无公开数据 API；上传跨机器可用且可追溯（6.1） |
| D12 | 一只票的行情文件**整体归属一个批次**：上传任意该票文件即整文件重建，`batchId` 只写在文件头与 `manifest.json`（不设逐行列）；不同批次不混写同一文件 | 用户要求的「同一只票的历史 bar 只属于一个批次」在没有标的表时由文件级归属保证，不再依赖行级合并（4.6.3） |
| D13 | 每次成功写入后，受影响标的的 21 组结果（7 策略 × 3 档）标「待更新」并立即重算 | 页面永不展示与数据不一致的收益；失败时显式提示而非静默保留 |
| D14 | 目录一级分区为 `stockKey`：个股 = 6 位代码，指数 = `{market}{code}` 8 位（`sh000001` / `sz399001` / `bj899050`）；解析阶段按「市场 + 代码前缀」白名单区分个股 / 指数 / 基金 / 债券 | 用户要求指数纳入复盘；长度不同的键天然消解 `sh000001`（上证指数）与 `sz000001`（平安银行）的同码冲突，个股目录路径与旧版完全兼容（4.6.1） |
| D15 | 财务数据（`gpcw*.dat` 全市场年内累计、`gpsh*.dat` 个股扩展指标）**纳入上传与解析，同样只落文本文件、不入库** | 用户要求；财务按标的分片后与日线同构，读取简单，且避免大表 |
| D16 | `gpcw` 的 658 个下标本期**不做语义映射**：按 `f000`–`f657` 原始下标落盘、658 个值全量保留、不投影、不解释；字段含义核对列为后续项而非阻塞项 | 没有可靠字段表前猜映射会把数据错位写死；原始下标无损，将来可从 `uploads/` 的原始 `gpcw` 重放生成具名列（4.6.6） |
| D17 | 前端结构为「列表页 + 两层弹窗」：P2 第一层覆盖列表，P3 第二层叠加在第一层之上；两个路由是**可深链接的弹窗态**，前进 / 后退按层关闭 | 复盘要保留上下文（能看见从哪只标的、哪个策略进来，列表筛选与滚动位置不丢），独立页面会丢弃这些状态；接口不变，只改呈现与历史语义（见 [前端规格](stock-review-frontend-spec.md) 2.1、4.9、5.8） |
| D18 | 策略结果**按日一条**入库：`review_strategy_results` 每行 = 标的 × 策略 × 档位 × 交易日（新增 `trade_date`），区间汇总独立成 `review_strategy_summaries`；两者同事务写入并交叉校验；只保留最新一次 run 的、窗口内的日点 | 曲线要按日期取点、要能按日期防重；排行要每序列一行按收益率排序。一张表无法同时满足两种粒度。日点只覆盖评估窗口、且随重算整段重建，因此行数有上界而不随运行次数增长（01-data-model §4.4.1）；D2「逐行日线不入库」约束的是**原始行情**，本决策落库的是**计算结果**，二者不冲突 |
| D19 | **量纲**：指数 `.day` 价格同样按「分」存，解析时与个股一样 **÷100**；成交量个股为「股」、**指数为「手」**，入库统一折成股（指数 ×100） | 2026-12-11 评审 S1/S2 的结论，已用真实字节验证：`sh000001` 20261209 `close=363507` → `3635.07`；个股 `amount ÷ (close÷100) ÷ volume ≈ 1.00`，指数按「手」换算后成分股均价 15.8–22.5 元才合理。原文档「指数不 ÷100」与同一表格的「单位分」互斥 |
| D20 | **价格域分离**：股数取整、止损比较、收益计算一律用复权价 `price_adj`；原始价只用于成交展示与交易明细 | 评审 S3：用原始价买、用复权价估值，建仓当天净值就低于 1（跌幅≈1−复权因子）；除权日原始收盘腰斩还会误触发止损。同一份数据两套价格域必须显式命名 |
| D21 | 行情覆盖语义为 **「旧行 ∪ 新行」**，仅在新区间完整覆盖旧区间时才允许 `replace`，并在预览提示截断行数 | 评审 S5：客户端首次安装常只下载近几个月，`replace` 会静默删掉历史、把「近一年」缩成几个月，且没有任何提示 |
| D22 | **`is_best` 与排行同一切片**：在各策略「默认止损档位」这一横向切片里按 `strategy_return_pct` 取第一 | 评审 S7：原口径「同一档位内比较」会让 P1 最优列、P2 卡片、排行第一名指向三行不同结果 |
| D23 | 窗口起点用 **上一年最后一个交易日**做固定锚点：日常只追加当日行，**跨年才整序列重建** | 评审 M1：若每天整体前移一天，全市场 113,400 序列 × 250 点 ≈ 2,835 万行每天全删全插（约 2 GB + WAL 膨胀），耗时不可控 |
| D24 | 上传有两种触发：**手工**（浏览器选文件）与**任务**（客户端机器上的本地组件，浏览器只触发与看状态）；上传前先做新鲜度校验，只传差异文件 | 浏览器不能启动本地程序、不能枚举本地目录，纯浏览器方案不成立（[上传自动化](stock-review-upload-automation-design.md) §2.2）；没有新鲜度校验就会出现「上传成功但数据是旧的」 |
| D25 | 上传后**只补未计算日期**：`need ≤ 20` 天增量追加、已算日期逐值不变；`need > 20` 或跨年才整段重建 | 与 D23 同一动机；把「重算」从「整段重来」降级为「补差」，全市场日常更新才可接受 |
| D26 | 新增**总分策略**（`score_total`）：复用系统综合评分（−9~+9），只做 `score >= 3` 买 / `score <= -3` 卖两端切换，中间不动；评分实现下沉 `platform/analytics` 并与前端共享 fixture 锁一致性 | 用户要求「用现有总分、只算买卖切换」；两份实现必然漂移，靠 fixture 而不是靠人记得同步（[列表与总分策略](stock-review-list-and-score-strategy-design.md) §2.6） |
| D27 | 客户端联动**不需要交易登录**（盘后数据下载 / 专业财务数据只依赖行情主站）；下载入口是 `#32770` **标准 Win32 对话框**（「盘后数据下载」「开始下载」等文本可读可点）；但**控件只用于触发与确认状态，判断数据是否到位一律以 `vipdoc` 文件为准** | 原设计把「必须登录」「控件读不到」当既定事实，导致整条自动链路不可行；实测 `TdxW.exe` 内嵌 `#32770` 与对话框文本，两条都推翻。控件是渲染结果、版本一变就失配，文件才是事实（[上传自动化](stock-review-upload-automation-design.md) §4.1） |

---

## 2. 现状与约束

本节只写「新模块必须迁就的既有事实」，不复述方案。第 3 章给职责划分，第 4 章起给数据结构与文件格式。

### 2.1 架构约束

| # | 约束 | 依据（现有代码） | 对复盘的约束 |
|---|---|---|---|
| C1 | 依赖方向 `web → modules → platform`；`modules` 之间不得互相 import ORM、repository 或 router | `src/ARCHITECTURE.md`「依赖方向」；`tests/test_architecture_boundaries.py` 守卫 | 新建独立模块 `src/modules/review/`，不 import `modules/strategy`、`modules/live_trading`；指标、路径、数据库、代码判定一律走 `platform` |
| C2 | 单一 SQLite 引擎 + 集中迁移：表全在 `models.py`，版本号连续 | `src/platform/persistence/database.py:30-38`（`sqlite:///{DB_PATH}`，`busy_timeout=5000`）；`migrations.py:2292` 的 `MIGRATIONS`，当前最新 `141 live_tx_fee_components` | 6 张表追加到同一 `models.py`，迁移从 `142` 起；不新建 engine、不绕过迁移建表；写事务保持短，重计算不长时间持写锁 |
| C3 | 持久化文件只有一个根：`DATA_DIR` 优先，缺省 `PROJECT_ROOT/data` | `src/platform/runtime/paths.py:10-13` `get_data_dir()` | `uploads/`、`bars/`、`fundamentals/`、`_staging/` 全部挂在该根下，不引入第二个根、不新增环境变量（02-storage §4.6.2） |
| C4 | 运行时不加依赖，CSV 兜底才用已有 pandas | 现有依赖清单 | `.day` / gbbq / `gpcw` / `gpsh` 解析、gzip、zip、3DES 轮变换全部用标准库（03-parsers §6） |
| C5 | 指标实现不可复制：MA / EMA / MACD / RSI / KDJ / BOLL 目前是采集器内的私有函数 | `src/platform/marketdata/collectors/kline_collector.py:179-322`（`_calculate_ma` / `_ema` / `_calculate_macd` / `_calculate_rsi` / `_calculate_kdj` / `_calculate_boll`） | 按 D8 下沉为 `platform/marketdata/indicators.py` 的公开序列函数，`kline_collector` 改为调用；实现阶段一次完成，避免两套口径 |
| C6 | 现有市场判定不足以识别指数：`get_cn_exchange` 只看 6 位代码（`000001` 恒为 SZ、`399001` 也只是 SZ）；`infer_asset_type` 只有 `stock` / `etf` 且按名称猜 | `src/platform/marketdata/cn_symbol.py:6-19`；`src/platform/marketdata/instruments.py:6-16` | 类型必须由「`.day` 文件名的市场前缀 + 代码前缀白名单」确定（02-storage §4.6.1）；`cn_symbol` 只用于「手上只有 6 位代码」的兜底场景（名称查询、财务切片目录） |
| C7 | 接口为同步路由，长任务后置 + 轮询 | 现有 API 写法 | 导入与重算超过阈值（默认 200 个标的，03-parsers §6.11）转后台 `run`，前端轮询 `GET /review/runs/{runId}` |
| C8 | 前端按路由懒加载，页面在 `frontend/src/pages/`，文案走 i18n 命名空间 | `frontend/src/router/page-loaders.ts:3-34` | 新增 `review` 懒加载条目；路由仍是 3 个地址，但后两个是弹窗态而非独立页（D17，路由表见 05-api §8，页面细节见 [前端规格](stock-review-frontend-spec.md)） |

### 2.2 可复用的现有能力

| 能力 | 位置 | 怎么用 | 注意 |
|---|---|---|---|
| 交易所 / 代码判定 | `src/platform/marketdata/cn_symbol.py:6-19` | 个股兜底判市；板块细分的起点（03-parsers §6.12） | 不用于指数（C6） |
| 指标算法 | `kline_collector.py:179-322` | 下沉为序列函数供回放与副图共用（D8） | 现实现只返回「最后一个值」，需扩成整条序列并补测试 |
| 数据目录解析 | `src/platform/runtime/paths.py:10-13` | 复盘文件根目录 | 不缓存根路径以外的绝对路径 |
| 数据库会话与迁移 | `src/platform/persistence/{database,models,migrations}.py` | 6 张表、`142` 迁移、`get_db` 依赖 | 复用现有 Session 与 `server_default=func.now()` 风格 |
| 两段式导入的交互范式 | `modules/live_trading/importer.py:354`（`dry_run`）、`api/live_trading.py:303-311`（`POST /import/dry-run`） | 复用「先预览、再确认」的交互与错误呈现 | 只复用范式，不复用其 importer 代码与表（C1） |
| 标的名称来源 | `src/platform/marketdata/stock_list.py`（东方财富清单：**A 股 + ETF + 北交所 + 港股 + 美股**，缓存 `data/stock_list_cache.json`，TTL 7 天） | 读接口时补 `displayName`（D4、Q40） | **清单不含指数名称**（`stock_list.py` 实测无指数条目），指数名称需另找来源 → Q40；示例里的「上证指数」在补来源前只能是 `null` |
| 路由懒加载 | `frontend/src/router/page-loaders.ts:3-20`（loaders）/ `43-60`（matchers） | 新增 `review` 条目 | 页面不进入口 bundle |

### 2.3 现有缺口

| 缺口 | 现状 | 本设计补法 |
|---|---|---|
| 无逐行行情持久化 | `kline_collector` 只按请求取最近 K 线并短 TTL 缓存，没有十年历史与复权序列 | 文件型 `bars/`（02-storage §4.6.3） |
| 无结果物化 | `modules/strategy` 是即时打分，不保存历史收益与曲线 | 汇总表 + 日结果表 + 交易表（01-data-model §4.3.4、§4.3.5、§4.3.6） |
| 无财务消费方 | 项目不读 `gpcw` / `gpsh`，也没有 658 个字段的表 | 只留存、按原始下标落盘（D16，02-storage §4.6.6） |
| 无指数标的 | 页面与搜索以个股 / ETF 为中心，`infer_asset_type` 无 `index` | `stock_type` + `stockKey` 命名空间（D14，02-storage §4.6.1） |
| 无批次与审计 | 行情来自接口采集，没有「一次上传 = 一个快照」的概念 | 批次表 + `file_manifest`（01-data-model §4.3.1） |
| 无本地复权 | 依赖供应商复权价，本地既无事件也无算法 | gbbq 事件 + 等比前复权（D3，02-storage §4.6.5） |
| 无导入预览 | 采集失败只能翻日志，用户看不到「这次会写入什么」 | dry-run 预览（03-parsers §6.8） |

## 3. 总体设计

### 3.1 模块职责与依赖

```text
api/review.py ──► service.py ──┬──► parsers/    bytes → 结构化行
                               ├──► storage.py  目录 / 文件 / manifest / 对账
                               ├──► adjust.py   gbbq 事件 → 前复权序列
                               └──► engine.py   回放 ──► strategies/
                                        └──► platform/marketdata/indicators.py
```

| 层 | 职责 | 依赖 | 明确不做 |
|---|---|---|---|
| `api/review.py` | 路由、参数校验、DTO 映射、错误码（400 / 404 / 409） | `service.py` | 不读文件、不写 SQL、不算指标 |
| `service.py` | 批次编排（预览 / 导入 / 重算 / 对账）与**唯一的事务边界** | 下面四者 + `persistence` | 不解析二进制、不拼接路径 |
| `parsers/` | bytes → 行 + 元数据，纯函数 | 标准库 | 不写盘、不碰 DB、不做复权 |
| `storage.py` | 路径解析、staging、`os.replace`、manifest 读写、哈希与三方对账 | `runtime/paths.py` | 不做业务判断（不复权、不算收益） |
| `adjust.py` | gbbq 事件 → 等比前复权，给出 `adjustMode` 与复权序列 | `parsers/tdx_gbbq.py` | 不读写结果表 |
| `engine.py` | 按标的回放：信号 → 成交 → 净值 → 指标，产出汇总行、逐日结果行与交易行 | `strategies/`、`indicators.py`、`adjust.py` | 不提交事务（由 `service.py` 提交） |
| `strategies/` | 6 个内置策略，只产出信号与参数快照 | 指标序列 | 不读取文件、不写库 |
| `platform` | 指标、路径、数据库、代码判定 | 现有平台代码 | 不含复盘业务规则 |

两条硬约束：`parsers/` 与 `storage.py` 不 import SQLAlchemy；「先写文件还是先写库」的次序只由 `service.py` 决定（03-parsers §6.9）。

### 3.2 目录结构

```text
src/modules/review/
├── __init__.py
├── api/
│   ├── __init__.py
│   └── review.py            # 路由前缀 /review（05-api §7）
├── service.py               # 批次编排与事务边界
├── storage.py               # 目录、manifest、staging、对账
├── adjust.py                # 等比前复权
├── engine.py                # 回放与指标
├── stocks.py                # 白名单 + stockKey 解析（02-storage §4.6.1）
├── parsers/
│   ├── __init__.py
│   ├── base.py              # 解析结果结构、行校验
│   ├── tdx_day.py           # .day（cms_day_v1）
│   ├── tdx_gbbq.py          # gbbq（cms_gbbq_v1）
│   ├── tdx_gpcw.py          # gpcw（cms_gpcw_v1）；内置 FIELD_COUNT=658、FIELDS_VERSION="raw658_v1"
│   ├── tdx_gpsh.py          # gpsh（cms_gpsh_v1）
│   └── csv_fallback.py      # CSV 兜底（cms_csv_v1）
└── strategies/
    ├── __init__.py
    ├── registry.py          # 接口 + 注册表
    └── builtin.py           # 6 个内置策略
```

- `stocks.py` 是新建的纯函数模块（`resolve_stock(fileName) -> (type, code, market, key)`），**不复用**项目既有的 `platform/marketdata/instruments.py`：后者只区分 `stock` / `etf` 且按名称推断，无法消解 `sh000001` 与 `sz000001`（C6）。那个既有模块及其中的 `instrument` 字样属于已上线代码，不在本次改名范围内。
- 数据目录树（`uploads/` / `bars/` / `fundamentals/` / `_staging/` 的完整层级与一个真实标的的路径示例）见 02-storage §4.6.2，本文件不重复。
- 前端只在路由层新增 3 个地址（`/review` 列表、`/review/:stockKey` 第一层弹窗态、`/review/:stockKey/:strategyCode` 第二层弹窗态）；后两者不产生独立页面，页面文件与组件清单不在此重复，见 [前端规格](stock-review-frontend-spec.md) 与 05-api §8。

### 3.3 数据流

```mermaid
flowchart TD
    A["用户选择 .day / zip / gbbq / gpcw / gpsh"] --> B["POST /review/imports/preview<br/>内存解析，不落盘、不写库"]
    B --> C{"预览确认"}
    C -->|取消| A
    C -->|确认| D["POST /review/imports<br/>原始文件写 uploads/"]
    D --> E["解析并按 stockKey 分桶<br/>bars（个股 + 指数）/ fundamentals（仅个股）/ actions（仅个股）"]
    E --> F["写 _staging/{batchId}/（与正式目录同构）"]
    F --> G["单事务写批次与 file_manifest"]
    G --> H["os.replace 逐文件替换正式目录"]
    H --> I{"本批是否含 bars"}
    I -->|是| J["受影响 stockKey 标 stale<br/>engine 回放 → 汇总 + 逐日结果 + 交易入库"]
    I -->|否，纯财务| K["批次 succeeded，不建 run、不重算"]
    J --> L["页面读取：结果表 + bars 文件 + 指标序列"]
    K --> L
```

- 预览与导入是两条独立路径：预览只做解析与统计（03-parsers §6.8），不产生任何落盘副作用；导入才写 `uploads/` 与 staging。
- 「按 `stockKey` 分桶」同时覆盖个股与指数；指数只进行情桶，财务桶与事件桶对指数为空（02-storage §4.6.1）。
- 每一步失败都停在可恢复的位置：staging 可丢弃，正式目录只被整文件替换，批次状态（`imported` / `partial` / `failed`）是唯一事实来源（03-parsers §6.9、§6.10）。
- 页面读取不触发解析：`GET /review/summary` 读汇总表 + `bars/` 目录，`GET /review/bars/{stockKey}` 读行情文件并现算指标（05-api §7），曲线再按 `summary_id` 取逐日结果。
