# 个股与指数复盘设计文档 · 评审报告（2026-12-11）

> **评审对象**：`stock-review-product-design.md`、`stock-review-design.md`（索引）与 01–07 分册、`stock-review-frontend-spec.md`，对照 `docs/prototype/index.html`
> **评审方式**：只读评审，不改文档、不改代码；文档引用的现有代码逐项实读核实
> **评审执行**：Trae CN（字节 Trae 国内版），会话「PanWatch 复盘设计文档评审」，2026-12-11 17:53–17:57，临时工作区 `C:\Users\fengfan\Documents\Trae-CN\temp_20261211_03`
> **本文来源**：原文只作为对话消息存在（Trae agent inbox 结果），**未落盘为文件**；本文件于 2026-12-14 从 Trae CN 渲染日志 `%APPDATA%\Trae CN\logs\20261211T152141\window1\renderer.log` 恢复，正文未做任何增删，仅把 `file:///F:/jyw/study/python/PanWatch/docs/...` 绝对链接改写为仓库内相对链接
> **结论概览**：严重 8 项（S1–S8）、中等 14 项（M1–M14）、轻微 15 项（L1–L15）

---

已完成只读评审（未修改任何文档或代码），逐份读了索引、01–07 分册、产品文档、前端规格与原型，并实际核对了 `instruments.py`、`paths.py`、`cn_symbol.py`、`kline_collector.py`、`migrations.py`、`database.py`、`strategy_catalog.py`、`backtest/metrics.py`、`stock_list.py`、`page-loaders.ts`、`test_architecture_boundaries.py`。

## 结论

改名本身（`instrument_*` → `stock_*`）在 8 份文档里已经做干净，没有残留的 `instrumentKey`/`review_instruments`；主要风险不在改名，而在**三处未验证的数据口径假设（指数价格、成交量单位、复权价格域）**和**两处跨文档直接冲突（`.day` 是否保留历史行、`is_best` 口径）**。这些会直接导致数值错误或静默丢数据，建议定稿前先修。

---

## 一、严重（会导致数据错误或静默丢数据）

**S1 指数 `.day` 价格「不 ÷100」与文档自身的格式表和示例矛盾，且极可能不成立**

