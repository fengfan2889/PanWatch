# 个股与指数复盘（招商证券数据）设计文档 · 文件存储

> **版本**: v0.6　**日期**: 2026-12-14
> **本文件在整套设计中的位置**：第 3 份（共 8 份），文件型存储（行情 / 财务 / 复权事件）
> **上游**：[索引与总览](stock-review-design.md)（D2、D14、D16）、[数据模型](stock-review-design-01-data-model.md)（批次 `file_manifest` 与本文件目录一一对应）
> **下游**：[上传解析](stock-review-design-03-parsers.md)（本文件的格式由解析器生成）、[策略引擎](stock-review-design-04-strategy.md)（读取按本文件约定）、[API](stock-review-design-05-api.md)、[测试与验收](stock-review-design-06-test-acceptance.md)
> **v0.7 说明**：本版**磁盘布局无变化**——策略数 6 → 7、新增总分策略只影响库表与计算，`bars/` / `_archive/` / `actions/` / `fundamentals/` / `uploads/` 的目录与文件格式不变；唯一相关的是增量重算的判定输入（该标的 `.day` 最大交易日），读取口径见 [上传自动化](stock-review-upload-automation-design.md) §6。故版本号保持 v0.6。
> **v0.6 变更**（按 2026-12-11 评审修订）：① 指数价格同样 ÷100、指数成交量单位为「手」、入库统一折成股（S1/S2，§4.6.1/§4.6.3）；② 活跃标的集合改为 `bars/ ∪ _archive/`，对账区分 `archived` / `missing`（M3，§4.6.7/§4.6.11）；③ 对账新增 `event_only` 状态，承接 gbbq 孤儿事件（S6，§4.6.11）；④ Windows 上 `os.replace` 对已打开文件会抛 `PermissionError`，读侧缩短句柄、写侧退避重试（§4.6.8）；⑤ `gpcw` 按需切片只为有个股数据的标的生成 `ytd.csv.gz`，控制财务目录体量（§4.6.6）。
> **交叉引用约定**：章节号沿用原设计文档编号（如 `4.6.11`）；指向其他文件时写成「[文件名](链接) §x.y」，不写裸章节号。本文件不重复粘贴其他文件的表格与结论。
> **章节归属**：§1–§3 [索引](stock-review-design.md)｜§4.1–§4.5、§4.7 [数据模型](stock-review-design-01-data-model.md)｜§4.6、§4.8 [文件存储](stock-review-design-02-storage.md)｜§5 [策略引擎](stock-review-design-04-strategy.md)｜§6 [上传解析](stock-review-design-03-parsers.md)｜§7–§9 [API](stock-review-design-05-api.md)｜§10–§13 [测试与验收](stock-review-design-06-test-acceptance.md)｜§14 [待确认](stock-review-design-07-open-questions.md)

## 4. 数据文件存储（原第 4 章续）

> 本章是原第 4 章的后半部分，章节号保持 `4.6.x` / `4.8`；表结构、索引与 ER 图见 [数据模型](stock-review-design-01-data-model.md) §4.1–§4.5、§4.7。

### 4.6 数据文件存储（行情 / 财务 / 复权事件）

三类数据全部落文件、不入库：行情（`.day` 解析结果）、复权事件（`gbbq` 解析结果）、财务（`gpcw` / `gpsh` 解析结果）。库里只保留 **6 张业务表**（5 张原始 + 按日结果拆分出的汇总表，见 [数据模型](stock-review-design-01-data-model.md) §4.3），标的覆盖面由批次 `file_manifest` 推算。

#### 4.6.1 目录规则：`stockKey` 为一级分区

- 一级目录固定为 `stockKey`，**不带 `{sh,sz,bj}` 分区层**：
  - **个股**：6 位 `stockCode`，如 `601138`、`000001`（平安银行）；
  - **指数**：`{market}{code}` 8 位，如 `sh000001`（上证指数）、`sz399001`（深证成指）、`bj899050`（北证50）。
- 两种键长度不同（6 位 / 8 位），字符串层面永不相等，因此 `sh000001` 与 `sz000001` 天然分居两个目录。
- 进入目录前必须先按「文件名市场前缀 + 代码前缀」白名单判定类型：

| 类型 | 判定规则 | 处理 |
|---|---|---|
| 个股 `stock` | `sh` + `600`/`601`/`603`/`605`/`688`/`689`；`sz` + `000`/`001`/`002`/`003`/`300`/`301`；`bj` + `43`/`83`/`87`/`88`/`920` | 入库；`stockKey` = 6 位代码 |
| 指数 `index` | `sh` + `000`；`sz` + `399`；`bj` + `899` | 入库；`stockKey` = `{market}{code}` |
| 基金 / 债券 | `sh` + `5`（基金）/ `11`·`12`（债券）；`sz` + `1`（基金、债券） | 本期仍排除：`file_manifest[].status="ignored"`，不解析、不落盘（Q42） |

- 白名单是目录规则的**前提**，不是可选项：去掉它，`sh000001.day` 会被当成 6 位代码 `000001`，与平安银行互相覆盖。
- 判定不中的代码（如 `sh900001`）同样记 `ignored`，预览写明「非个股、非指数」，不猜测类型。

**`000001` 同码冲突结论**

`sh000001` 是上证指数，`sz000001` 是平安银行，6 位代码完全相同。本期采用 **`stockKey` 命名空间**：个股键是 6 位代码，指数键是 `{market}{code}` 8 位。两者落在不同目录，同一代码不再互相覆盖，个股目录路径与上一版完全一致（`bars/000001/` 仍是平安银行）。

