# 个股与指数复盘（招商证券数据）设计文档 · 策略引擎

> **版本**: v0.7　**日期**: 2026-12-14
> **本文件在整套设计中的位置**：第 5 份（共 8 份），策略扩展点与计算语义
> **上游**：[索引与总览](stock-review-design.md)（D6、D8、D18、D26）、[文件存储](stock-review-design-02-storage.md)（读取口径）、[数据模型](stock-review-design-01-data-model.md)（汇总表与日结果表）
> **下游**：[上传解析](stock-review-design-03-parsers.md)（触发重算）、[API](stock-review-design-05-api.md)（结果如何被读取）、[测试与验收](stock-review-design-06-test-acceptance.md)
> **v0.5 变更**：新增 5.7「结果写入、重算与覆盖」——结果按交易日逐行落库，写入以「标的」为事务单元，覆盖一律走「先删后插」，窗口滑动时整序列重建。
> **v0.7 变更**：§5.3 策略表新增第 7 个策略 **`score_total`（总分）**——复用系统既有综合评分（−9~+9），只做 `score >= 3` 买入 / `score <= -3` 卖出两端切换，中间不动作；评分实现下沉 `platform/analytics/kline_score.py`，与前端 `kline-scorer.ts` 用共享 fixture 锁一致性。策略数 6 → **7**，单标的序列 18 → **21**，单标的日结果上限 5,250 行（§5.7）。完整口径（阈值、分值日志、`is_best` 参与方式）见 [列表与总分策略设计](stock-review-list-and-score-strategy-design.md) §2。
> **v0.6 变更**（按 2026-12-11 评审修订）：① 新增「价格域」口径——股数、止损、收益统一用复权价 `price_adj`，原始价只做展示，消除假亏损与除权日误止损（S3）；② 指数净值改为**连续**，删除「卖出回到 1.0」（S4）；③ 区间改为**上一年最后一个交易日**锚点，日常只追加、跨年才重建，避免每天全市场重建 2,430 万行（M1）；④ 成交价补涨跌停顺延（M11）；⑤ 股数按板块取整，科创板 200 股起（M12）；⑥ 复权因子 `P₀` 取事件日前最后一个有行情的交易日，除零不中断（M13）；⑦ 绩效实现下沉到 `platform/analytics`，不再跨模块 import `backtest`（M5）。
> **交叉引用约定**：章节号沿用原设计文档编号（如 `4.6.11`）；指向其他文件时写成「[文件名](链接) §x.y」，不写裸章节号。本文件不重复粘贴其他文件的表格与结论。
> **章节归属**：§1–§3 [索引](stock-review-design.md)｜§4.1–§4.5、§4.7 [数据模型](stock-review-design-01-data-model.md)｜§4.6、§4.8 [文件存储](stock-review-design-02-storage.md)｜§5 [策略引擎](stock-review-design-04-strategy.md)｜§6 [上传解析](stock-review-design-03-parsers.md)｜§7–§9 [API](stock-review-design-05-api.md)｜§10–§13 [测试与验收](stock-review-design-06-test-acceptance.md)｜§14 [待确认](stock-review-design-07-open-questions.md)

## 5. 策略扩展点

### 5.1 接口与类型

```python
@dataclass(frozen=True)
class StrategyMeta:
    code: str
    name: str
    description: str
    buy_rules: tuple[str, ...]
    sell_rules: tuple[str, ...]
    panel_code: str               # macd / boll / ma / kdj / none
    default_params: dict
    default_stop_mode: str        # strict / normal / none
    requires_fundamentals: bool = False   # 本期 7 个策略（含总分）均为 False
    version: str = "v1"

class ReviewStrategy(Protocol):
    meta: StrategyMeta
    def generate(self, bars: Sequence[ReviewBar], params: dict,
                 stop_mode: str,
                 fundamentals: FundamentalView | None = None) -> StrategyOutput:
        """返回买入/卖出信号、指标序列、数据质量标记；不读写数据库，不访问文件。"""
```

