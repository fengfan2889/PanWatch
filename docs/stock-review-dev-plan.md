# 个股与指数复盘模块 · 开发计划与检查清单

> **版本**: v0.1　**日期**: 2026-12-14
> **状态**: 开发计划，按 [设计索引](stock-review-design.md) 与两份增补文档拆解；本文不含业务代码
> **上游**：[设计索引](stock-review-design.md)（D1–D27）、[数据模型](stock-review-design-01-data-model.md)、[上传解析](stock-review-design-03-parsers.md)、[策略引擎](stock-review-design-04-strategy.md)、[API](stock-review-design-05-api.md)、[测试与验收](stock-review-design-06-test-acceptance.md)、[上传自动化](stock-review-upload-automation-design.md)、[列表与总分策略](stock-review-list-and-score-strategy-design.md)
>
> 检查清单按阶段勾选。勾选的前提是：对应测试实际跑过、不是「代码写了就算完成」。每完成一阶段就更新本文顶部的进度表与阶段内的 `[x]`。

## 0. 进度表

| 阶段 | 名称 | 状态 | 完成日期 |
|---|---|---|---|
| P0 | 基线修正与模块骨架 | 已完成 | 2026-12-14 |
| P1 | 文件解析与导入链路 | 已完成 | 2026-12-14 |
| P2 | 策略引擎与总分策略 | 已完成 | 2026-12-14 |
| P3 | 查询与同步 API | 已完成 | 2026-12-14 |
| P4 | 前端列表与策略详情 | 已完成 | 2026-12-14 |
| P5 | 客户端本地同步组件 | 已完成 | 2026-12-14 |
| P6 | 联调、容量与验收 | 进行中（部分验收通过） | — |

当前验证（2026-12-16 18:17 更新，`VERSION=0.1.90-20261216181657`）：复盘 + 任务中心相关测试
`100 passed`（新增写后自检 6 例、仓位口径 3 例）；P6 写后自检已落地（见 §5）。
下列为 0.1.49 时的历史验证记录：后端相关测试 `35 passed`（含同步组件与版本一致性），
上一轮全量 `1455 passed, 7 skipped` 在 0.1.45 已全绿，本轮全量运行被用户中断；
前端 `pnpm --dir frontend build` 通过，全量 Vitest `90 files / 485 tests` 全绿；
`python scripts/release.py check` 通过；14 份设计文档表格/链接校验通过。
真实 TdxW.exe 已用「游客(独立行情)」免登录模式联调成功，`.933` 打开「盘后数据下载」对话框，
控件三元组已固化到 `tools/review_agent/selectors.json`。
2026-12-15 已部署当前版本：`http://192.168.13.202:27292/pw/`，`/pw/api/health` 返回 200，
入口 bundle `assets/index-6OuCwZcR.js` 引用的 `Review-Djly0ntB.js` 已确认可访问。
2026-12-15 10:23 按用户要求把「指标复盘」移入主导航前六项、「模拟盘」移入头像下拉菜单，
版本递增到 `0.1.45-20261215102313` 并重新部署；新入口 bundle `assets/index-BIrLPbaj.js`。
2026-12-15 10:52 再次部署 `0.1.46-20261215103257`：网页端同步组件下载入口上线，
`POST /api/review/agent/package` 未登录返回 401（受保护），入口 bundle `assets/index-Dh3DuQvP.js`，健康 200。
2026-12-15 11:09 修复下载按钮漏传 `Authorization` 头、失败提示被吞、本地组件未启动时无明确提示；
复盘页顶部增加「下载同步组件」按钮。版本 `0.1.47-20261215110406`，已重新部署，健康 200。
2026-12-15 11:29 用户已在本机 `panwatch-review-agent/` 解压并配置组件；skill `panwatch-local-delivery` 升到 1.9.0，
规定 agent 源码改动后直接运行发布脚本同步到该目录，保留 `.venv` 与 `start_agent.cmd`。已实测 22 个源文件哈希一致、`start_agent.cmd` 未变、`/health` 200。版本 `0.1.48-20261215112955` 仅本机改动，服务端仍是 0.1.47。
2026-12-15 11:33 本机发布脚本补 `restart_required=true` 与重启提示，skill 升到 1.9.1，版本 `0.1.49-20261215113259`；
已确认本机 agent 进程（PID 36900）启动于发布前，必须关闭旧窗口重跑 `start_agent.cmd` 才会加载新代码。
2026-12-15 11:39 按用户要求补齐 0.1.49 版本说明并同步服务器：`release.py check` 通过，`/pw/api/version` 返回 `0.1.49-20261215113259`，
`/pw/api/health` 200，入口 bundle `assets/index-C7lCg9ce.js`、`Review-CV8wpMdZ.js` 均可访问；仍未 commit/push。