| 候选方案 | 取舍 | 结论 |
|---|---|---|
| **`stockKey` 命名空间（个股 6 位 / 指数 8 位）** | 一条规则同时容纳个股与指数；个股路径不变，旧文件零迁移；读取方只需拿到 `stockKey` 就能定位目录；代价是库里同时有 6 位 `stock_code` 与 8 位 `stock_key`，读文件前要先用 key | ✅ 采用 |
| 目录保留市场层（`bars/{market}/{code}/`） | 能容纳所有类型；但与「以代码为一级目录」的要求冲突，且所有个股路径都要迁移，已上传文件全部失效 | ❌ |
| 指数加后缀（`bars/000001.index/`） | 也能消歧；但后缀与代码混在一个字符串里，排序、搜索、外部字典匹配都要先剥后缀，且丢掉市场（`000001` 在沪深都存在） | ❌ |
| 全部代码加市场前缀（`bars/sh600000/`） | 语义最直白；但破坏「个股 6 位代码」约定，与现有 `stock_symbol` 口径、`cn_symbol.py` 全部不一致，跨模块比较都要改写 | ❌ |

`manifest.json` 保留 `market` 与 `stockType`，用途只有三个：

1. **校验**：目录名必须等于 `manifest.stockKey`，且 `stockType` / `market` 与白名单推断一致；
2. **排查**：同一代码在不同市场出现时，能立刻定位来源文件；
3. **迁回**：归档恢复时能还原原始文件名（`sh601138.day`）。

**兜底**：若同一 `stockKey` 在本批出现两种类型或两个 `market`（白名单下不应发生），整批拒绝并返回 `REVIEW_STOCK_CONFLICT`，不写任何文件——宁可失败也不让两只证券互相覆盖。

**指数与基金代码核对表**（用于验证白名单不漏、不误伤）

| 代码 | 市场前缀 | 标的 | 类型 | `stockKey` | 本规则结果 |
|---|---|---|---|---|---|
| `000001` | `sh` | 上证指数 | 指数 | `sh000001` | 入库 → `bars/sh000001/`，不产生财务目录 |
| `000001` | `sz` | 平安银行 | 股票 | `000001` | 入库 → `bars/000001/` |
| `000002` | `sz` | 万科A | 股票 | `000002` | 入库 |
| `000016` | `sh` | 上证50 | 指数 | `sh000016` | 入库 |
| `000300` | `sh` | 沪深300 | 指数 | `sh000300` | 入库 |
| `000688` | `sh` | 科创50 | 指数 | `sh000688` | 入库 |
| `000852` | `sh` | 中证1000 | 指数 | `sh000852` | 入库 |
| `000905` | `sh` | 中证500 | 指数 | `sh000905` | 入库 |
| `399001` | `sz` | 深证成指 | 指数 | `sz399001` | 入库 → `bars/sz399001/` |
| `399005` | `sz` | 中小100 | 指数 | `sz399005` | 入库 |
| `399006` | `sz` | 创业板指 | 指数 | `sz399006` | 入库 |
| `399300` | `sz` | 沪深300（深市代码） | 指数 | `sz399300` | 入库 |
| `399905` | `sz` | 中证500（深市代码） | 指数 | `sz399905` | 入库 |
| `899050` | `bj` | 北证50 | 指数 | `bj899050` | 入库（标的名以外部字典为准） |
| `510300` | `sh` | 沪深300ETF | 基金 | — | `ignored`（Q42） |
| `159915` | `sz` | 创业板ETF | 基金 | — | `ignored` |
| `600000` | `sh` | 浦发银行 | 股票 | `600000` | 入库 |
| `300750` | `sz` | 宁德时代 | 股票 | `300750` | 入库 |
| `688981` | `sh` | 中芯国际 | 股票 | `688981` | 入库 |
| `920xxx` | `bj` | 北交所股票 | 股票 | `920xxx` | 入库（标的名以外部字典为准） |

结论：个股走 6 位键、指数走 8 位键，两个集合在字符串层面互斥；`sh000001` 与 `sz000001` 同时入库也不会互相覆盖。

**指数有没有日线之外的特殊数据**

| 项 | 结论 |
|---|---|
| 复权事件 | **没有**。指数不除权、不派息，`gbbq` 里也没有指数记录 → 指数目录不生成 `corporate_actions.csv.gz`，`adjustMode` 恒为 `none` |
| 财务数据 | **没有**。`gpcw` / `gpsh` 主体是个股（`gpcw` 里也存在指数代码行，但都是全 0 或空值）→ 指数目录不生成 `fundamentals/` |
| 成分股 / 权重 | **没有**。客户端 `vipdoc` 只有行情与财务两类文件，不含成分股名单、权重、行业归属；本期不提供「按指数选成分股」能力 |
| 点位口径 | `close` 即收盘点位（如 `3421.55`），`open` / `high` / `low` 同理。**`.day` 里指数同样按 0.01 点存（即「分」），解析时与个股一样 ÷100**：实测 `sh000001` 20261209 记录 `close=363507` → `3635.07`，若「不 ÷100」会得到 363507 级点位。共用同一份 `.day` 结构与同一个解析器，只在类型上分支 |
| 成交量 / 成交额 | 有值，是成分股汇总，但**汇总口径未文档化**（是否含全部成分股、是否含大宗交易）→ 原样保存，不展示、不参与计算（Q41）。注意量纲：**指数 `volume` 是「手」，个股是「股」**，入库统一折成股（指数 ×100） |
| `.day` 结构 | 与个股相同：32 字节/条、无文件头 → `bars.csv.gz` 列完全一致，仅 `stockType` 不同 |

#### 4.6.2 完整目录树