- 策略实现**纯函数化**：输入已按日期升序的（复权）价格序列与参数，输出信号与副图序列；不触碰 ORM、不访问外部行情、不感知文件。
- 个股与指数共用同一套实现：区别只在输入——指数没有复权事件（`adjustMode="none"`）、没有财务（`fundamentals=None`），价格是点位。
- `StrategyOutput` 包含 `signals: list[SignalPoint]`、`panels: dict[str, list[float | None]]`、`quality: "ok" | "insufficient"`。
- 止损不写在策略内部：`engine.py` 按 `stop_mode` 统一施加，保证三档可比。

### 5.2 注册表

```python
_REGISTRY: dict[str, ReviewStrategy] = {}

def register(strategy: ReviewStrategy) -> None: ...
def get(code: str) -> ReviewStrategy | None: ...
def list_strategies(enabled_only: bool = True) -> list[ReviewStrategy]: ...
```

- `strategies/__init__.py` 导入内置模块以触发注册（与 `backtest/__init__.py` 风格一致）。
- 新增策略 = 新增一个文件 + 调用 `register()` + 在配置表补默认行；无需改 API、页面、表结构、文件格式。

### 5.3 内置策略

| code | 名称 | 买点 | 卖点 | 参数（默认） | 默认止损档位 | 副图 |
|---|---|---|---|---|---|---|
| `dual_ma` | 双周期均线 | 短周期均线上穿长周期均线 | 下穿 / 触及止损线 | fast=5, slow=60（截图） | normal(10%)（截图 4） | MA5 / MA60 |
| `long_ma` | 长周期均线 | 短均线上穿长均线 | 下穿 / 止损 | 待确认（建议 20/120，Q16） | normal(10%)（截图 4） | 均线 |
| `short_ma` | 短周期均线 | 短均线上穿长均线 | 下穿 / 止损 | 待确认（建议 5/10，Q16） | strict(5%)（截图 4） | 均线 |
| `boll` | BOLL | 股价向下突破下轨 | 向上突破上轨 / 止损 | period=20, std=2 | normal(10%) | 上/中/下轨 |
| `macd` | MACD | DIF 上穿 DEA（金叉） | DIF 下穿 DEA（死叉）/ 止损 | fast=12, slow=26, signal=9 | strict(5%) | DIF/DEA/MACD |
| `kdj` | KDJ | K 上穿 D（金叉） | K 下穿 D（死叉）/ 止损 | n=9, m1=3, m2=3 | none（截图 4） | K/D/J |
| `score_total` | 总分 | 综合评分 `score >= 3` | 综合评分 `score <= -3` / 止损 | buyThreshold=3, sellThreshold=-3 | normal(10%) | 分值曲线 |

`score_total` 是**增补策略**（见 [列表与总分策略设计](stock-review-list-and-score-strategy-design.md) §2）：复用系统既有综合评分（7 组权重，区间 −9~+9，口径见 [技术指标说明](technical-indicators/README.md) §12），**只做买入/卖出两端切换**，中间 `-2 ~ +2` 不动作；评分实现下沉 `platform/analytics/kline_score.py`，与前端 `kline-scorer.ts` 用共享 fixture 锁一致性。因此策略数由 6 变 **7**，单标的序列由 18 变 **21**（7 × 3 档）。

文案默认值来自截图（产品文档第 11 节）；「长周期 / 短周期」详情未在截图中出现，参数与文案必须在实现前确认（Q16、Q17）。

指数复用同一组策略：指标在点位序列上同样成立，结果是**点位回测**，不代表可交易收益。页面在指数行与详情页加「指数」徽标，且不下「买入 / 卖出」类结论。

### 5.4 配置播种与覆盖