## 1. 基线事实（2026-12-14 实测）

这些是开工前核对过的仓库现状，计划里的落点都以此为准。

| 项 | 现状 | 对计划的影响 |
|---|---|---|
| 迁移编号 | 最新已注册迁移是 **142 `account_cash_flows`**（`src/platform/persistence/migrations.py:2292,2358`） | 设计文档写「142 review_tables」已过时 → 复盘表必须用 **143**。P0 先改文档再建迁移 |
| 模型位置 | 全部模型集中在 `src/platform/persistence/models.py` | 6 张新表加在同一文件，不另建模型目录 |
| 复盘模块 | `src/modules/` 下**没有** `review`；前端也没有 Review 页 | 需要新建 `src/modules/review/` 与 `frontend/src/pages/Review.tsx` |
| 路由装配 | 后端在 `src/bootstrap/application.py` 逐个 `include_router`；前端在 `App.tsx` 的 `<Routes>` + `frontend/src/router/page-loaders.ts` | 新路由要同时改这两处，缺一不可 |
| 测试 | `tests/conftest.py` 已把 `DATA_DIR` 指向临时目录；pytest 配置在 `pyproject.toml` | 新增测试放 `tests/test_review_*.py`，沿用现有夹具 |
| 版本规则 | 每次业务代码/前端/后端/配置/测试改动前必须 `python scripts/release.py bump --kind patch --no-auto-entry` | **每个实施阶段开始前 bump 一次**；部署用 `--skip-pip --no-bump` |
| Python 环境 | `.venv/Scripts/python.exe`；测试用 `python -m pytest tests/ -v` | 所有测试命令用 `.venv` 解释器 |
| 数据实证 | `.day` 32B、个股=股/指数=手；`gpcw` 头 `<hIIHLL>`（报告期偏移 2、条数 4B）；`gpcw.txt` 为服务端清单 | 解析器按已验证口径写，不再试错 |

## 2. 实施原则

1. **先修文档里的过时事实，再写代码**。迁移号、路径、字段口径这类错误一旦带进代码，后面全部要返工。
2. **测试先行**：每个解析器、策略、接口先写测试，再写实现。逻辑改动必须有测试，且断言的是业务行为，不是「函数跑过」。
3. **每阶段可独立验收**：P0–P6 每阶段结束都能跑自己的测试集，不依赖后续阶段。
4. **数据判据只认文件**：控件文本、界面状态只用于触发与提示；任何「数据是否到位」的判断都读 `vipdoc` 文件。
5. **不越界**：本计划只做复盘模块。复权口径统一（等差→等比的全市场重算）、分钟线、港美股、财务字段语义投影均不在本期。

---

## P0 · 基线修正与模块骨架

**目标**：把设计文档里已经失效的事实改掉，建立复盘模块的目录骨架、6 张表与迁移 143。

**落点**：
- `docs/stock-review-design-01-data-model.md`（迁移号 142 → 143）
- `src/platform/persistence/models.py`（6 个 SQLAlchemy 模型）
- `src/platform/persistence/migrations.py`（`_m143_review_tables` + 注册）
- `src/modules/review/__init__.py`
- `tests/test_review_migration.py`

**依赖**：无。

**检查清单**：

- [x] 把 01-data-model 中「迁移 142」全部改为「迁移 143」，并核对索引/产品文档无残留旧号
- [x] 迁移 143 用 `create_all` 之外的显式建表（与现有 MIGRATIONS 机制一致，不被 `create_all` 偷偷建）
- [x] 6 张表齐全：`review_import_batches`、`review_strategy_configs`、`review_runs`、`review_strategy_summaries`、`review_strategy_results`、`review_strategy_trades`（以 01-data-model §4.2 为准；`review_score_logs` 默认不建）
- [x] 唯一键与索引齐全，含 `ix_review_summaries_best`
- [x] 总分策略新列齐全且 nullable：`score` / `entry_score` / `exit_score` / `score_peak` / `score_trough`
- [x] 迁移可重复执行不报错；执行后 `schema_migrations` 有 143 记录
- [x] `python -m pytest tests/test_review_migration.py -v` 通过