```text
DATA_DIR/review/
├── uploads/                                  # 原始上传文件，只增不删
│   └── 2026/12/
│       ├── 12_3f9a1c2e_sh601138.day           # {batchId}_{sha8}_{原文件名}
│       ├── 12_3f9a1c2e_sz000060.day
│       ├── 12_3f9a1c2e_sh000001.day           # 上证指数：与平安银行同码、不同 stockKey
│       ├── 12_7b21d0aa_lday.zip                # 整目录 zip，解包后逐文件入库
│       ├── 12_9c4e51f0_gbbq                    # 复权事件
│       ├── 12_a1b2c3d4_gpcw20260930.dat        # 全市场财务（一个报告期一个文件）
│       └── 12_d5e6f7a8_gpsh601138.dat          # 个股扩展指标
├── bars/                                     # 行情，一级目录 = stockKey
│   ├── 000001/                                # 平安银行 sz000001（个股，6 位键）
│   │   ├── bars.csv.gz
│   │   ├── corporate_actions.csv.gz
│   │   └── manifest.json
│   ├── 000060/                                # 中金岭南 sz000060
│   │   ├── bars.csv.gz
│   │   ├── corporate_actions.csv.gz
│   │   └── manifest.json
│   ├── 300750/                                # 宁德时代 sz300750
│   ├── 600000/                                # 浦发银行 sh600000
│   ├── 601138/                                # 工业富联 sh601138
│   │   ├── bars.csv.gz
│   │   ├── corporate_actions.csv.gz
│   │   └── manifest.json
│   ├── 688981/                                # 中芯国际 sh688981
│   ├── sh000001/                              # 上证指数（8 位键；无 corporate_actions、无 fundamentals）
│   │   ├── bars.csv.gz
│   │   └── manifest.json
│   └── sz399001/                              # 深证成指（8 位键）
│       ├── bars.csv.gz
│       └── manifest.json
├── fundamentals/                             # 财务，一级目录 = 个股 stockCode（指数无财务）
│   ├── 000001/
│   │   ├── ytd.csv.gz                          # 年内累计财务，f000–f657 全字段（4.6.6）
│   │   ├── ext.csv.gz                          # 个股扩展指标序列
│   │   └── manifest.json
│   └── 601138/
│       ├── ytd.csv.gz
│       ├── ext.csv.gz
│       └── manifest.json
├── _staging/                                 # 写入中间态，与正式目录同构
│   └── 12/
│       ├── bars/
│       │   ├── 601138/{bars.csv.gz, corporate_actions.csv.gz, manifest.json}
│       │   ├── 000060/{bars.csv.gz, corporate_actions.csv.gz, manifest.json}
│       │   └── sh000001/{bars.csv.gz, manifest.json}
│       └── fundamentals/
│           └── 601138/{ytd.csv.gz, ext.csv.gz, manifest.json}
├── _archive/                                 # 整标的归档（Q28）
│   └── 2024/601138/{bars.csv.gz, corporate_actions.csv.gz, manifest.json}
└── _orphan/                                  # 对账发现的孤儿目录，待人工确认
    └── 20261211/300999/
```

真实路径示例（`DATA_DIR` 由 `src/platform/runtime/paths.py:10-13` 解析）：

```text
{DATA_DIR}/review/bars/601138/bars.csv.gz
{DATA_DIR}/review/bars/601138/corporate_actions.csv.gz
{DATA_DIR}/review/bars/601138/manifest.json
{DATA_DIR}/review/bars/sh000001/bars.csv.gz          # 上证指数，8 位键
{DATA_DIR}/review/fundamentals/601138/ytd.csv.gz
{DATA_DIR}/review/uploads/2026/12/a1b2c3d4_gpcw20260930.dat
```

- 个股的 `fundamentals/` 目录名与 `bars/` 相同（`stockKey` == `stockCode`），指数没有 `fundamentals/`，因此财务侧不需要 8 位键的兼容逻辑。

- **为什么按标的分而不是按批次分**：计算永远按「一个标的的全历史」读取；按批次分会随每次上传线性增长文件数，单标的读取要打开并合并 N 个文件。按标的分则一标的一目录，读取放大最小。
- `bars/` 与 `fundamentals/` 分成两棵树，而不是放在同一目录下：两类数据更新频率不同（日线每天、财务每季），生命周期与归档策略可以分开，互不影响；指数只存在于 `bars/`。

#### 4.6.3 行情文件 `bars.csv.gz`

**为什么是文件而不是表**

| 维度 | 表 | 文件 |
|---|---|---|
| 数据量 | 5400 只 × 2500 行 ≈ 1350 万行，SQLite 可存但索引与备份成本高 | 每只票一个目录，备份即拷贝目录 |
| 访问模式 | 只按「一只票的全历史」读取，没有跨票扫描需求 | 一次顺序读，无需索引 |
| 追溯 | 需要 `raw` 列存原始行 | 原始上传文件原样留存，可精确重放 |
| 演进 | 加列要迁移 1350 万行 | 文件头带格式版本，可并存两版读取 |

**格式选型**

| 候选 | 结论 | 理由 |
|---|---|---|
| **gzip CSV（采用）** | ✅ 主方案，文件头 `# format=review_bars_v1` | 仅用标准库 `gzip` + `csv`，不加依赖；单票压缩后 5–40 KB；`gunzip` 即可肉眼核对 |
| Parquet | ❌ | 需要新增 `pyarrow`（约 40 MB 依赖与镜像体积）；单票几千行，列式与谓词下推的收益抵不过依赖成本（Q27） |
| 原始 `.day` 合并 | ❌ | 不可读、schema 演进困难、多批次合并需重写二进制、无法携带批次归属 |
| 新 SQLite 表 | ❌ | 与「不入库」的要求冲突，且无法随 `DATA_DIR` 单独备份 |

**文件内容**（前 5 行是注释头，`#` 开头，读取时跳过）