- 新增 `ensure_review_strategy_configs()`，对齐 `ensure_strategy_catalog()`（`strategy_catalog.py:84-134`）：按 `strategy_code` 插入缺失行；`display_name / description / buy_rules / sell_rules / default_stop_mode / strategy_version` 以代码默认为准更新；`enabled / display_order / params` 以数据库为准，不被覆盖。
- 启动时由 `bootstrap/application.py` 调用一次；失败只记日志，不阻塞启动。
- 配置读取走 `ReviewService.list_strategies()`，返回「代码默认 + 数据库覆盖」合并后的 DTO。

### 5.5 计算语义

所有口径为**建议默认**，未确认项见产品文档第 10 节。

| 项 | 规则 |
|---|---|
| 区间 | `window_end` = 文件内最后一个交易日；`window_start` = **上一年最后一个交易日（固定锚点）**，数据不足取最早（Q13）。锚点在自然年内不动，因此新增交易日只需**追加**当日行，不必整序列重建 |
| 窗口前移 | 只在**跨年**（锚点变化）时整序列重建一次；跨年后首日一次性重算全部标的。日常增量写入见 5.7「增量追加」行。理由：若「每天整体前移一天」，全市场 113,400 条序列 × 250 行 ≈ 2,835 万行每天全删全插（约 2.4–2.9 GB 库 + WAL 膨胀），耗时不可控（评审 M1） |
| 指标预热 | 用文件内 `window_start` 之前的全部历史计算指标；信号只在 `[window_start, window_end]` 内生效 |
| **复权** | 指标与收益曲线使用**等比前复权**序列；成交价、`current_entry_price`、交易明细使用**原始价**。**两个价格域必须显式区分、不得混算**（此前混用会产生假亏损与假止损，见下表「价格域」） |
| **价格域** | 引擎内部一律用 `price_adj`（复权价）做**股数取整、止损比较、收益计算**；`price`（原始价）只用于成交价展示与交易明细。落地字段：交易明细 `price`（原始）、`price_adj`（复权）；汇总/日结果里的 `current_entry_price` 记原始价，另存 `entry_price_adj` 供止损与收益使用。理由：用原始价买、用复权价估值，建仓当天净值就会凭空低于 1（跌幅≈1−复权因子），分红越多失真越大；除权日原始收盘腰斩还会立即误触发 10% 止损 |
| 复权事件来源 | 同目录的 `corporate_actions.csv.gz`（由 `gbbq` 解析生成，4.6.5）；不查库 |
| 复权因子 | 对每只票按除权日**倒序**累乘：`f = (P₀ − 每股派息 + 配股价 × 每股配股比例) / (P₀ × (1 + 送转比例 + 配股比例))`，其中「每 10 股」数值先 ÷10；`P₀` 取**事件日前最后一个有行情的交易日收盘（原始价）**——不是「前一自然交易日」，除权日紧邻停牌时前者为空。`P₀` 缺失或 `P₀ ≤ 0` → 该事件跳过、因子按 1.0 处理、批次记 `adjust_warnings`（不中断整批、不除零） |
| 无事件 | 视为不复权；页面标注「复权事件缺失」，`params_snapshot.adjustMode="none"`，`data_quality` 仍为 `ok`。**指数属此情形**，但页面不标「缺失」，改为标「指数（点位复盘）」 |
| 财务因子 | 本期 7 个策略都不消费财务数据（`requires_fundamentals=False`），引擎仍加载 `FundamentalView`（658 列原始数组）放入上下文；未来财务策略必须用 `latestAsOf(tradeDate)` 取值，禁止用报告期直接对齐交易日（避免未来函数，Q36） |
| 信号确认 | 以当日收盘后的指标值为准（Q10） |
| 成交价 | 信号次日开盘价（原始价）；次日停牌则顺延到下一个可交易日（Q10）。**涨跌停也要顺延**：开盘价即涨停（或一字板）时不买入、开盘即跌停时不卖出，顺延到下一个能成交的交易日，顺延超过 10 个交易日则该信号作废并记 `skipped_signal`。不做这一层会系统性高估收益（尤其连板票） |
| 全仓 | 买入按 `floor(cash / price_adj / lot) * lot` 股，余款留现金；卖出清仓（Q12）。`lot` 按板块取：主板/创业板 100、科创板（688/689）**200 起、之后 1 股递增**、北交所 100 起、之后 1 股递增；取整口径写进 `params_snapshot.lotRule` |
| 全仓（指数） | 指数不可交易，按**单位份额**回放：建仓时以 `1 份 = 1 / 建仓点位` 折算，`shares` 记 `0`（不适用）、`cash` 记 1.0；持有期净值 `equity_t = cash + shares × 点位_t` 退化为 `点位_t / 建仓点位`；**卖出时 `cash` 记当时净值、不清零**，净值曲线连续。**不写「卖出回到 1.0」**——那会把该段累计收益抹掉，让回撤与夏普全错。因此收益、回撤、夏普与个股同口径可比，但不产生股数、金额与手续费的语义 |
| 交易明细（指数） | `price` 记点位（原始）、`price_adj` 记同一时点折算后的点位（指数不复权，两者相等）；`shares` 恒为 `0`，`holding_days` / `return_pct` 照常计算；页面在指数详情把「价格」列标题改为「点位」 |
| T+1 | 买入次日起才允许卖出 |
| 止损 | `stop_ratio`：strict=0.05、normal=0.10、none=None；**收盘复权价 ≤ `entry_price_adj` × (1 − ratio)** 时，次日开盘卖出（Q11）。两端必须同处复权域，否则除权日原始收盘腰斩会立刻误触发 |
| 同日冲突 | 止损优先于策略卖出信号（Q15） |
| 费用 | 默认 0；`params_snapshot` 保留 `feeBps` / `slippageBps` 占位（Q12） |
| 期末持仓 | 按最后收盘价计入浮动收益，`current_status="holding"`，并写一条 `final_liquidation` 交易（Q14） |
| 收益曲线 | 每交易日 `equity = cash + shares × 复权收盘`（指数 `shares=0` 时按上一条的份额口径）；区间首日归一化 1.0；`strategyPct=(equity-1)×100`，`stockPct=(复权收盘/区间首日复权收盘-1)×100`。**每个交易日写一条日结果行**（01-data-model §4.3.4），不是算完塞进一个 JSON |
| 绩效 | 复用 `backtest/metrics.py` 的口径（`total_return`、`max_drawdown` 返回正数、样本标准差、`sharpe` rf=0 / 252 日年化、`win_rate` 按已平仓交易），但**实现下沉**到 `src/platform/analytics/metrics.py`，`backtest` 改为调用它——`review` 不跨模块 import `backtest`，否则架构约束与 `test_architecture_boundaries.py` 都对不上（该测试实际只拦 `modules/*/{models,repository,api}`，纸面约束等于没有） |
| 数据不足 | 指标窗口不足或有效交易日过少时 `data_quality="insufficient"`，不产出收益与交易 |