---

## P1 · 文件解析与导入链路

**目标**：把招商证券客户端的四种二进制文件解析成可导入的行，完成「预览 → 确认 → 两阶段写入」，并实现新鲜度判定。

**落点**：
- `src/modules/review/parsers/day.py`（32B/条，`<IIIIIfII`）
- `src/modules/review/parsers/gpcw.py`（`<hIIHLL` 头 + 11B 索引 + 2632B 记录）
- `src/modules/review/parsers/gbbq.py`（3DES + 29B 记录，取 `t=1`）
- `src/modules/review/parsers/gpsh.py`（`<BIff`，13B/条，三市场）
- `src/modules/review/services/freshness.py`（指数 `.day` 为市场基线；`gpcw.txt` 为财务基线）
- `src/modules/review/services/import_service.py`（dry-run、两阶段写入、旧行∪新行、截断保护）
- `tests/test_review_parsers.py`、`tests/test_review_freshness.py`、`tests/test_review_import.py`

**依赖**：P0。

**检查清单**：

- [x] `.day` 解析：指数价格同样 ÷100、个股/北交所 volume=股、指数 volume=手×100 折股
- [x] `.day` 覆盖语义为「旧行 ∪ 新行」+ 截断告警，不是无条件 replace
- [x] `gpcw` 头按 `<hIIHLL` 解析：报告期偏移 2、条数 4B、末尾保留 4B；长度自检 `20+11N+2632N`
- [x] `gpcw` 20B 文件判占位跳过；整行全 0/全 NaN 的行丢弃，不按代码判指数
- [x] `gpcw` 658 float 原样落 `f000`–`f657`，NaN/±Inf 写 `None`，不补 0
- [x] gbbq 解密失败不阻断行情导入，降级 `adjustMode="none"` 并提示
- [x] gbbq 只为「本批有行情或已有 bars」的标的写事件，其余进 `events_pending.jsonl`（`test_未匹配复权事件写入待生效队列`）
- [x] `gpsh/gpsz/gpbj` 三套都支持；指标编号原样保留不臆测语义
- [x] 新鲜度四态 `fresh` / `lag_1d` / `lag_nd` / `suspended`，停牌门槛可配
- [x] 财务新鲜度用 `gpcw.txt` 中 `字节数 > 164` 的最大报告期，不用 zip 的 md5 校验本地文件
- [x] 预览返回的行数与实际导入行数一致；失败标的进 `failed_stock_keys`
- [x] 解析器 + 新鲜度 + 导入测试通过（含真实 `.day`/`gpcw`/`gbbq` 文件）
- [x] `import_service.py`：预览、两阶段写入、旧行∪新行与截断保护

---

## P2 · 策略引擎与总分策略

**目标**：7 策略 × 3 止损档位 = 21 序列，按日结果 + 区间汇总；实现总分策略与增量追加。

**落点**：
- `src/modules/review/strategies/base.py`、`registry.py`
- `src/modules/review/strategies/` 下 6 个既有策略实现 + `score_total.py`
- `src/platform/analytics/kline_score.py`（评分实现下沉，与前端共享 fixture）
- `src/modules/review/services/compute_service.py`
- `tests/fixtures/kline_score_fixture.json`（前后端共享）
- `tests/test_review_strategies.py`、`tests/test_review_score.py`、`tests/test_review_incremental.py`

**依赖**：P0、P1。

**检查清单**：