```text
# format=review_bars_v1
# stockKey=601138
# stockCode=601138
# stockType=stock
# market=sh
# batchId=12
# generatedAt=2026-12-10T19:30:12+08:00
stockKey,tradeDate,open,high,low,close,prevClose,volume,amount
601138,2018-06-08,13.20,13.55,13.05,13.42,,1120,5523000.0
601138,2018-06-11,13.40,13.98,13.32,13.90,13.42,98600,4870000.0
```

指数同构，只有键与头字段不同：

```text
# format=review_bars_v1
# stockKey=sh000001
# stockCode=000001
# stockType=index
# market=sh
# batchId=12
# generatedAt=2026-12-10T19:30:12+08:00
stockKey,tradeDate,open,high,low,close,prevClose,volume,amount
sh000001,2026-12-08,3402.11,3425.66,3396.02,3421.55,,312000000,412000000000.0
sh000001,2026-12-09,3421.55,3430.10,3410.77,3418.02,3421.55,298000000,398000000000.0
```

| 列 | 类型 | 单位 | 说明 |
|---|---|---|---|
| `stockKey` | string | — | 个股 6 位代码 / 指数 `{market}{code}`；必须与目录名、`manifest.stockKey` 三方一致，否则整文件判 `inconsistent` |
| `tradeDate` | string | — | `YYYY-MM-DD`，升序且唯一 |
| `open/high/low/close` | float | 元（指数为点） | `.day` 的「分」÷100，保留 2 位；**指数同样 ÷100**（0.01 点 = 1 个整数单位） |
| `prevClose` | float / 空 | 元（指数为点） | 同文件内前一条 `close`；首行为空串（读取为 `None`）；跨批次重建时按合并后序列重算 |
| `volume` | int | 股 | 个股 / 北交所原样（`.day` 已是股）；**指数 `.day` 是「手」，入库时 ×100 折成股**；展示层个股 ÷100 转手，指数不展示（Q41） |
| `amount` | float | 元（指数为成分股汇总） | float32 原始值，个股仅展示；指数不展示、不参与计算 |

**批次归属写在文件头，不写逐行列**：D12 规定一只票的整份文件归属一个批次（`.day` 本身就是全历史文件，上传即整文件重建），逐行批次已无意义。去掉后单票省下约 2500 × 8 字节，也不会出现「同一文件混着两个批次」的歧义。需要回答「这行来自哪次上传」时，答案就是 `manifest.batchId`。

**文件级归属如何保证「同一只票的历史 bar 只属于一个批次」**

| 场景 | 行为 |
|---|---|
| 上传 `.day`（主路径） | 文件本身是全历史，直接重建整份 `bars.csv.gz`，`manifest.batchId` 改属当前批次，旧批次不再持有该票的任何行 |
| 上传同票多个 `.day`（zip 内重复） | 同一批内按 `tradeDate` 去重（保留最后一条），最终仍是一个文件、一个 `batchId` |
| CSV 增量（`importMode=merge`） | 读旧文件 + 合并新行 → 整文件重写并把 `batchId` 改为当前批次；旧批次在 `file_manifest` 里仍有记录，但不再「拥有」这些行 |
| 两个批次并发写同一票 | 导入事务串行化（4.6.8），后提交的整文件覆盖前者；`manifest` 只有一个 `batchId`，不存在半新半旧 |

因此库内不需要标的表来维护「当前归属」：归属就是目录里的 `manifest.batchId`，删除或覆盖文件时一并变化，天然不会出现两处状态打架。

#### 4.6.4 文件状态清单 `manifest.json`

每个标的目录一份，是该票文件的**唯一状态源**。写入顺序上它**最后写**（4.6.7），所以「新文件 + 旧 manifest」不会被认为是正常状态。

