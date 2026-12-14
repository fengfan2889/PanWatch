# 账户资金变动记录设计

只解决一件事：编辑账户余额时留下资金流水（银行转入/转出），便于核对现金变化。
股票买卖的现金影响不在本表范围内。

## 1. 现状

**账户表** `accounts`（[models.py](file:///F:/jyw/study/python/PanWatch/src/platform/persistence/models.py#L66-L87)）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | Integer | 主键 |
| name | String | 账户名称 |
| available_funds | Float | 可用资金（人民币，绝对值） |
| enabled | Boolean | 是否启用 |
| live_trading_account_id | Integer | 关联实操盘账户，可为空 |
| created_at / updated_at | DateTime | 时间戳 |

注：表中没有“资金流水”，余额就是一个可以被直接覆盖的数值。

**余额写入点（共三处）**：

1. `POST /accounts` 创建账户时写入初始余额（[accounts.py](file:///F:/jyw/study/python/PanWatch/src/modules/portfolio/api/accounts.py#L182-L190)）。
2. `PUT /accounts/{id}` 账户编辑，前端 [AccountDialog.tsx](file:///F:/jyw/study/python/PanWatch/frontend/src/components/portfolio/AccountDialog.tsx) → [Stocks.tsx](file:///F:/jyw/study/python/PanWatch/frontend/src/pages/Stocks.tsx#L1106-L1124)，当前直接整体覆盖 `available_funds`（[accounts.py](file:///F:/jyw/study/python/PanWatch/src/modules/portfolio/api/accounts.py#L193-L210)）。
3. 配置模板导入 `templates.py` 按账户名覆盖 `available_funds`（[templates.py](file:///F:/jyw/study/python/PanWatch/src/modules/automation/api/templates.py#L769-L779)）。

其余代码只读余额（组合汇总、仪表盘、AI 上下文、实操盘持仓同步只回写 positions），不改余额。

## 2. 新表 `account_cash_flows`

| 字段 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| id | Integer | PK, autoincrement | 主键 |
| account_id | Integer | FK → accounts.id, ondelete CASCADE, index | 所属账户，删账户时流水一起删 |
| direction | String | NOT NULL | 资金方向：`in` 转入 / `out` 转出 |
| amount | Float | NOT NULL | 变动金额，始终为正数，方向由 direction 决定 |
| balance_before | Float | NOT NULL | 变动前可用资金，用于核对 |
| balance_after | Float | NOT NULL | 变动后可用资金，等于 before ± amount |
| source | String | NOT NULL, default `edit` | 写入来源：`opening` 期初 / `edit` 账户编辑 / `import` 模板导入 / `adjust` 手工校正 |
| note | String | default "" | 备注，编辑时可让用户填（如“银行卡转入”） |
| occurred_at | DateTime | NOT NULL, server_default now() | 资金变动时间，默认写入时刻 |
| created_at | DateTime | NOT NULL, server_default now() | 记录创建时间 |

索引：`(account_id, occurred_at)` 供按账户倒序查流水。

记账口径：金额统一人民币，与 `available_funds` 保持一致。

## 3. 与余额修改的联动

**接口不变形**：`PUT /accounts/{id}` 仍接收目标余额 `available_funds`，只增加一个可选 `note`。

写入时机（同一数据库事务内，先改余额后插流水，一起 commit）：

```
old = account.available_funds or 0
new = data.available_funds
delta = new - old

if abs(delta) >= 0.01:            # 余额确实变了才记账
    account.available_funds = new
    insert account_cash_flows(
        account_id   = account.id,
        direction    = "in" if delta > 0 else "out",
        amount       = abs(delta),
        balance_before = old,
        balance_after  = new,
        source       = "edit",
        note         = data.note or "",
        occurred_at  = now(),
    )
```

只改账户名 / enabled 时不产生流水。

**创建账户**：`POST /accounts` 若初始余额不为 0，补一条 `source="opening"`、`direction="in"`、`balance_before=0` 的流水，让期初也有起点。

**模板导入（当前未纳入）**：`templates.py` 仍会直接覆盖余额，本次不改 automation 模块，因此导入路径不产生流水。该路径下余额与流水会对不上，属于已知缺口；如需纳入，按同样规则比对旧值写 `source="import"` 流水即可。

**迁移**：新增 `Migration(142, "account_cash_flows", ...)`，建表后为每个已存在账户补一条 `source="opening"`、`amount=当前 available_funds`、`balance_before=0`、`balance_after=当前余额` 的期初记录，保证从上线时刻起账实可对。

## 4. 余额与流水不一致怎么处理

**核对公式**（只读检查，不自动改数据）：

```
期望余额 = Σ(in.amount) - Σ(out.amount)
差异     = account.available_funds - 期望余额
```

- 差异 ≤ 0.01：视为一致（浮点容差）。
- 差异 > 0.01：视为不一致。不自动补流水、不自动改余额，只在账户详情/流水列表顶部提示“流水与余额不一致，差异 X 元”。
- 人工处理：用户确认后手工记一条 `source="adjust"` 的校正流水（差额记入，`note` 写明原因），使两边重新对齐。校正本身也是流水，可追溯。

这样设计的原因：余额可被直接覆盖，系统无法判断差额到底是漏记的转账还是用户改错了数，自动“修正”会把错误固化。提示 + 人工确认是唯一安全的路径。

## 5. 页面设计：资金变动记录页

### 5.1 路由与入口

- 路由：新增 `/cash-flows`，页面组件 `frontend/src/pages/CashFlows.tsx`。
- 不加入主导航（保持现有导航项不变），作为持仓页的二级页面。
- 入口：持仓页（`/portfolio`）每个账户行的操作区新增「资金变动」图标按钮（`Receipt`），点击跳转 `/cash-flows?account_id={账户ID}`，页面按该账户预筛选。
- 页面右上角提供「返回持仓」按钮，回到 `/portfolio`。

### 5.2 布局与样式

沿用实操盘「明细交易记录」Tab 的现有做法，不另起一套：

- 页面外层 `space-y-4`；标题行显示图标、「资金变动记录」和“共 N 条”。
- 内容区 `card p-4`；筛选行在表格上方，左侧标题「资金流水」，右侧筛选控件。
- 表格：`table w-full text-[12px]`，表头 `border-b border-border/30 bg-accent/20 text-[11px]`、`px-4 py-2`；单元格 `px-4 py-2.5`；横向滚动容器使用 `overflow-x-auto scrollbar`。
- 金额、余额列右对齐并使用等宽字体。

### 5.3 列表字段

| 列 | 说明 |
| --- | --- |
| 时间 | `occurred_at`，`YYYY-MM-DD HH:mm:ss` |
| 账户 | `account_name` |
| 方向 | `direction`：转入 / 转出，用 Badge 区分（转入 `market-up`，转出 `market-down`） |
| 金额 | 恒为正数；转入显示 `+`，转出显示 `-` |
| 变动前 | `balance_before` |
| 变动后 | `balance_after` |
| 来源 | `source` 映射：期初 / 账户编辑 / 模板导入 / 手工校正 |
| 备注 | `note`，为空显示 `—`，过长省略并用 title 展示全文 |

### 5.4 筛选项

- 账户：共享 `Select`，选项为「全部账户」+ `GET /api/accounts` 返回的账户；选择结果写入 URL 的 `account_id`，刷新/分享后保持。
- 方向：共享 `Select`，选项为「全部方向 / 转入 / 转出」。
- 任一筛选变化都重置到第 1 页；空值在请求时转换为不传该参数（不使用空字符串请求）。

### 5.5 分页

- 后端分页，默认每页 20 条，排序 `occurred_at DESC, id DESC`。
- 底部分页控件沿用明细交易记录的轻量写法：左侧「第 x / y 页」，右侧「上一页 / 下一页」，`total ≤ 20` 时隐藏。

### 5.6 空态

- 无任何流水：「暂无资金变动记录。编辑账户余额后会自动生成流水。」
- 有筛选但无结果：「没有符合筛选条件的资金变动记录。」

### 5.7 查询接口

```
GET /api/accounts/cash-flows?account_id=1&direction=in&limit=20&offset=0
```

响应：

```json
{
  "total": 12,
  "limit": 20,
  "offset": 0,
  "flows": [
    {
      "id": 8,
      "account_id": 1,
      "account_name": "招商证券",
      "direction": "in",
      "amount": 2000.0,
      "balance_before": 1000.0,
      "balance_after": 3000.0,
      "source": "edit",
      "note": "银行卡转入",
      "occurred_at": "2026-12-11 18:30:00"
    }
  ]
}
```

- `direction` 仅接受 `in` / `out`，其它值忽略；`limit` 上限 200。
- 该接口只读，不触发任何余额变更。

## 6. 待确认与已知缺口

1. 模板导入（`templates.py`）覆盖余额时不写流水，导入后余额与流水会不一致；是否纳入需确认，纳入时写 `source="import"`。
2. 编辑弹窗仍只有「账户名 + 可用资金」，方向由差额正负自动判定；备注已支持通过 `PUT /accounts/{id}` 的 `note` 传入，但弹窗暂未提供备注输入框。
3. 第 4 节的“余额与流水不一致”提示本次未做页面展示，仅在数据层保留核对口径；需要时再在流水页顶部加差异提示。

## 7. 删除资金流水（已确认：只删记录，不改余额）

### 7.1 目标

资金变动记录页的每行增加「删除」按钮，用于删除记错的流水（如重复编辑产生的一笔转入）。**按用户确认的口径，删除只移除这条记录，不修改账户可用资金。**

### 7.2 核心决策：余额不动

删除后账户余额保持原值，流水之和与余额可能不一致——这是用户明确选择接受的后果，不再自动回退或重算余额（那些口径见上一版设计，未被采纳）。如需让账实重新对齐，由用户按第 4 节手工记一条 `source="adjust"` 的校正流水。

不新增字段、不做软删除/回收站，与实操盘明细流水保持一致的物理删除口径。

### 7.3 接口

```
DELETE /api/accounts/cash-flows/{flow_id}
```

响应：

```json
{ "success": true }
```

- `404`：`flow_id` 不存在（含并发下已被他人删除）
- 事务内：按主键查询流水 → 删除 → 一次 commit；不读写 `accounts.available_funds`
- 该接口不受 `account_id` 筛选影响，按主键删除
- 不新增迁移（复用现有表与字段）

### 7.4 前端

- 「资金流水」表格新增末列「操作」，`Trash2` 图标按钮（destructive 风格），`title` 写明删除后果；请求进行中禁用，避免重复提交。
- 点击后走现有 `useConfirm()` / `confirmAction`，文案明确「删除不可恢复，账户可用资金保持不变，删除后流水与余额可能对不上，可另行记一笔校正流水」。取消则什么都不做。
- 确认后调用 `DELETE`，成功后：
  - toast 显示「已删除流水，账户可用资金未变」
  - 重新拉资金流水列表（当前页；若删空本页且不是第 1 页，自动回退一页）
  - 不重新拉账户列表、不触发持仓/实操盘的 `refreshAll()`——余额与持仓均未变化
- 沿用页面现有硬编码中文，不新增 i18n。

### 7.5 影响范围

| 层 | 文件 | 改动 |
|---|---|---|
| 后端 API | `src/modules/portfolio/api/accounts.py` | 新增 `DELETE /accounts/cash-flows/{id}`（只删记录） |
| 前端页面 | `frontend/src/pages/CashFlows.tsx` | 新增操作列、确认弹窗、删除请求与列表刷新联动 |
| 后端测试 | `tests/test_account_cash_flows.py` | 删除记录消失、余额不变、其它账户不受影响、404 |
| 前端测试 | `frontend/tests/portfolio/cash-flows.test.tsx`（新增） | 删除按钮渲染、取消不请求、确认后请求与列表刷新、删除后分页回退 |
| 数据迁移 | — | 无 |
| 其它模块 | — | 无 |

### 7.6 验收口径

1. 每行出现删除按钮；点击弹出破坏性确认，文案含不可恢复与「余额保持不变」；取消不产生任何请求、数据不变
2. 删除一笔转入 ¥2000：该流水消失，账户可用资金**不变**
3. 删除一笔转出：余额同样不变
4. 删除期初流水：余额不变，不报错
5. 删除只影响该流水所属账户，其它账户的余额与流水完全不变
6. 删除后本页为空且当前页 > 1：自动回到上一页并重新加载
7. 并发重复删除返回 404，前端给出错误提示且不把已删行当成功
8. `tsc -b`、相关 vitest、相关 pytest 全部通过；部署后 `health=200`

### 7.7 风险与对策

| 风险 | 说明 | 对策 |
|---|---|---|
| 对账不一致 | 只删流水不改余额，Σ(in)−Σ(out) 与余额会失衡 | 确认弹窗与 toast 明确提示；需要对齐时用户按第 4 节手工记 `adjust` 流水 |
| 预期外的数据丢失 | 物理删除不可恢复 | 破坏性确认 + 明确文案；后续如需要再单独设计软删除 |
| 并发 | 两个请求删同一条 | 按主键查询，第二个 404；数据库事务保证原子性 |