- [x] 策略注册表含 7 项，含 `score_total`；每项有 `requires_fundamentals=False`
- [x] 价格域分离：股数/止损/收益用 `price_adj`，成交价与交易明细用原始价
- [x] 复权因子按事件日倒序累乘；`P₀` 取事件日前最后一个有行情交易日；`P₀≤0` 跳过并记 `adjust_warnings`
- [x] 指数无复权事件，`price_adj == price`；净值连续，不「卖出回到 1.0」
- [x] 三档止损 strict/normal/none；收盘价触止损后次日开盘卖出；涨跌停顺延（`test_一字涨停买入顺延到下一个可交易日`）
- [x] 股数按板块取整，科创板 200 股起
- [x] `score_total`：`score>=3` 买、`score<=-3` 卖、−2~+2 不动，只做两端切换
- [x] `score_total` 写 `score`/`entry_score`/`exit_score`/`score_peak`/`score_trough`
- [x] 前后端评分一致性 fixture 测试：同一组输入，后端 `kline_score` 与前端 `kline-scorer.ts` 输出逐值相等（`test_共享评分fixture前后端一致` + `kline-score-shared.test.ts`）
- [x] 增量计算 `need = 文件最大日 − 结果最大日`：`≤20` 追加且历史点逐值不变；`>20` 或跨年重建
- [x] 单标的为事务单元；失败只进 `failed_stock_keys`，不影响其它标的

---
## P3 · 查询与同步 API

**目标**：列表、摘要、详情、曲线、同步任务接口全部可用。

**落点**：
- `src/modules/review/schemas.py`（Pydantic 响应模型）
- `src/modules/review/api/summary.py`（列表/详情/曲线）
- `src/modules/review/api/imports.py`（上传预览/确认/批次）
- `src/modules/review/api/sync.py`（preflight/tasks/score-log）
- `src/bootstrap/application.py`（注册 router，prefix `/api/review`）
- `tests/test_review_api.py`

**依赖**：P0–P2。

**检查清单**：

- [x] `GET /api/review/summary`：`markets` 多值默认 `sh,sz,cyb`；`sort=strategy:{code}` 可用
- [x] 每行返回 9 主列字段 + `strategyReturns`（7 策略各自默认档位）
- [x] `is_best` 口径为「各策略默认档位切片内第一」，与列表排序同一切片
- [x] `dataQuality` 五态齐全（含 `insufficient`），无已废弃的 `gap`
- [x] 详情支持 `start`/`end` 切片；曲线点日期字段统一 `tradeDate`
- [x] `POST /review/sync/preflight` 返回逐票滞后与财务报告期差异
- [x] `POST/GET /review/sync/tasks*` 状态机含 `launching`/`waiting_network`/`waiting_confirm`/`waiting_manual`
- [x] `GET /review/stocks/{key}/strategies/score_total/score-log` 返回分值构成
- [x] `recompute.resultCount = totalCount × 7 × 3`，示例自洽
- [x] 无票据/无登录的触发请求被拒
- [x] `python -m pytest tests/test_review_api.py -v` 通过

---
## P4 · 前端列表与策略详情

**目标**：按前端规格实现 `/review` 页面、两层弹窗、15 列列表与总分策略分值区块。

**落点**：
- `frontend/src/pages/Review.tsx`
- `frontend/src/components/review/*`（列表、筛选、上传弹窗、同步弹窗、标的详情、策略详情、分值区块）
- `frontend/src/lib/review-api.ts`、`frontend/src/lib/review-types.ts`
- `frontend/src/router/page-loaders.ts`、`frontend/src/App.tsx`（路由与导航）
- `tests` 或前端 `vitest` 对应用例

**依赖**：P3。

**检查清单**：

- [x] 列表 9 主列 + 6 策略列；首列 sticky；策略组可折叠
- [x] 9 主列顺序：标的/板块/最新价/涨跌幅/区间收益/最优策略/策略数/数据截止/状态
- [x] 每列（含策略列）可排序，三态循环，默认最优策略收益降序
- [x] 点策略收益单元格直接进第二层策略详情
- [x] 市场多选默认上海+深圳+创业板；指数选中时板块 chips 置灰
- [x] 上传弹窗展示新鲜度 preflight 结果与待下载清单
- [x] 同步弹窗展示状态机各阶段与失败清单
- [x] 总分策略详情含分值曲线（±3 阈值）与持仓周期内每日 7 项分值
- [x] 窄屏第二层为全宽覆盖，不是抽屉
- [x] 前端构建通过：`pnpm --dir frontend build`

---
## P5 · 客户端本地同步组件

**目标**：在客户端机器上运行的 Local Agent，实现文件扫描、探测、受控点击与带票据调用。

**落点**：
- `tools/review_agent/`（客户端侧独立组件，不随服务端部署）
- `selectors.json`（控件选择器草稿，用户可手改）
- `tests/test_review_agent.py`（用假窗口/假文件测试，不依赖真实客户端）