```json
{
  "format": "review_store_v1",
  "kind": "bars",
  "stockKey": "601138",
  "stockCode": "601138",
  "stockType": "stock",
  "market": "sh",
  "batchId": 12,
  "batchNo": "RB20261210-001",
  "rowCount": 2064,
  "dataStart": "2018-06-08",
  "dataEnd": "2026-12-09",
  "sha256": "b3f1c0a9e8d7...",
  "bytes": 41233,
  "adjustEventCount": 3,
  "adjustSha256": "9a2c4f10ab77...",
  "sourceFiles": ["sh601138.day"],
  "updatedAt": "2026-12-10T19:30:12+08:00",
  "writerVersion": "review_store_v1"
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `format` / `writerVersion` | string | 存储格式版本；读取时不认的版本直接拒绝（4.6.9） |
| `kind` | string | `bars` / `fundamental`；决定同目录哪些文件有效 |
| `stockKey` | string | 必须与目录名一致：个股 6 位、指数 `{market}{code}` |
| `stockCode` / `stockType` / `market` | string | 从 `stockKey` 拆出的原始信息；`stockType` 决定是否有复权事件与财务目录 |
| `batchId` / `batchNo` | int / string | 整份文件的归属批次；`batchNo` 冗余便于人工排查 |
| `rowCount` | int | `bars.csv.gz` 数据行数（不含注释头与表头） |
| `dataStart` / `dataEnd` | string | 首末交易日；`dataEnd` 是「数据滞后」判断依据 |
| `sha256` / `bytes` | string / int | `bars.csv.gz` 的哈希与字节数 |
| `adjustEventCount` / `adjustSha256` | int / string | 事件条数与事件文件哈希；无事件时为 `0` / `""`（指数恒为 `0` / `""`，且不生成事件文件） |
| `sourceFiles` | string[] | 生成本文件的原始文件名（可多个，如 zip 内） |
| `updatedAt` | string | ISO8601 带时区 |

财务目录的 manifest 结构相同，`kind="fundamental"`，`stockType` 恒为 `stock`（指数无财务目录），并把 `rowCount` / `sha256` 换成按文件成对出现：

```json
{
  "format": "review_store_v1",
  "kind": "fundamental",
  "stockKey": "601138",
  "stockCode": "601138",
  "stockType": "stock",
  "market": "sh",
  "batchId": 12,
  "reportPeriods": ["2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30"],
  "ytdFormat": "review_fund_raw_v1",
  "ytdFieldsVersion": "raw658_v1",
  "ytdColumns": 659,
  "ytdRowCount": 4,
  "ytdSha256": "6d21...",
  "extRowCount": 0,
  "extSha256": "",
  "sourceFiles": ["gpcw20260930.dat"],
  "updatedAt": "2026-12-10T19:31:04+08:00",
  "writerVersion": "review_store_v1"
}
```

- `ytdFormat` / `ytdFieldsVersion` / `ytdColumns` 是本期新增的三项：读取方先认 format，再按 `fieldsVersion` 决定列名是 `f000`–`f657` 还是将来的语义名（4.6.6 升级路径）。

#### 4.6.5 复权事件 `corporate_actions.csv.gz`

与行情同目录，保证「事件在、行情也一定在」。内容来自用户上传的 `gbbq`（6.3），人工补录走 `source=manual`。**指数没有复权事件，指数目录不生成此文件。**

```text
# format=review_actions_v1
# stockKey=601138
# batchId=12
stockKey,exDate,cashDividendPer10,rightsPrice,bonusPer10,rightsRatioPer10,source
601138,2026-06-19,5.0000,0.0000,0.0000,0.0000,gbbq
601138,2025-07-02,3.2000,0.0000,2.0000,0.0000,gbbq
```

| 列 | 单位 | 说明 |
|---|---|---|
| `stockKey` | — | 个股 6 位代码，与目录一致（8 位指数键不会出现在此文件） |
| `exDate` | — | 除权除息日 `YYYY-MM-DD`；同一标的唯一 |
| `cashDividendPer10` | 元 | 每 10 股派息（税前） |
| `rightsPrice` | 元/股 | 配股价；无配股为 0 |
| `bonusPer10` | 股 | 每 10 股送转股数 |
| `rightsRatioPer10` | 股 | 每 10 股配股数 |
| `source` | — | `gbbq` / `manual` |

- 覆盖规则：按 `(stockKey, exDate)` 去重，后到的 `gbbq` 覆盖同键旧值；`source=manual` 的记录不被 `gbbq` 覆盖（人工修正优先，Q37）。
- 无 `gbbq` 时文件不存在，等价于「无复权事件」，`adjustMode="none"`（5.5）。

#### 4.6.6 财务文件 `fundamentals/{stockCode}/`

财务同样一标的一目录、文本保存、不入库。原始 `gpcw*.dat` / `gpsh*.dat` 留在 `uploads/`，可完整重放；目录内是**按标的切片的原文投影**：不做字段语义映射，658 个值全量落盘（D16）。

目录名用 `stockCode` 而非 `stockKey`：财务只覆盖个股（指数无财务，4.6.1），个股的两个值本来就是同一个 6 位代码；用 6 位口径命名，可以一眼看出「这里不会有 8 位指数键」。

**本期口径：658 个下标原样落盘**

`gpcw` 的数据区是 658 个 float32 平铺、无字段名（6.4）。本期**不建立字段名映射**，不投影、不筛选、不解释：

- 列名直接取原始下标 `f000`–`f657`，与数据区顺序一一对应（第 k 个 float ↔ `f{k:03d}`）；
- 658 个值全部保留，包括 0；NaN / ±Inf 写空串（CSV 中表现为 `,,`），读回 `None`，不补 0（0 与「未披露」含义不同）；
- 文件头写 `fieldsVersion=raw658_v1`，读取方不认这个版本就拒读（4.6.9）；
- 「后期核对字段含义」是**后续项**（Q34），不阻塞本期导入、存储与页面。

**`ytd.csv.gz`（年内累计财务，全字段）**

```text
# format=review_fund_raw_v1
# fieldsVersion=raw658_v1
# stockKey=601138
# batchId=12
stockKey,reportDate,f000,f001,f002,...,f657
601138,2026-09-30,511800000000,21040000000,1.06,...,19310000000
```

| 列 | 说明 |
|---|---|
| `stockKey` | 个股 6 位代码（指数无财务目录，不会出现 8 位键） |
| `reportDate` | 报告期 `YYYY-MM-DD`，取自 `gpcw` 文件名与文件头双重确认（6.4） |
| `f000`–`f657` | `gpcw` 数据区第 0–657 个 float32 的原始值；**无语义、无单位、无换算** |

**列数与体积怎么控制**

| 手段 | 做法 | 效果 |
|---|---|---|
| 固定列数 | 恒为 659 列（`stockKey` + `reportDate` + 658），不随标的变化 | 表头可缓存、读取代码无分支；不出现「不同标的列不同」 |
| 数值格式化 | float32 用 `format(v, ".9g")` 输出（float32 有效位上限） | 避免 `0.30000001192092896` 这类长尾，同时不丢精度；比 `repr(float64)` 短一半 |
| 空值 | NaN / Inf 写空串 | 不浪费 4 字节写 `nan`，也不会被误读为 0 |
| **按需切片** | 只为「已有 `bars/{stockKey}/` 或本批 `file_manifest` 声明为个股」的标的生成 `ytd.csv.gz`，其余标的的数据只留在 `uploads/` 的原始 `gpcw` 里 | 最有效的控制手段：全市场全切片约 1.6 GB，按需切片（通常几百只）只有几十 MB（4.6.10） |
| 行数上限 | 一个标的每年最多 4 个报告期 | 十年 40 行，不可能无限增长 |
| 不拆分 | 不为单标的做分块文件、不按年切 | 读取一次顺序读，逻辑最简 |

- **年内累计语义**（6.4）：`(stockKey, reportDate)` 唯一；同一报告期的新文件**整行覆盖**旧行（修正数据），不同报告期追加；更早的报告期不删除（回放需要历史）。占位文件（`gpcw20261231.dat` 仅 20 字节）不产生任何行。
- **`latestAsOf` 仍然成立**：它只用 `reportDate`（外加披露滞后窗口，Q35），与列语义无关。658 列是同一条记录的属性，不存在「某一列日期更晚」的情况。
- **将来补上语义映射时的平滑升级**（不阻塞本期）：
  1. 新开 `format=review_fund_named_v1` + `fieldsVersion=tdx_gpcw_fields_v2`，列名为语义名（`revenue` / `netProfit` / …）；
  2. 生成器从 `uploads/` 里的原始 `gpcw` **重放**，不改写 `ytd.csv.gz`，新文件命名 `ytd_named.csv.gz`，与旧文件并存；
  3. `manifest.json` 增加 `fundamentalFiles[]`（文件名 + format + fieldsVersion），读取方按 format 选解析分支；
  4. 全部标的重投影完成后才允许删除旧文件；删除前 `GET /review/fundamentals/{stockCode}?fieldsVersion=` 两种格式都能读；
  5. 用户不需要重新上传，原始 `gpcw` 一直在 `uploads/`（4.8）。
- **`ext.csv.gz`（个股扩展指标）**

```text
# format=review_fund_ext_v1
# stockKey=601138
stockKey,dataDate,indicatorCode,valueA,valueB,sourceFile
601138,2026-09-30,7,12.3456,0.8721,gpsh601138.dat
```

| 列 | 说明 |
|---|---|
| `dataDate` | 数据日期 `YYYY-MM-DD` |
| `indicatorCode` | `gpsh` 原始指标编号（1 字节）；语义通达信未公开，**原样保留**，不猜含义（Q39） |
| `valueA` / `valueB` | 该编号对应的两个 float 原值 |
| `sourceFile` | 来源文件名，便于回放 |

- 覆盖规则：`(stockKey, dataDate, indicatorCode)` 唯一，后到覆盖。
- 本期策略与页面都不读 `ext.csv.gz`；保留它是为了「用户上传了什么就完整留存什么」，避免下次要扩展时用户还得再导一遍。

#### 4.6.7 文件生命周期

```text
1. 上传    原始 bytes 写 uploads/{YYYY}/{MM}/{batchId}_{sha8}_{name}，先落盘再解析
2. 解析    内存得到 ParsedBar / ParsedFundamental / AdjustEvent，按 stockKey 分桶
           （个股 6 位键、指数 {market}{code} 8 位键；指数只有 bars 桶）
