# 实操盘买卖同步资金账户余额设计

版本：v1.1（2026-12-14）
状态：已实现、本地验证通过并部署于 `0.1.32-20261214105123`（相关 pytest 23 项通过，其中余额同步 7 项；线上余额已校正到 4181.0 并记 1 条 edit 流水；未新增 changelog 条目，未提交）。备份：`/opt/panwatch/data/panwatch_balance_sync_20261214105105.db`。

## 1. 背景与问题

用户今天录入一笔三花智控（002050）买入 `id=719`（100 股，amount=3419 含 5 元费用，source=manual），发现资金账户 `accounts.available_funds` 没有变化，期望买卖时同步更新账户余额。

线上现状（已查证）：

| 项 | 值 |
|---|---|
| 资金账户 | `accounts.id=2` 招商证券，余额 **7600.00**，`live_trading_account_id=1` |
| 实操盘账户 | `live_trading_accounts.id=1` 招商证券 |
| 今天那笔 | `live_trading_transactions.id=719`，买入 3419.00（含费用 5.00） |
| 资金流水表 | `account_cash_flows` 95 条，全部银行转账，净 +18059.00；不含股票买卖 |

根因：`create_manual_transaction` 只写原始流水 + 重算持仓，**从不更新 `accounts.available_funds`**。这是现有设计缺口，不是偶发 bug。

## 2. 用户已确认口径

1. **扣款金额**：含费用实际收付——买入扣流水的 `amount`（如 3419），卖出加流水的 `amount`，与记一笔弹窗、历史导入口径一致。
2. **是否写资金流水**：不写。买卖只改 `accounts.available_funds`，不往 `account_cash_flows` 落记录，保持该表"只记银行转入/转出"的口径。
3. **删除/改方向回滚**：同步。删除买入退回扣款、删除卖出扣回收入；改方向净变化为 ±2×amount。
4. **历史余额**：不做全量重算。当前余额 7600 已体现历史买卖，只补扣今天这笔三花智控买入 3419，校正到 **4181.00**。

> 重要澄清：用户最初说"合并资金流水和股票购买记录计算余额"，但 2008 年以来的银行流水已包含历史买卖的资金来源，重复累加会得 9686.79 / 13749.25 等错误值。最终确认以当前 7600 为既定基数，历史不动，只补今天这笔。

## 3. 核心设计

### 3.1 账户关联

复用 `importer.sync_positions_to_portfolio` 的账户定位逻辑：优先 `accounts.live_trading_account_id == live_account_id`，未关联时按唯一同名账户兜底并写回关联字段。抽公共函数 `find_portfolio_account(db, live_account_id)` 供余额同步与持仓同步共用。

### 3.2 买卖改余额

新增 `apply_trade_cash_effect(db, live_account_id, direction, amount)`：

- 由 `live_account_id` 定位资金账户 `Account`；找不到或同名多义则**跳过余额同步**（记日志），不影响买卖本身成功。
- 现金影响：`buy → -amount`，`sell → +amount`，`amount` 为含费用实际收付。
- `account.available_funds = round(old + effect, 2)`，同一 session 随买卖一起 commit。
- 不写 `account_cash_flows`。

### 3.3 各入口接入

| 入口 | 余额动作 |
|---|---|
| `POST /transactions/manual` | 新增成交后 `apply_trade_cash_effect(buy/sell, amount)` |
| `DELETE /transactions/{id}` | 删除前取 tx.direction/amount，删除后反向：`buy → +amount`，`sell → -amount` |
| `POST /transactions/{id}/flip-direction` | 原方向按旧金额反向回滚，新方向按 `成交额 ± 费用` 重算 `amount` 后入账（买入 `+费用`、卖出 `−费用`） |

所有余额调整与流水写入/删除、重算在同一事务内提交，异常一并 rollback。

### 3.4 历史余额校正（一次性）

线上 `accounts.id=2` 余额从 7600.00 校正到 **4181.00**（补扣今天三花智控买入 3419）：

- 操作前备份线上数据库。
- 通过 `PUT /accounts/2` 的既有逻辑记一条 `edit` 流水，差额 −3419，note 注明"补扣 002050 三花智控买入"。
- 校正后核对余额 4181.00，资金流水表新增 1 条 edit（转出 3419）。

## 4. 影响范围

| 层 | 文件 | 改动 |
|---|---|---|
| 后端 API | `src/modules/live_trading/api/live_trading.py` | 三个入口接入余额同步；抽 `find_portfolio_account`、`apply_trade_cash_effect` |
| 复用 | `src/modules/live_trading/importer.py` | 账户定位抽公共函数，持仓同步改为调用（可选，避免重复） |
| 后端测试 | 新增 `tests/test_live_trading_balance_sync.py` | 新增/删除/改方向的余额变化、账户隔离、找不到账户时不影响买卖、含费用金额口径 |
| 数据 | 线上 `accounts.id=2` | 一次性余额校正到 4181.00 + 1 条 edit 流水 |
| 前端 / 迁移 | — | 无 |

## 5. 验收口径

1. 记一笔买入 3419 → 对应资金账户余额减少 3419；卖出 4464.76 → 余额增加 4464.76
2. 删除买入 → 余额回补 3419；删除卖出 → 余额扣回对应金额
3. 买入翻卖出 → 先撤销买入含费扣款，再按卖出净收入入账；卖出翻买入反之，流水 `amount` 同步按新方向重算（不再多记 2×费用）
4. 余额调整与流水/重算同事务，异常回滚后余额不变
5. 找不到关联资金账户时买卖仍成功，只跳过余额同步
6. 历史校正后线上余额 4181.00，资金流水新增 1 条 edit 记录
7. 相关 pytest 全绿；`git diff --check` 干净
8. 按技能规则递增版本号并刷新日期（不写版本说明）；不提交、不推送

## 6. 风险与对策

| 风险 | 说明 | 对策 |
|---|---|---|
| 余额与资金流水净额不一致 | 买卖不写流水，余额 ≠ 银行流水累计 | 用户已接受：该表只记银行转账；买卖只走余额字段 |
| 重复全量重算 | 每次买卖都重算全部余额会覆盖历史既定值 | 只在增量点调整；历史校正只做一次 |
| 同名账户多义 | 未关联且同名账户多个时无法定位 | 跳过余额同步并记日志，不阻断买卖 |
| 历史校正基数 | 7600 是用户既定值，补扣 3419 → 4181 | 操作前备份数据库，校正流水 note 留痕 |
| 费用口径 | 含费用 vs 仅成交额 | 采用流水 `amount`（含费用实际收付），与弹窗、导入口径一致 |