**依赖**：P3；P1 的文件判据。

**检查清单**：

- [x] 只监听 `127.0.0.1`，端口可配；无票据 `/sync` 被拒
- [x] 只读白名单路径：`vipdoc/{sh,sz,bj}/lday`、`vipdoc/cw`
- [x] `/health` 暴露客户端路径、主站连接态、自动点击开关、选择器是否已固化
- [x] `/probe` 输出 `(控件ID, 类名, 文本)` 三元组草稿
- [x] 打开「盘后数据下载」优先 `.933` 回车；`FindWindow("#32770", ...)` 兜底
- [x] 自动点击默认关闭；开启后只点白名单文本
- [x] 进度文本匹配「正在下载…/下载完毕./下载失败./行情断开」
- [x] 完成判据复检文件，控件报完成但文件未变时记 `partial`
- [x] 选择器失配时降级 `waiting_manual`，不崩溃、不盲点
- [x] 测试不依赖真实客户端进程

---

## P6 · 联调、容量与验收

**目标**：按设计文档 §13 的 26 项验收逐条过，确认规模与耗时上限。

**依赖**：P0–P5 全部。

**检查清单**：

- [x] 21 序列 × 250 交易日 = 单标的 5,250 行，一次 `executemany` 写完
- [ ] 全市场 113,400 汇总 / 2,835 万日结果行的容量与耗时基线可复现
- [x] 日结果按日一条、汇总独立成表，两表一致性自检通过（`verify_persisted_stock` 同事务 5 条自检 + SAVEPOINT 回滚，见 §5）
- [x] 区间起点锚定上一年最后一个交易日；日常只追加、跨年才重建
- [x] 下载/上传/计算失败时旧结果保留并标 `stale`
- [x] 增量追加的历史点逐值不变（回归测试）
- [x] 部署：`python scripts/deploy.py --skip-pip --no-bump` 后 `/pw/api/health` 正常
- [ ] 按 06-test-acceptance §13 逐条打勾，未过项列进本文「遗留问题」

## 3. 遗留问题

（每阶段结束时记录：未过验收项、被推迟的决定、需要用户确认的 Q 编号。）

### P6 遗留问题（2026-12-15 更新）

1. **仍未完成**：全市场容量基线（113,400 汇总 / 2,835 万日结果）未在本机实跑，只做了单标的闭环与结构性测试。
2. **仍未完成**：Local Agent 只完成真实客户端「免登录启动 → `.933` 打开下载对话框 → 控件采样 → selectors 固化」，尚未跑完「点击下载 → 文件落盘 → 上传 → 重算」全链路。
3. **已闭环（0.1.90）**：两表一致性自检（§5.7 写后自检 5 条）已实现为 `verify_persisted_stock` 并在 `_recompute` 同事务内执行，失败回滚该标的并标 `stale`；见 §5。
4. **环境限制**：根目录 Makefile 测试依赖 GNU `make`，当前环境未安装，已改为无 `make` 时跳过。

已闭环（原 P6 遗留）：部署与健康检查（2026-12-15 执行 `--skip-pip --no-bump`，`/pw/api/health` 200，`Review-*.js` chunk 已上线）。

已闭环（原 P6 遗留）：增量追加与跨年重建、历史点逐值不变回归、涨跌停顺延、失败标的 `stale`、一次 `executemany` 批量写入、真实 TdxW 联调与 selectors 固化、完整 `pnpm build`、版本说明一致性。

### P4 遗留问题

- 已闭环：策略列折叠、指数选中时板块 chips 置灰、前端 vitest 用例与路由加载器测试。

### P2 遗留问题

- 已闭环：前后端共用 `tests/fixtures/kline_score_shared.json`；涨跌停成交顺延已实现。

### P1 遗留问题

- 已闭环：`gbbq` 未匹配标的事件写入 `events_pending.jsonl`。

### P0 遗留

- ~~`tests/test_architecture_boundaries.py` 既有失败：跨模块 import 已删除的 `get_app_settings`。~~ **已修复**：`modules/live_trading/monitor.py` 改用平台配置 `src.platform.runtime.config.Settings` 的 `notify_telegram_bot_token` / `notify_telegram_chat_id`。原代码运行到这里会 `ImportError`，架构测试实际抓到了一个真 bug。8 项架构测试已全过。

## 4. 本地同步组件部署（网页端，2026-12-15）

