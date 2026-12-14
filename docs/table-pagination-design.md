# 分页表格导航栏统一改造设计（待确认后实现）

版本：v1.2（2026-12-12）
状态：用户已确认（2026-12-12 23:05 / 23:08 追加版本号授权）

## 1. 目标

所有带**分页导航栏**的表格统一具备：

1. 「首页」「末页」按钮（与现有「上一页」「下一页」并列）；
2. 「每页行数」下拉选择；
3. 每页行数默认 **1000 行**（按用户表述「默认1000页」理解为每页 1000 行，需确认）。

版本说明：项目技能默认禁止自动改版本说明；用户于 23:08 明确要求「改动版本号」，因此对本次交付破例做一次完整 release：patch 递增 VERSION 至 `0.1.24-20261212231806`、在 `changelog.json` 补本次变更条目、重新生成 `docs/CHANGELOG.md`。为使 `scripts/release.py check` 与 `tests/version/changelog.test.ts` 通过，同时清理了 11 条历史空条目并把 `release` → `version`、`stocks` → `ui` 两个旧模块值归一化。部署时仍用 `--no-bump`，避免部署脚本二次递增。

## 2. 范围盘点

全前端搜索 `Math.ceil` / `totalPages` / `setPage` / `offset` 后，存在**分页导航栏**的表格共 3 处：

| # | 页面 | 位置 | 当前每页 | 后端接口 | 后端 limit 上限 |
|---|---|---|---|---|---|
| 1 | 资金变动记录 | `frontend/src/pages/CashFlows.tsx` | 20 | `GET /api/accounts/cash-flows` | **200（需放宽）** |
| 2 | 实操盘-明细交易记录 | `frontend/src/pages/LiveTrading.tsx`（`!txSymbol` 时显示导航） | 20 | `GET /api/live-trading/transactions` | 100000（无需改） |
| 3 | 模拟盘-已平仓交易弹窗 | `frontend/src/pages/PaperTrading.tsx` | 20 | `GET /api/paper-trading/trades` | **200（需放宽）** |

**不纳入本次范围**（没有分页导航栏，只是固定 limit 拉取）：

- `History.tsx`（`limit=50` 单次拉取）
- `Evaluations.tsx`（`limit=200` 单次拉取）
- `NotificationInbox/NotificationPanel`（「加载更多」游标分页，不是页码导航）
- `Stocks.tsx` / `Opportunities.tsx` / `DiscoveryPanel.tsx`（固定 limit 拉取）
- 后端 `/api/live-trading/trades`（被 Stocks 页以 `limit=1000` 单次拉取，无导航）

## 3. 核心设计

### 3.1 共享组件

新增 `frontend/src/components/table-pagination.tsx`，导出 `TablePagination` 与 `PAGE_SIZE_OPTIONS = [100, 500, 1000]`（用户确认的选项范围）。

Props：

```ts
interface TablePaginationProps {
  page: number              // 0-based
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  onPageSizeChange: (size: number) => void
  disabled?: boolean        // 请求进行中禁用所有控件，避免竞态
  labels?: { first?, previous?, next?, last?, rowsPerPage? }
  formatPage?: (current: number, totalPages: number) => string
}
```

渲染规则：

- `total <= 0` 时返回 `null`（无数据时原来的三处也都不显示导航）。
- 左侧：`第 {page+1} / {totalPages} 页` + `每页 [1000 条 ▾]`（下拉仅 100 / 500 / 1000）；右侧：`首页 / 上一页 / 下一页 / 末页`。
- **即使只有 1 页也显示导航**，否则用户无法调整每页行数；这是与现状最明显的行为差异。
- 切换每页行数时统一把页码重置为 0，避免 offset 越界导致空白页。
- 「首页」/「上一页」在第 1 页禁用；「末页」/「下一页」在最后一页禁用。
- 中文页面沿用硬编码中文（项目现状）；模拟盘弹窗从 `configuration` 命名空间取 `tr('first') / tr('last') / tr('rowsPerPage')`，新增 zh-CN 与 en-US 的对应键，`previous/next` 复用现有键；页码格式通过 `formatPage` 保留原来的 `X / Y`。

### 3.2 三处接入方式

- **CashFlows**：`const PAGE_SIZE = 1000` 改为 `useState(1000)`；分页区域替换为 `<TablePagination ...>`；删除后回退一页的逻辑保持（加载 effect 中 `flows.length === 0 && page > 0` → `setPage(page - 1)`）。
- **LiveTrading 明细交易记录 Tab**：`const [txPageSize] = useState(20)` 改为 `useState(1000)`；过滤单只股票时（`txSymbol` 非空）仍一次性拉全并**隐藏导航**，与现有行为一致；未过滤时用共享组件。注意 `limit=100000` 的全量统计拉取与导航的 pageSize 互不影响。
- **PaperTrading 已平仓弹窗**：`const tradesPageSize = 20` 改为 `useState(1000)`；导航替换为共享组件；切换每页行数/首页/末页时 `setTradesPage(...)`；弹窗关闭后是否保留 pageSize 采用组件内 state（保留，与另两页一致）。