- 位置：[03-parsers.md](stock-review-design-03-parsers.md#L29-L40) §6.2 L29-32 明确写 `open/high/low/close` **单位分**，L40 又说指数「点位（不 ÷100）」；[02-storage.md](stock-review-design-02-storage.md#L86-L90) L88、L220 同；产品 L87；[06](stock-review-design-06-test-acceptance.md#L18) L18 已把该假设写成断言。
- 问题：031 分 与「不除 100」互斥；02 L88 举的 `3421.55`（两位小数）只能由「分 ÷100」得到，若真「不除」，点位会是 342155 级。通达信 lday 对指数同样按 0.01 点存（pytdx 读指数也是 ÷100）。
- 影响：一旦按文档实现，指数点位放大 100 倍，图表纵轴、悬浮值、`stockPct` 的视觉基准全错；而现有校验（OHLC>0、单日 ±44%）抓不到。
- 建议：用真实 `sh000001.day` 做字节级验证（`struct.unpack('<IIIIIfII')` 看 close 量级），统一为 ÷100；解析器加价格量级 sanity check（指数 close 落在 500–20000）；06 L18 改为「真实样本 close 落在合理区间」。

**S2 成交量单位「股」与文档自己的示例相差 100 倍，实际应为「手」**

- 位置：[01](stock-review-design-01-data-model.md#L29) L29、02 L222、03 L34、产品 L86 均称「股，前端 ÷100 转手」；但 [05](stock-review-design-05-api.md#L187-L188) L187 的 `volume=1,177,237`、`amount=4.421e9`、`close=37.28` 反算：`amount/close ≈ 1.186 亿股 ≈ volume×100`；02 L196 指数示例 `412e9/(312e6×100)=13.2 元/股` 也只在「手」下合理。
- 影响：按「股」入库则成交量小 100 倍；若真按「手」入库而前端再 ÷100，又小 100 倍。产品验收 #13「成交量单位正确」无法判定。
- 建议：实测确认；在解析器加交叉校验 `amount ≈ volume × 均价`（个股，误差 >5% 报 `unit_mismatch`），以校验结果定单位；01 L29 与前端换算口径同步改。

**S3 复权价与原始价混用于股数、净值、止损，会产生假亏损与假止损**

- 位置：[04-strategy.md](stock-review-design-04-strategy.md#L84-L99) L84（指标/曲线复权，成交价/`current_entry_price` 原始）、L91（`floor(cash/price/100)*100` 用原始价）、L99（`equity = cash + shares × 复权收盘`）、L95（止损：收盘价 ≤ 建仓价×(1−ratio)）。
- 问题：①买入用原始价、估值用复权价，建仓当天净值立即低于 1，跌幅≈(1−复权因子)，分红越多失真越大；②止损两端价格域不同（或同为原始价），除权日原始收盘腰斩会立即触发 10% 止损；③`return_pct`（01 L227）同理失真。
- 建议：显式区分「计算域/展示域」：`entry_price_adj` 用于股数与止损比较，`price` 仅展示；股数按复权价取整、止损用复权收盘比较、`return_pct` 用复权价差；文档写明每个字段的价格域。

**S4 指数净值定义自相矛盾：「卖出回到 1.0」会抹掉全部累计收益**

- 位置：04 L92（`equity_t = 点位_t / 建仓点位`；**卖出回到 1.0**）与 L99（`equity = cash + shares × 收盘`，指数 `shares=0` 时 `equity=cash`）互斥。
- 影响：指数曲线每次卖出后归零，累计收益、最大回撤、夏普全错，且与 06 L29/L115 验收口径不符。
- 建议：指数按「1 份 = 1/建仓点位」建模，卖出后 `shares=0`、`cash=当时市值`，净值连续；删掉「回到 1.0」，并明确指数 `equity` 与个股同公式。

**S5 `.day` 覆盖语义：03 与产品文档直接冲突，存在静默截断历史的风险**

- 位置：[03](stock-review-design-03-parsers.md#L174-L175) §6.10 L174（`.day` → `replace`，「整份重建」）、L175（只有 `merge` 才读旧文件合并）；而产品 §4.4 L287 明确「本批没有的历史行**保留**（不删除）」，03 L102、02 L221 又按「合并后序列」重算 `prevClose`。
- 影响：客户端未下载全历史（首次安装最常见）时上传的 `.day` 只有近几个月，`replace` 会删掉历史、缩短窗口、「近一年」变几个月，且没有 `deleted_count` 提示。
- 建议：统一为「文件重建 = 旧行 ∪ 新行」；仅当上传区间完整覆盖现有 `[dataStart, dataEnd]` 才允许 `replace`；预览增加「历史将被截断 N 行」的阻断/确认，批次表加 `deleted_count`。

**S6 gbbq 是全市场文件，按「影响标的」写事件会造出大量只有事件的目录，并被对账判为孤儿**

- 位置：03 L54（只为 t=1 涉及的 `stockKey` 写事件）、L156（staging 写事件目录）；索引 D3 L44「事件与 bar 同生命周期」；02 L488（对账只查 `bars/{key}/` 的 manifest）、L492（目录存在但无 manifest → 孤儿）。
- 影响：gbbq 含全市场除权记录，等于给数千只从未上传行情的标的建目录；这些目录无 `manifest.json`、无 `row_count`/`sha256`，按 4.6.11 会被判孤儿甚至移入 `_orphan`，正是 D3 想避免的「事件在、行情没了」。
- 建议：事件只写入「本批或已存在 bars 的 key」，其余入待生效队列/全局事件文件，首次导入该标的行情时再落盘；或在 manifest 增加 `eventOnly` 状态并让对账识别。

**S7 `is_best` 口径三处不一致，最优策略与排行第一可能不是同一行**

- 位置：[01](stock-review-design-01-data-model.md#L199) L199「同一标的、**同一档位**比较」；产品 §5.8 L361「用各策略的**默认止损档位**那一行」；06 L120「最优策略 = 排行第一」；05 L53/L82/L90 的 `best` 又出现 `macd + normal`，与 04 L63（macd 默认 strict）矛盾。
- 影响：`is_best` 可能指向另一个档位的行，P1 最优策略列、P2 卡片、排行第一名三者不一致，验收无法判定。
- 建议：统一为「在每个策略默认止损档位这一横向切片里按 `strategy_return_pct` 取第一」；05 示例改 `macd + strict`；01 L199 与 06 L120 同步措辞。

**S8 gpcw 按「指数代码」跳过会把 000001 / 000016 这类同码股票误伤**

- 位置：03 §6.4 L74-75（指数行值为全 0/空，按 4.6.1 判定为 index 后跳过）。
- 问题：gpcw 无市场前缀，`000001` 既是上证指数又是平安银行，`000016` 既是上证 50 又是深康佳A；按代码判指数会丢平安银行，或把全 0 的指数行写进平安银行切片。
- 建议：改为「整行全 0/全 NaN → 丢弃」，不按代码判类型；再与 `bars/` 或清单交叉校验；补一条合成用例。

---

## 二、中（会返工或显著影响性能/契约）

| # | 位置 | 问题与影响 | 建议 |
|---|---|---|---|
| M1 | 04 L82、L121、L128；01 L269；06 L34/L116 | 每天新增一个交易日就整体前移窗口，全市场重建 2,430 万行（97,200 条汇总级联删 + 重插），单库约 2 GB，WAL 膨胀与耗时不可控；06 只测「1 只 × 4,500 行」，没有全市场基线 | 日结果改为相对固定锚点的累计值并 append-only；或窗口固定到「上一年最后一个交易日」只在跨年重建；补 5400×18×250 规模测试与耗时上限 |
| M2 | 01 L251-253、L258；05 L22 | 列表默认排序是 `is_best=1 ORDER BY strategy_return_pct DESC`，而 `ix_rank`/`ix_type` 都以 `strategy_code+stop_mode` 等值为前缀，全都用不上；`board` 不入库，板块/名称筛选只能全量取 97,200 行到内存后再分页 | 加 `(stock_type, is_best, strategy_return_pct DESC)` 索引或单独存 best 指针表；文档明确「board/名称在内存过滤后再分页」 |
| M3 | 02 L416-417 vs L488；05 L22 | 归档后读取「对上层透明」，但对账只看 `bars/`、列表标的集合也只取 `bars/`∩批次 → 归档标的被标 `data_missing`、从列表消失，汇总行成孤儿 | 统一「活跃集合 = bars/ ∪ _archive/」；对账区分 `archived` 与 `missing` |
| M4 | 02 L432 | 「`os.replace` 对已打开句柄无影响（读到旧 inode）」只对 Unix 成立；Windows 目标平台下目标被打开会抛 `PermissionError`，而读路径正是整文件读取 | 改为「Windows 需关句柄或 ReplaceFile，占用时重试并回滚批次」；读侧加读锁/退避 |
| M5 | 04 L100；索引 C1 L71；05 L247 | 04 要「复用 `backtest/metrics.py`」，与 C1「不 import modules/strategy」和 05「review 不跨模块导入」冲突；且 `test_architecture_boundaries.py` 实际只拦 `modules/*/{models,repository,api}`，`backtest.metrics` 不会被拦，约束是纸面的 | 与 indicators 一样把 `total_return/max_drawdown/sharpe` 下沉到 platform（如 `platform/analytics`），backtest 改为调用；或明确允许纯函数跨模块并同步 ARCHITECTURE.md 与边界测试 |
| M6 | 01 L393；索引 C2 L72、L87；`database.py` | 文档称「表创建由迁移负责，create_all 只做新库兜底」，实际 `get_engine()` 先 `Base.metadata.create_all()` 再跑迁移。既有库上 6 张表会先被 ORM 建出（含 ORM 索引名），迁移 142 的 `CREATE TABLE IF NOT EXISTS` 变成空操作，`_create_index_if_missing` 可能建出重复索引；验收 #1 实际验的不是迁移 | 统一 DDL 归属；迁移里显式校验列/索引并断言「空库与既有库迁移后表与索引集合一致、无重复」 |
| M7 | 01 L198；05 L231；前端 L226/L316/L678；06 L26/L107；07 L44 | `dataQuality` 有三套词表：库里 5 态（含 `insufficient`）、接口/前端 4 态（**缺 `insufficient`**）、对账 `missing`、Q31 又出现 `gap`。04 L101 的「指标窗口不足」正好落在缺失的那一态 | 定一份枚举（建议 `insufficient` 进 4 态，`missing` 仅作对账内部值映射到 `data_missing`），Q31 的 `gap` 删除 |
| M8 | 05 L54 vs L116；L150-160 | 同一标的、同一窗口 `stockReturnPct` 一处 −38.73、一处 +38.73；preview 示例 `stockCount=8` 但只列 2 个 `.day`，`sz000060` 错误项又不在 `files[]` | 示例统一取自一次真实运行输出；`files[]` 与 counts 必须自洽 |
| M9 | 前端 L222/L757/L774 vs 05 L53 | 前端强依赖 `best.displayName`，但 `/stocks/{stockKey}` 的 `best` 没有该字段（`/summary` 有） | 两个 best 都补 `displayName`，或前端明确从 `strategies[]` 反查并在 9.2 标注 |
| M10 | 产品 L315 vs 产品 L171；前端 3.2；原型 | 产品 §4.5 要求「数据状态」筛选，但 §4.1 的筛选行、前端规格与原型都没有（API 已支持 `dataQuality`） | 二选一：补筛选行 + 9.1 参数；或删掉 §4.5 这一行 |
| M11 | 04 L90-96；06 L29 | 回放未建模涨跌停/一字板：次日开盘一律成交，科创板/创业板 20%、ST 5% 差异也未体现，系统性高估收益；且没有对应 Q 项 | 至少加「开盘价触及涨停则顺延」，或显式列为已知限制并在页面标注 |
| M12 | 04 L91；01 L224 | 「100 股整数倍」对 688/689（最低 200 股、1 股递增）和北交所（100 股起、1 股递增）不成立 | 按 `board` 分别取整 |
| M13 | 04 L86；03 L119 | 复权因子用「除权日前一交易日收盘」，但未定义该日停牌/缺失、`P₀≤0` 时的处理，除零会中断整批 | 取「事件日前最后一个有行情的交易日」，无则跳过并记警告 |
| M14 | 索引 L89；05 L76；Q40 | 现有 `stock_list.py` 实际是 A 股 + ETF + 北交所 + **港股 + 美股**，且**不含指数名称**；因此 `displayName:"上证指数"` 永远补不出来，示例与 Q40 冲突 | 更新描述；指数名称要么新增来源（Q40 扩写），要么示例改为 `null` 并展示 8 位键 |

---

## 三、轻微（编辑/索引类，建议随修订一起清）

| # | 位置 | 问题 |
|---|---|---|
| L1 | 02 L3、L16 | 仍写「库里只保留 5 张业务表」、版本 v0.4（01/04/05/06/07/索引为 v0.5，产品 v0.6）；02、03 未随 D18 与改名升版，「哪份权威」失去依据 |
| L2 | 产品 L90 | `f000`–`f658` 应为 `f000`–`f657`（658 个值下标 0..657），与 06 L111、05 L199 不一致 |
| L3 | 07 L6；索引 L32 | 07 缺 Q43–Q46，却声称「与产品 §10 一一对应」；索引仍写「Q1–Q42」 |
| L4 | 06 L99 | 「与产品第 9 节逐条对应」不成立：产品 35 条、06 21 条，建议改成「覆盖映射表」 |
| L5 | 产品 L200；Q1 L476 | 排行列仍列「近一期收益率（待确认）」，Q1 已定「暂不展示」 |
| L6 | 产品 L172 vs 前端 3.3 | 产品列表列无「数据状态」，前端规格新增了该列，需定稿 |
| L7 | 索引 D6 L47 | 「一条按日序列」未随 D18 改为「每交易日一行」 |
| L8 | 03 L175 vs 产品 L257 | 03 保留「CSV 兜底 merge 路径」，产品已说「CSV 不承诺」，属死规格 |
| L9 | 03 §6.12；产品 L313 | `board="其他"`（北交所）在筛选里没有任何入口 |
| L10 | 02 L466 vs L417 | 「仅保留近三年 405 万行」与「不按年份裁剪」「只留最新一次」三种口径并存 |
| L11 | 前端 6.3 vs 12.4 | 同一上传场景一处写 144 条、一处 162 条 |
| L12 | 05 L34 | 「displayName 不由库提供」只适用于标的名，策略名来自 `review_strategy_configs.display_name`，措辞易误读 |
| L13 | 01 L34 | 枚举举例里的 `holdings` 在全文无出处（实际是 `holding`/`flat`） |
| L14 | 原型 | 原型仍是「9 只个股」版本：无指数行/徽标、无类型 chips、无数据状态筛选，不能作为 P1 验收参照 |
| L15 | 05 L244 | `page-loaders.ts:3-34` 实际相关区间是 3-20（loaders）与 43-60（matchers） |

---

## 四、代码引用核实（逐项实读）

| 文档引用 | 实际 | 结论 |
|---|---|---|
| `instruments.py:6-16` `infer_asset_type` | 6-16，仅 stock/etf | 准确 |
| `paths.py:10-13` | `DATA_DIR/STOCKS_DIR/SNAPSHOT_DB_PATH/LOG_DIR` | 准确 |
| `cn_symbol.py:6-19` | `000001`→SZ、`399001`→SZ，`6xx`→SH | 准确，C6 结论成立 |
| `kline_collector.py:179-322` | `_calculate_ma:179`、`_ema:185`、`_calculate_macd:226`、`_calculate_kdj:267`、`_calculate_boll:305`；MA/BOLL 只回末值，EMA/MACD/KDJ 已回序列 | 基本准确（04 L105 说「BOLL 只返回最后一天」对，但「需扩成整条序列」只对 MA/BOLL 成立） |
| `migrations.py:35/68/2292`、`2276-2289`、`2333` | 全部对上；最新 141 | 准确 |
| `database.py:30-38` | `DB_PATH:21`、engine `30`、`busy_timeout:34`、`foreign_keys:47` | 准确（L47 未被引用，但 FK 级联依赖它） |
| `strategy_catalog.py:84-134` | `ensure_strategy_catalog()` 84-134 | 准确 |
| `importer.py:354` dry-run、`api` 303-311 | 存在 | 准确 |
| `backtest/metrics.py` | `total_return/max_drawdown/sharpe/win_rate` 存在；回撤返回正数、样本标准差、252 日年化 | 口径与文档一致 |
| `test_architecture_boundaries.py` | 只拦 `modules/*/{models,repository,api}` | **不拦 `backtest.metrics`**，05 L247「无需改动」看似成立，实则约束未被测试覆盖（见 M5） |
| `stock_list.py` | A 股 + ETF + 北交所 + 港股 + 美股，**无指数名** | 索引 L89 描述不全（见 M14） |

---

## 五、建议修复顺序（不改文档，只给优先级）

1. 先用真实文件把 S1（指数价格）、S2（成交量单位）字节级验掉——这两条决定解析器与验收断言，越晚改代价越大。
2. 再定 S3/S4 的价格域与指数净值公式——这是回放引擎的核心数学，定错会污染全部结果与两张表。
3. 然后锁 S5（覆盖语义）、S7（is_best 口径）、S6（事件目录），三者都涉及「哪份文档为准」，建议在索引里各补一条 D 决策后统一回改 02/03/04/05/06。
4. 最后处理 M1/M2 的容量与索引，以及 M7/M8/M9 的契约枚举与示例自洽，再做一次「示例即真实输出」的回归校对。