**入口**：`/review` → 数据同步 → 「下载同步组件」。服务端接口 `POST /api/review/agent/package`
用当前登录 token 与服务端地址生成 `panwatch-review-agent.zip`，不需要手工填写配置。

**压缩包内容**：`install.cmd`、`start_agent.cmd`、`README.txt`、`requirements-agent.txt`、
`tools/review_agent/*`（含已固化的 `selectors.json`）以及 agent 运行所需的 `src/modules/review/*` 子集。

**客户端部署步骤**：

1. 在用招商证券客户端的那台 Windows 机器上解压压缩包。
2. 双击 `install.cmd`：创建 `.venv` 并安装 `pywin32` / `fastapi` / `uvicorn`。
3. 双击 `start_agent.cmd`：保持窗口打开；脚本已写入 `PANWATCH_SERVER_URL`、`PANWATCH_AUTH_TOKEN` 等配置。
4. 回到网页端「数据同步」弹窗点「检测」，再点「数据同步」发起任务。

**新增本地更新/全量同步按钮与进度日志**（2026-12-15，版本 0.1.57）：同步弹窗新增「更新本地数据」「同步本地数据」，保留「立即同步」原流程。语义：更新本地数据只调用招商证券客户端下载并复检本地文件，不上传；同步本地数据不调用客户端，把本地全部 `.day` 与最新有效 `gpcw` 分块（200 文件 / 32MB）上传到服务端，用于首次初始化或全量重建；立即同步继续走差异检查→下载→上传差异→计算。本地 agent 新增 `/local/update`、`/local/upload`（均要求短期票据），任务响应增加 `mode`、`progressText`、`progressPercent`，`__main__.py` 配置 INFO 日志并记录任务状态、扫描/上传进度；前端显示进度条与本地状态。服务端财务导入允许为本批或已有 `bars/` 的标的切片。已发布本地 agent 并重启，部署 0.1.57。

**服务端状态为空根因修复**（2026-12-15，版本 0.1.56）：服务端 `/review/sync/status` 显示未知/0 不是查询问题，而是 `/opt/panwatch/data/review` 根本不存在、`review_strategy_summaries` 为 0；库里 3 个导入批次全部 `file_count=0`、`status=partial`，错误为“财务包长度 0 小于头部 20”。根因有三处：① `create_import`/`preview_imports` 对同一 `UploadFile` 先经 `_iter_day_payloads` 读完再 `await upload.read()`，财务包第二次读到空字节；② 本地 `_collect_diff_files` 把 `200025` 拼成 `200025.day`，实际文件是 `sz200025.day`，且会把 20 字节财务占位也上传；③ 上传器把 `trigger/importMode` 放在 multipart 字段而服务端要求 query 参数，且未解包响应 `data`。已改为一次读入所有上传文件、按市场前缀定位日线、跳过占位财报、query 传参并解包响应；补混合上传与差异文件测试。已发布本地 agent 并重启，部署 0.1.56。服务端仍为空是因为旧批次从未成功导入；需重新执行一次有效同步/全量初始化后状态才会出现真实值。

**立即同步无反应修复**（2026-12-15，版本 0.1.55）：按钮原本会创建任务并调用本地 `/sync`，但本地 `scan_files()` 对 9,515 个 `.day` 文件逐个整文件解析，751 MB 数据导致任务长时间停在 `checking` 且无界面提示；另外 `waiting_manual` 下用户关闭下载窗口会被误判上传并报 `done · runId=`。修复：新增 `read_day_last_date()` 只读文件末尾记录；`check_freshness` 用日期索引替代线性 `list.index`；本地 agent 启动任务立即写入扫描提示；前端增加「同步中…」禁用态、弹窗内消息与任务状态前置；`_observe` 关闭窗口后先复检，未达标保持 `waiting_manual`；上传器解包统一响应 `data` 并正确显示 `runId`。本机扫描实测 13.1 秒（9,515 个标的，滞后 14，缺财务 19 期）。已发布本地 agent 并重启，部署 0.1.55。