### 3.3 后端

| 文件 | 改动 |
|---|---|
| `src/modules/portfolio/api/accounts.py` | `list_account_cash_flows` 的 `min(limit, 200)` → `min(limit, 1000)` |
| `src/modules/paper_trading/api/paper_trading.py` | `list_trades` 的 `min(limit, 200)` → `min(limit, 1000)` |
| `src/modules/live_trading/api/live_trading.py` | **不改**（上限已是 100000） |

不新增数据库迁移；不涉及表结构、数据模型变更。

## 4. 影响范围

| 层 | 文件 | 改动性质 |
|---|---|---|
| 新增组件 | `frontend/src/components/table-pagination.tsx` | 新增 |
| 页面 | `CashFlows.tsx` / `LiveTrading.tsx` / `PaperTrading.tsx` | 接入组件、默认 1000、页码重置 |
| i18n | `frontend/src/i18n/locales/{zh-CN,en-US}/configuration.ts` | 新增 3 个键（首/末/每页行数） |
| 后端 | `accounts.py` / `paper_trading.py` | limit 上限 200 → 1000 |
| 测试 | `frontend/tests/portfolio/cash-flows.test.tsx`、`frontend/tests/portfolio/live-trading-transaction-tab.test.tsx` | 适配默认 1000 + 新增导航断言 |
| 测试 | `tests/test_account_cash_flows.py`、`tests/test_paper_trading*.py`（如存在） | 新增 limit=1000 用例 |
| 版本号/更新说明 | `VERSION` / `frontend/src/data/changelog.json` / `docs/CHANGELOG.md` | 用户明确授权后 patch 递增并补本次条目，部署时 `--no-bump` |

当前工作区不干净：资金流水功能（刚部署，未提交）、stock-review 设计文档、`docs/prototype/` 等均未提交。本次只改上表列出的分页相关文件，**不碰 stock-review 文档与 prototype，不提交、不推送、不改版本说明**。

## 5. 验收口径

1. 三处表格导航均出现「首页 / 上一页 / 下一页 / 末页」四个按钮和「每页行数」下拉，选项 20/50/100/500/1000，默认 1000。
2. 首页/末页按钮在对应边界禁用；点击后跳到第 1 页 / 最后一页；请求中的 `offset` 与 `(page-1)*pageSize` 一致。
3. 切换每页行数后页码回到第 1 页，请求参数 `limit` 等于所选值；单页数据（total < pageSize）也显示导航，可继续切换。
4. 资金流水 `GET /api/accounts/cash-flows?limit=1000` 与模拟盘 `GET /api/paper-trading/trades?limit=1000` 不再被截断到 200 条。
5. 实操盘按股票过滤时仍一次性拉全、不显示导航（保持现状）。
6. 资金流水「删空非首页回退一页」行为保持；唯一变化是默认 1000 行时通常只有 1 页。
7. `tsc -b`、相关 vitest、相关 pytest 全部通过；`git diff --check` 干净。

## 6. 风险与对策

| 风险 | 说明 | 对策 |
|---|---|---|
| 一次渲染 1000 行卡顿 | 三个表格当前均无虚拟滚动，1000 行 DOM 有性能开销 | 先按需求交付；若实测卡顿，后续单独加虚拟滚动，不在这次混做 |
| 后端 limit 放大 | 200 → 1000，单次响应体积增大 | 仅放开这两个明确需要的接口；SQL 仍走 offset/limit，不改查询结构 |
| 现有测试假设每页 20 条 | 两个前端测试用 21/25 条构造 2 页场景 | mock 改为读取请求中的 `limit`；需要 2 页时先通过下拉选 20，或构造 >1000 条数据 |
| 只有 1 页也显示导航 | 与原先隐藏行为不同，但必须暴露每页下拉 | 设计文档与验收口径明确；测试相应更新 |
| 模拟盘 i18n | 新增 3 个键需同步两种语言 | zh-CN/en-US 同批修改，缺键时 `tr()` 有 defaultValue 兜底 |

## 7. 用户确认结果（2026-12-12 23:05）

1. 「默认1000页」= 每页默认显示 **1000 行**。✅
2. 下拉选项采用 **100 / 500 / 1000**（不含 20/50）。✅
3. 基于当前未提交工作区继续实现，只改上述分页相关文件；不提交、不推送、不改版本说明。✅

据此，前端测试中原来用 21/25 条构造两页的用例需要改为 101+ 条（最小每页 100）。

4. 23:08 追加授权：「改动版本号」——本次破例执行 release 三件套（VERSION patch → `0.1.24-20261212231806` + changelog 条目 + CHANGELOG.md 重新生成），部署时 `--no-bump`。旧空条目与两个旧模块值一并清理以通过版本一致性测试。