3. 生成    写 _staging/{batchId}/bars/{stockKey}/ 与 _staging/{batchId}/fundamentals/{stockCode}/
           下的 bars.csv.gz / corporate_actions.csv.gz 与 ytd.csv.gz / ext.csv.gz，
           此时正式目录完全不动
4. 校验    staging 内自检：gzip 可读、行数、日期升序唯一、键一致、算 sha256
5. 提交库  单事务写 review_import_batches（含 file_manifest），状态 pending → imported
6. 替换    os.replace 逐文件搬入 bars/{stockKey}/、fundamentals/{stockCode}/
           顺序固定：先数据文件（bars / actions / ytd / ext），最后 manifest.json
7. 清场    删除 _staging/{batchId}/；任一步失败 → 批次 failed，staging 保留至清理任务
8. 归档    dataEnd 距今天 > 365 天且 30 天无写入 → 整目录移到 _archive/{YYYY}/{stockKey}/
           读取先查 bars/ 再查 _archive/，对上层透明；不按年份裁剪（Q28）
           **活跃集合 = bars/ ∪ _archive/**：列表标的集合、对账、重算范围都按这个并集算，
           否则归档标的会被判 data_missing 并从列表消失；对账结果区分 archived 与 missing
```

- **指数只走 3、6 两步的 bars 部分**：不生成 `corporate_actions.csv.gz`，不创建 `fundamentals/` 目录，staging 与正式目录都不会出现空目录。

- **为什么 manifest 最后写**：manifest 里存的是新文件的哈希。先写数据文件、后写 manifest，中途崩溃只会留下「旧 manifest + 新数据」——哈希对不上，读取方一定判 `modified`，不会把半成品当正常数据。反过来先写 manifest 就会造出「新 manifest + 旧数据」且哈希可能自洽的假象。
- 归档与替换互斥：归档前先确认该标的既不在任何 `running` 批次里，也不在运行的 `stock_keys` 里。
- `uploads/` 原始文件**不自动删除**（原始数据保留原则，Q28）；它是 4.6.9 自愈与 4.6.6 财务重放的唯一来源。

#### 4.6.8 并发写入与半成品防护

| 风险 | 手段 |
|---|---|
| 两个上传同时写同一票 | 导入事务串行化：单进程用 `asyncio.Lock`（与现有 SQLite 单写者模型一致）；将来多 worker 时对 `_staging/{batchId}/.lock` 加独占文件锁（Windows `msvcrt.locking`），或维持单 worker 部署 |
| 读者看到半截文件 | 正式目录只通过 `os.replace` 整体替换，磁盘上永远是一个完整旧文件或一个完整新文件；从不追加写、不生成 `.tmp` |
| 读者在替换瞬间打开文件 | **Windows 上 `os.replace` 对已打开的文件会抛 `PermissionError`（不存在「读到旧 inode」的 Unix 语义）**，而读路径正是整文件读取 → 读侧统一「打开 → 读 → 立即关闭」并把句柄持有时间压到最短；替换侧遇 `PermissionError` 退避重试（3 次，50/200/500 ms），仍失败则该标的进 `failed_stock_keys`、批次 `partial`，正式目录保持旧版本。也可用 `ReplaceFile` 语义（`os.replace` 在 Windows 上已是原子替换，问题只出在目标被占用）。读侧拿到旧内容后与 `manifest.sha256` 比对不符 → 重试一次读取 |
| 计算过程中文件被新批次替换 | 计算开始前记录 `manifest.sha256`，结束时复核；变了就把该票结果标 `stale` 交给下一次运行，不落「基于旧数据却当成新数据」的结果 |
| 崩溃残留 staging | 启动时清理 `_staging/*` 中修改时间超过 60 分钟的目录；批次状态不回滚到 imported 之前的记录标 `failed` |
| 磁盘满 / 权限失败 | 该标的替换失败 → 批次 `partial`，失败项列入 `failed_stock_keys`，正式目录保持旧版本，不出现空文件 |

**半成品的判定**：staging 目录存在但批次不是 `imported` → 半成品，直接清理；staging 缺失但批次是 `imported` → 说明替换已完成，正常。

#### 4.6.9 损坏与版本不符的发现

| 检测项 | 方法 | 判定 | 处理 |
|---|---|---|---|
| 格式版本 | 首行 `# format=` 与当前支持的版本集合比对 | `unsupported_format` | 拒绝读取，`data_quality="stale"`，提示需从 `uploads/` 重放 |
| gzip 完整性 | 读取时 `BadGzipFile` / `EOFError`（CRC 校验） | `corrupt` | 同上；重放失败则标 `data_missing` |
| 内容哈希 | `sha256(文件)` vs `manifest.sha256` | `modified` | 视为被外部改动，拒绝进入计算，尝试自愈 |
| 行数 / 首末日期 | 实际统计 vs `manifest.rowCount` / `dataStart` / `dataEnd` | `modified` | 同上 |
| 表头列集合 | 与 `format` 对应常量比对 | `unsupported_format` | 拒绝读取 |
| 代码一致性 | 行内 `stockKey` = 目录名 = `manifest.stockKey`；且 `manifest.stockType` 与键形态一致（6 位 = stock，8 位 = index） | `inconsistent` | 拒绝读取，报文件被放错目录 |
| 数值可解析 | 逐行 `float()`、日期 `date.fromisoformat` | `corrupt` | 整文件拒绝（不静默跳行） |
| 事件文件配套 | `manifest.adjustEventCount > 0` 但文件缺失或哈希不符 | `modified` | 复权降级为 `none` 并标注，行情仍可计算（5.5） |

**自愈路径**：`modified` / `corrupt` 时，用 `manifest.batchId` + `sourceFiles` 找到 `uploads/` 里的原始文件，重跑解析与替换，成功后刷新 manifest。自愈是幂等的，失败不影响其它标的，只把该票标 `data_missing`。

#### 4.6.10 容量估算

**行情**

| 场景 | 行数 | 未压缩 | gzip 后 |
|---|---|---|---|
| 单标的近一年 | 250 | ≈ 15 KB | ≈ 5 KB |
| 单标的近十年 | 2500 | ≈ 150 KB | ≈ 40 KB |
| 单标的 manifest.json | — | ≈ 0.6 KB | （不压缩） |
| 全市场 5400 只个股（十年） | 1350 万 | ≈ 810 MB | ≈ 210 MB |
| 主流指数 60 条（十年，含沪深 300 等） | 15 万 | ≈ 9 MB | ≈ 2.5 MB |
| 全市场 manifest | — | ≈ 3.2 MB | （不压缩） |
| （假设）只保留近三年 | 405 万 | ≈ 240 MB | ≈ 30 MB |

指数行数与个股同级（每交易日 1 条），但数量少两个量级，容量可忽略。

> **保留口径只有一条**：行情 / 事件 / 财务文件**不按年份裁剪**，只做「整目录归档到 `_archive/`」（4.6.7 第 8 步），读取时 `bars/ ∪ _archive/` 都算活跃数据；「只保留近三年 405 万行」是容量对照的假设行，不是落地策略。结果侧另有一条「只保留最新一次 run」的保留规则（[数据模型](stock-review-design-01-data-model.md) §4.4.1），两者不冲突：前者管文件、后者管结果表。

**财务与原始文件**

| 对象 | 单份 | 全市场 / 十年 |
|---|---|---|
| `ytd.csv.gz`（单标的 40 个报告期、659 列全字段） | ≈ 300 KB | ≈ 1.6 GB（全量切片）/ ≈ 50–150 MB（按需切片） |
| `ext.csv.gz`（单标的 500 条） | ≈ 8 KB | 视上传覆盖情况，通常远小于行情 |
| 原始 `.day`（单标的十年 2500 条 × 32 字节） | ≈ 80 KB | ≈ 430 MB |
| 原始 `gpcw`（20 + N×11 + N×2632，N≈5400） | ≈ 14 MB / 报告期 | ≈ 570 MB（40 期） |
| 原始 `gpsh` | 13 字节 / 条 | 视上传范围 |

结论：**解析后的行情文件约 210 MB 量级**；财务文件的大小完全取决于切片范围——按需切片（只为有行情的个股生成）通常是几十 MB，全市场全量切片则接近 1.6 GB，因此「按需切片」不是优化项而是默认规则（4.6.6）。真正的固定增长源仍是 `uploads/` 里的原始 `gpcw`（每期 14 MB），因此 Q28 需要明确「原始财务文件保留几期」——保留全部则十年约 570 MB，只留最近 8 期约 112 MB。数据文件本身不按年裁剪，避免加载时合并多段。

#### 4.6.11 两种不一致的判定与处理

没有标的表后，「库里有」只能指批次 `file_manifest` 里的声明，判定必须显式对账。

| 情形 | 判定依据 | 处理 |
|---|---|---|
| **库有记录、文件丢** | 某批次 `file_manifest` 中 `kind=bars`/`fundamental` 且 `status=ok` 的 `stockKey`，在 `bars/{stockKey}/` 与 `_archive/{YYYY}/{stockKey}/` 下都找不到目录、`manifest.json` 或数据文件 | 该标的计算结果 `data_quality="data_missing"`；不重算、不伪造数值、不删除已有结果；页面提示「该标的数据文件缺失，请重新上传」；对账清单标 `missing`。**先查 `_archive/`**：归档目录命中则判 `archived`（正常状态，只是已归档），不标缺失、不从列表移除 |
| **文件在、库无记录** | 扫描 `bars/` 与 `_archive/` 与 `fundamentals/` 得到的 `stockKey` 集合，减去所有批次 `file_manifest` 的并集 | 判为**孤儿**：只报告、不接管（避免把手工放进来的文件当数据源）；默认不移动，可配置移入 `_orphan/{YYYYMMDD}/`；孤儿不参与排行与计算 |
| **只有事件、没有行情** | `bars/{stockKey}/` 下只有 `corporate_actions.csv.gz`、无 `bars.csv.gz` 且无 `manifest.json` | 判 `event_only`：不接管、不算孤儿（这是 gbbq 全市场事件的待生效落点，见 03-parsers §6.3）；首次导入该标的行情时并入 |
| manifest 指向不存在的批次 | `manifest.batchId` ∉ `review_import_batches` | 数据本身可能完好，但归属不明 → 标 `unknown_batch`，只读展示，不参与重算与排行 |
| 文件被外部改动 | 哈希 / 行数 / 日期范围与 manifest 不符 | 标 `modified`，先尝试从 `uploads/` 自愈，失败则 `data_missing` |
| 目录存在但 manifest 缺失 | 无 `manifest.json` | 视为手工放入，按孤儿处理 |
| 只有行情没有财务 | `bars/` 有、`fundamentals/` 无 | **正常**，两者独立；个股策略不依赖财务（5.5），页面不提示。**指数恒为此情形**，不作异常 |
| 指数出现财务目录 | `fundamentals/{8 位键}/` 存在 | 判 `unexpected`：不应产生，报错并建议删除（不自动删） |

对账时机：启动时、每次导入完成后、手动触发（`GET /review/consistency` 只读报告）。对账结果不写库表，直接在响应里返回，避免又造一张需要同步的状态表。

#### 4.6.12 计算时如何加载

```text
ReviewStore.loadBars(stockKey)
  → 读 bars/{stockKey}/manifest.json（缺失 → data_missing）
  → sha256(bars.csv.gz) 与 manifest.sha256 比对（不符 → 自愈，见 4.6.9）
  → gzip.open(..., "rt") + csv.DictReader，跳过 # 注释行
  → list[Bar]（原始价 / 指数为点位，按 tradeDate 升序），行数/首末日与 manifest 复核

ReviewStore.loadActions(stockKey)
  → corporate_actions.csv.gz（缺失 = 无事件；指数恒缺失，等价于无事件）

adjust.applyQfq(bars, actions) → 等比前复权序列（指标与曲线使用；指数不做复权，价格即点位）
ReviewStore.loadFundamentals(stockCode)
  → ytd.csv.gz → list[FundamentalRow]（reportDate + raw: tuple[float|None, ...]，长度 658，
     下标即 f000–f657，不做字段命名）
  → FundamentalView.latestAsOf(tradeDate)：取 reportDate + 披露滞后 ≤ tradeDate 的最新一期
成交价仍取原始价（个股）/ 点位（指数）（5.5）
```

- 指标预热依赖全部历史，因此**整文件读取**，不做区间裁剪；单标的几千行，耗时可忽略。
- 单次 run 内按 `stockKey` 缓存已加载序列，run 结束释放；不做跨请求缓存，避免文件被替换后读到旧值。
- `loadFundamentals` 只接受 6 位个股键；对指数直接返回 `None`，不尝试读目录（指数本就没有财务）。

### 4.8 原始数据保留、幂等与一致性

| 机制 | 设计 |
|---|---|
| 文件留存 | 原始上传文件（`.day` / zip / `gbbq` / `gpcw` / `gpsh`）按批次落盘，路径与 sha256 记入 `file_manifest`；不自动清理；指数 `.day` 与个股同规则留存 |
| 行级留存 | 行情文件保留原始价（指数为原始点位）；`amount` 保留 float32 原值；不存解析后的二次加工值；财务保留 658 个原始 float，不做语义化改写 |
| 幂等键 | 行情 `(stockKey, tradeDate)`；财务 `(stockKey, reportDate)`；扩展指标 `(stockKey, dataDate, indicatorCode)`；复权事件 `(stockKey, exDate)`。重复导入覆盖同键值，行数不增 |
| 文件级归属 | 一个标的的 `bars.csv.gz` 整体属于 `manifest.batchId` 一个批次；再次上传即整文件重建并改属新批次，不存在行级混批（4.6.3） |
| 同文件识别 | 预览比对 `file_manifest[].sha256`，命中提示「该文件已导入过」，允许强制重导 |
| 撤销 | 本期不提供（Q22）；批次仅留痕，删除会造成文件与库不一致 |
| 三方对账 | 批次 `file_manifest` ↔ 目录实际文件 ↔ 目录 `manifest.json`，三者一致才进入计算；判定规则见 4.6.11 |
| 一致性校验 | 每次加载校验：文件存在、格式版本、gzip 完整性、sha256、行数、首末日期、代码一致（4.6.9） |
| 自愈 | 哈希或内容不符时，用 `manifest.batchId` + `sourceFiles` 从 `uploads/` 重放；失败标 `data_missing`，不静默修复 |

---