**修复网页调起的协议关联**（2026-12-15，版本 0.1.54）：用户截图显示 `panwatch-agent:///launch/` 报“没有与之关联的应用（1155）”。排查确认注册表键和 `AssocQueryStringW` 都正常，根因是本机发布器 `register_protocol_now` 用 `Path.as_posix()` 写入了 `"F:/.../launch_agent.cmd" "%1"`；Windows ShellExecute 对协议命令中的斜杠路径解析失败，改回反斜杠后 `panwatch-agent://launch` 与浏览器规范化后的 `panwatch-agent:///launch/` 都能成功调起 `/health`。`protocol_command` 统一用 `PureWindowsPath` 生成命令，`register_protocol_now` 注册后广播 `WM_SETTINGCHANGE`，技能规则与单测同步更新。网页 zip 的 `register_protocol.cmd` 使用 `%~dp0`，本来就生成反斜杠路径，无需改动；旧客户端重跑 `install.cmd` 即可刷新关联。本机已用 `publish_review_agent.py --register-protocol --restart` 发布并重启：注册表命令为 `"F:\jyw\study\python\PanWatch\panwatch-review-agent\launch_agent.cmd" "%1"`，`panwatch-agent://launch` 与 `panwatch-agent:///launch/` 的 ShellExecute 均成功，`/health` 200，监听 PID 38576 位于独立 cmd 窗口。服务端已用 `deploy.py --skip-pip --no-bump` 部署：`/pw/api/version` 返回 0.1.54-20261215160227，`/pw/api/health` 200，入口仍引用 `Review-D7kenm3l.js`（本次前端未改）。

**进入同步弹窗自动调起**（2026-12-15，版本 0.1.53）：打开「数据同步」弹窗与点「重新检测」都走同一流程：先查 `/health`，未启动则触发 `panwatch-agent://launch`，轮询最多 20 秒，就绪后刷新本地状态；「立即同步」也复用该流程。新增可注入依赖的 `frontend/src/lib/agent-launcher.ts` 与 3 项单测；浏览器若在异步检查后拒绝协议导航，可用「手动调起组件」按钮直接触发。已部署：`/pw/api/version` 返回 0.1.53，入口 `assets/index-DQt_eBne.js` 引用 `Review-D7kenm3l.js`，bundle 含协议与「重新检测」。

**网页调起本地组件**（2026-12-15，版本 0.1.52）：网页只能经用户确认后调起本机已注册的 URL 协议，不能直接启动任意 exe。新增 `panwatch-agent://launch`：`install.cmd` 注册 HKCU（无需管理员），处理脚本 `launch_agent.cmd` 先探测 `127.0.0.1:27531/health`，已运行则退出，未运行才 `start "" start_agent.cmd` 打开独立窗口。前端 `startSync` 在健康检查失败时导航到该协议并轮询最多 20 秒，就绪后自动继续创建同步任务。网页下载包与本机目录均含这两个脚本；本机用 `publish_review_agent.py --register-protocol` 注册。当时本机注册的命令值为 `"F:/.../launch_agent.cmd" "%1"`，该斜杠路径后来被证实会导致 1155（见 0.1.54 修复）。仍有一次浏览器外部程序确认，无法静默。2026-12-15 15:16 已部署：`/pw/api/version` 返回 0.1.52，health 200，入口 `assets/index-DHSf8cPQ.js` 引用 `Review-CpuHY0m8.js`，bundle 含 `panwatch-agent`；服务端生成的安装包确认含 `launch_agent.cmd` 与 `register_protocol.cmd`。

**同步界面收敛**（2026-12-15，版本 0.1.51）：按用户要求移除「上传数据」手工入口与弹窗（后端 `/review/imports` 保留，本地 agent 仍走该接口上传）；「数据同步」按钮改为打开状态弹窗，先展示服务端数据状态（日线截止、财务报告期、汇总标的数、非 fresh 数、最近批次）与本地数据状态（组件连接、日线基线、本地财务期、服务端可下载期、待下载期），再由「立即同步」按钮显式创建任务。当前**没有定时自动同步任务**，`trigger=schedule` 仅是可传标签，没有任何 scheduler 注册；界面已明确提示。新增 `GET /review/sync/status` 与本地 agent `GET /data-status`；`data-status` 只读文件，不启动客户端、不点按钮。本地 agent 已按 0.1.51 重新发布并以独立 cmd 窗口重启。2026-12-15 14:56 已部署 0.1.51：`/pw/api/version` 返回该版本，`/pw/api/health` 200，`/pw/api/review/sync/status` 未登录 401，入口 `assets/index-CBCj1KZO.js` 引用的 `Review-Ernxx1N6.js` 返回 200 且 bundle 已无「上传数据」文案。