### 5.6 指标复用方案

现状：`kline_collector.py` 内 `_calculate_ma:179`、`_ema:185`、`_calculate_macd:226`、`_calculate_kdj:267`、`_calculate_boll:305` 均为私有函数，且 BOLL 只返回最后一天。

设计：

1. 新增 `src/platform/marketdata/indicators.py`，提供 `ma_series` / `ema_series` / `macd_series` / `kdj_series` / `boll_series`。
2. 把现有函数体迁入新模块，`kline_collector` 改为导入调用（行为不变），删除原地私有实现，避免两份口径。
3. `engine.py` 只做 `ReviewBar → list[float]` 的输入适配，不重复数学实现。
4. 新增纯函数单测，用现有 K 线用例回归，确保迁移前后数值一致。

### 5.7 结果写入、重算与覆盖

一次 run 对每个「标的 × 策略 × 止损档位」产出 1 行汇总 + N 行日结果（N = 窗口内交易日数，通常约 250）+ M 行交易。写入规则如下，与 01-data-model §4.3.4、§4.3.5 的粒度一一对应。

| 场景 | 写入动作 | 如何避免重复日期 |
|---|---|---|
| 常规计算（上传后增量 / 手动重算） | 以**标的**为事务单元：UPSERT 该标的 21 条汇总行（按 `(stock_key, strategy_code, stop_mode)` 命中则更新，`id` 保持不变）→ 删除该 `summary_id` 下全部日结果 → 批量插入新点 → 重写交易明细 | 同一事务内「先删后插」；`(summary_id, trade_date)` 唯一索引兜底。**不用 `INSERT OR REPLACE`**：重复插入应立刻报错并回滚，暴露的是上游算重了，而不是被静默吞掉 |
| 日常增量（新增 1 个交易日，锚点未变） | **只追加**：为该标的 21 条序列各插入 1 行日结果（`trade_date = 新交易日`），再 UPSERT 21 条汇总（末值/回撤/夏普/交易数按序列重算）；历史点一行不动 | `(summary_id, trade_date)` 唯一索引兜底；插入前先按该 `trade_date` 删一次（重跑幂等），不删整段 |
| 跨年（锚点前移） | **整序列重建**：`window_start` 与 `window_end` 同时前移，归一化基准落到新首日，旧点与新点基准不同，混在一张表里就是两条不同基准拼成的假曲线 | 删除 + 全量插入；旧日期点随删除消失，不会与新区间重叠。跨年后首日一次性重建全市场 |
| 同一 run 重跑（失败重试） | 与常规计算完全相同，天然幂等：第二次执行产生与第一次相同的行集合 | 唯一索引 + 先删后插 |
| 只重算某一个止损档 | 档位是序列身份的一部分。三档默认一次算完一起写；单独重算某档时只重建该档的汇总与日结果 | 另两档的行完全不动，也不产生重复 |
| 策略口径升版（`strategy_version` 变化） | 全量重算；唯一键不含版本号，新版本覆盖旧版本 | 页面只展示最新口径；历史口径由 `params_snapshot` 解释（06-test-acceptance §11） |
| 新增策略后重算 | 只为新策略新建序列；已有序列不动 | 唯一键按 `strategy_code` 区分 |
| 计算失败 | 回滚该标的的整个事务，旧结果保持原样并标 `data_quality="stale"`，标的键记入 `failed_stock_keys`，run 置 `partial` | 失败不会留下半条曲线：日结果与汇总同事务，不存在「汇总更新了、日点还是旧的」 |

- **批量与分批**：单标的日结果上限 = 21 序列 × 250 点 = 5,250 行，正好一次 `executemany` 写完，因此分批单位就是标的，不需要再切更小的块；全市场 5,400 个事务，任一批失败不影响其余。
- **写后自检（同事务内执行，失败即回滚该标的）**：
  1. `window_start = min(trade_date)`、`window_end = max(trade_date)`；
  2. `count(日结果) = trade_date_count`；
  3. 末日 `strategy_pct = strategy_return_pct`，末日 `stock_pct = stock_return_pct`；
  4. 用日结果序列复算最大回撤，与 `max_drawdown_pct` / `stock_max_drawdown_pct` 一致（容差 1e-6）；
  5. `count(卖出交易) = trade_count`，`win_count / trade_count = win_rate`。
- **为什么汇总也要落库，而不是全由日序列实时算**：排行要对 9.7 万条序列按收益率排序，实时算就得先读 2,400 万行再在应用层算回撤与夏普，列表页每次打开都要重跑一遍；汇总行让排序走索引（4.4），日序列只负责曲线。两者的一致性由上面的自检 + 定期 `GET /review/consistency` 保证，不靠「记得同时改两处」。

---