**本机更新与自动重启**（2026-12-15，版本 0.1.50）：本机已解压目录在仓库根 `panwatch-review-agent/`。
源码改动后执行 `python .agents/skills/panwatch-local-delivery/scripts/publish_review_agent.py --restart`，
一条命令完成发布与重启；也可单独双击 `restart_review_agent.cmd`。重启脚本停掉旧进程后用 ShellExecute
打开 `start_agent.cmd`，agent 跑在**独立 cmd 窗口**、不依附 AI 会话；随后校验 `/health` 与新监听 PID。
AI 工具层无法直接拉起 `cmd.exe`，因此该窗口必须由用户本人运行脚本获得。

**设置信息**（`start_agent.cmd` 已自动写入；手工启动时按同名环境变量设置）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PANWATCH_TDX_DIR` | `C:\zd_zsone` | 招商证券客户端安装目录 |
| `PANWATCH_SERVER_URL` | 由网页写入 | PanWatch 服务端根地址，含 `/pw` |
| `PANWATCH_AUTH_TOKEN` | 由网页写入 | 当前浏览器登录 token，用于回传上传 |
| `PANWATCH_REVIEW_AGENT_PORT` | `27531` | 仅绑定 `127.0.0.1` 的本地端口 |
| `PANWATCH_REVIEW_AGENT_SECRET` | 开发默认值 | 与服务端票据密钥一致；生产可用环境变量覆盖 |
| `PANWATCH_REVIEW_AGENT_AUTO_CLICK` | `0` | 默认关闭；改为 `1` 才自动点下载按钮 |
| `PANWATCH_REVIEW_AGENT_SELECTORS` | 包内 `selectors.json` | 控件选择器位置 |
| `PANWATCH_REVIEW_AGENT_ALLOWED_ORIGINS` | 服务端 origin | 额外 CORS 来源，多个用逗号分隔 |

**约束**：浏览器与本地组件必须在同一台客户端机器；本地组件只监听回环地址，
`/sync` 必须携带服务端签发的 5 分钟票据；自动点击默认关闭，控件失配时降级 `waiting_manual`。

---

## 5. 2026-12-16 续作记录（版本 0.1.90-20261216181657）

### 5.1 写后自检落地（P6 遗留 #3 闭环）

- `compute_service.verify_persisted_stock`：按 [04-strategy §5.7](stock-review-design-04-strategy.md) 在同事务内做 5 条检查——窗口边界、日结果条数、末日收益、复算回撤（容差 1e-6）、卖出笔数与胜率；失败抛 `ReviewSelfCheckError`。
- `api_extra._recompute` 每只标的用 SAVEPOINT 圈出独立事务单元，写入后立即自检；失败只回滚该标的，旧结果保留并标 `data_quality="stale"`，同批其它标的已写入结果不受影响。
- 新增 `tests/test_review_selfcheck.py` 6 例（含端到端 savepoint 回滚）。

### 5.2 修复回测仓位口径（核心缺陷）

- **现象**：初始现金 `cash=1.0` 叠加整手买入 `floor(cash / (price × lot))`，价格 ≥ 0.01 元时永远取整为 0 手 → 真实价位股票的 21 条序列全部 `trade_count=0`、收益恒为 0；指数 `lot=0` 也永远不建仓。
- **修复**：个股改用 100 万名义本金 `INITIAL_CAPITAL` 按整手取整，收益曲线再除以本金归一到 1.0；指数按设计补「单位份额回放」（`units = cash / price`，卖出 `cash = units × price` 不清零，`shares` 恒 0，`current_status` 按持仓态判定）。
- **新增测试**：10 元价位整手买入得 9.8% 收益、科创板 200 股整手、指数份额回放净值连续。
- **影响**：0.1.57 起上传计算出的线上复盘结果均为 0 收益/无交易，部署 0.1.90 后需重新计算全部标的（页面「同步本地数据」后再触发计算，或 `POST /api/review/compute/start`）。
- **遗留风险**：`POST /api/review/imports` 默认 `compute=true` 且在 `async def` 内同步调用 `_recompute`，仍可能阻塞事件循环（12-16 事故根因残留）；建议默认改 `false` 或改为线程池执行。
