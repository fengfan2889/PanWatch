# MACD 信号增强需求与设计

- 日期：2026-12-07
- 状态：需求已确认，按本文实现
- 适用范围：技术面摘要、K 线评分卡、策略候选、AI 上下文中的 MACD 表述
- 命名约定：面向用户的“柱体”统一写作“MACD柱体”，避免与成交量柱等其他柱形混淆；后端字段名保持 `macd_hist_*` 不变

## 1. 背景

当前 PanWatch 的 MACD 判断位于 `src/platform/marketdata/collectors/kline_collector.py`：

- `_calculate_macd()` 计算 `DIF`、`DEA`、`HIST`
- `calculate_technical()` 只要 `DIF > DEA` 就把 `macd_cross` 标成“金叉”，否则标成“死叉”
- `get_kline_summary()` 输出 `macd_status = 金叉(N日)` 或 `死叉(N日)`
- 前端 `kline-scorer.ts` 与 `kline-summary-dialog.tsx` 用 `macd_status.includes('金叉')` 和 `macd_hist > 0` 生成加分项

问题：

1. “金叉 / 死叉”目前表示**状态**，只要 DIF 一直在 DEA 上方，就会连续多日重复显示金叉。
2. “MACD柱体为正 / 为负”只表示MACD柱体在零轴上方还是下方，不能表达MACD柱体是在放大还是缩短。
3. 缺少MACD柱体局部反转形态的识别。

本次需求是把金叉/死叉改为**交叉事件窗口**，把MACD柱体评分改为**趋势方向**，并新增**MACD柱体反转**识别。

## 2. 需求确认

已确认的需求如下：

| 编号 | 需求 | 需求描述 | 当前状态 |
|---|---|---|---|
| R1 | 金叉 / 死叉事件化 | 只有发生 DIF 上穿 DEA 或下穿 DEA 时，才标记为金叉 / 死叉；交叉前后两个交易日视为该交叉的影响窗口 | 当前是状态判断，需改 |
| R2 | MACD柱体趋势替代MACD柱体正负评分 | 去掉“MACD柱体为正 +1 / 为负 -1”的评分项，改为“MACD柱体上行 / MACD柱体下行”；上行可发生在负值区，下行也可发生在正值区 | 当前按 `macd_hist` 符号评分，需改 |
| R3 | MACD柱体趋势 3 日确认 | 用最近 3 个交易日的MACD柱体值确认趋势：连续两次增加为上行，连续两次减少为下行 | 当前无该字段，需新增 |
| R4 | MACD柱体反转 | 用最近 5 个交易日识别局部反转：两上两下且中间为顶，称“MACD柱体上行反转”；两下两上且中间为底，称“MACD柱体下行反转” | 当前无该字段，需新增 |
| R5 | 文档先行 | 先写文档、确认后再改业务代码 | 已确认，随后实现 |

### 边界确认状态

1. **“前后两交易日”（已确认）**：以交叉点为圆心，历史序列上标注 `i-2` 到 `i+2` 共 5 根 K 线；当前实时信号只取已经发生的部分，即交叉当日及之后 2 根，共 3 根，避免未来数据泄漏。
2. **趋势和反转是否要求严格单调（已确认，按本文理解）**：使用严格递增 / 严格递减；任意相邻两值相等即视为“持平 / 不反转”。
3. **评分权重（已确认）**：金叉/死叉仍为 `+2 / -2`，MACD柱体上行/下行为 `+1 / -1`，**MACD柱体上行反转 `-1`，MACD柱体下行反转 `+1`**。理由：上行反转是MACD柱体见顶回落，代表多头动能转弱，应减分；下行反转是MACD柱体见底回升，代表空头动能减弱，应加分。
4. **是否保留“金叉后 N 日”展示（已确认，按本文理解）**：不再把“金叉后 N 日”放进 `macd_status`，避免前端 `includes('金叉')` 重复计分；`macd_cross_days` 字段仍保留，可作为说明文案。

## 3. 相关股票技术名词调研

### 已存在且可直接使用的概念

| 用户表述 | 已有标准 / 常见名词 | 说明 |
|---|---|---|
| DIF 向上穿过 DEA | MACD 金叉 | 标准术语，指交叉事件本身 |
| DIF 向下穿过 DEA | MACD 死叉 | 标准术语，指交叉事件本身 |
| MACD柱体变大 | 红柱放大 / 绿柱放大 / MACD柱体伸长 | 红柱伸长代表上涨动能增强；绿柱伸长代表下跌动能增强 |
| MACD柱体变小 | 红柱缩短 / 绿柱缩短 / 缩头缩脚 | 常见实战术语：“绿柱缩短时买入，红柱缩短时卖出” |
| MACD柱体数值向上 | MACD柱体斜率向上 / 动能增强 | 百度百科对 MACD 柱状线的描述中使用“斜率向上”；也可用“动能增强” |
| MACD柱体数值向下 | MACD柱体斜率向下 / 动能减弱 | 与“斜率向上/向下”对应 |

参考：

- 百度百科《MACD柱状图》：https://baike.baidu.com/item/MACD%E6%9F%B1%E7%8A%B6%E5%9B%BE/12789506
  - 说明红柱代表 DIF 高于 DEA、绿柱代表 DIF 低于 DEA
  - 提到“红柱伸长表示上涨动能增强，绿柱伸长表示下跌动能增强”
  - 提到“柱状线的斜率变化”：斜率向上预示上涨力度加大，斜率向下预示下跌力量增强
  - 提到“缩头缩脚”策略：绿柱缩短、红柱缩短
- 百度百科《MACD趋向指标》：https://baike.baidu.com/item/MACD%E6%9F%B1%E7%A6%BB/394464
  - 说明顶背离 / 底背离是价格与指标之间的背离，不是单纯MACD柱体形态

### 对用户新名词的判断

| 用户名词 | 是否已有标准概念 | 建议 |
|---|---|---|
| MACD柱体上行 / MACD柱体下行 | 没有完全等同的正式名词，但有“MACD柱体斜率向上/向下、动能增强/减弱、红绿柱放大/缩短” | 可以作为系统内部字段名；面向用户建议显示“MACD柱体上行 / MACD柱体下行”，并在说明里写“对应MACD柱体斜率向上 / 向下” |
| MACD柱体反转 | 没有严格对应的标准名词 | 可定义为系统专有信号，但不建议叫“顶背离 / 底背离”，因为背离必须比较价格新高/新低与指标新高/新低 |
| MACD柱体上行反转 | 民间有“红柱见顶回落”“红柱缩短”“空中加油前兆”等类似说法 | 建议文案：`MACD柱体上行反转（MACD柱体见顶回落）` |
| MACD柱体下行反转 | 民间有“绿柱见底回升”“绿柱缩短”“跌势动能衰竭”等类似说法 | 建议文案：`MACD柱体下行反转（MACD柱体见底回升）` |

结论：**用户提出的概念方向是合理的，但不是传统标准名词**。实现时应作为 PanWatch 自定义信号，使用严谨文案说明，避免与“顶背离 / 底背离”混淆。

## 4. 数学定义

设按时间从旧到新的 MACDMACD柱体序列为：

```text
h[0], h[1], ..., h[n-1], h[n]
```

其中：

```text
h[i] = (DIF[i] - DEA[i]) * 2
```

### 4.1 金叉 / 死叉事件

交叉发生在索引 `i`：

```text
金叉事件：DIF[i-1] <= DEA[i-1] 且 DIF[i] > DEA[i]
死叉事件：DIF[i-1] >= DEA[i-1] 且 DIF[i] < DEA[i]
```

影响窗口：

```text
历史标注区：i-2, i-1, i, i+1, i+2
当前实时信号：仅当 0 <= n-i <= 2 时，返回该交叉类型
```

解释：

- “前后两个交易日”在历史序列上可以按 5 根 K 线标注。
- 当前实时数据不能看到未来 2 根 K 线，所以实时判断只使用已经发生的部分。
- 这样既满足交叉窗口语义，也避免未来数据泄漏。

### 4.2 MACD柱体上行 / 下行（3 日确认）

只看最近 3 个MACD柱体值：`h[n-2], h[n-1], h[n]`。

```text
MACD柱体上行：h[n-2] < h[n-1] < h[n]
MACD柱体下行：h[n-2] > h[n-1] > h[n]
其他：持平 / 无明确趋势
```

关键点：

- 判断只看数值变化方向，不看MACD柱体在零轴上方还是下方。
- 例如 `-1.2 -> -0.8 -> -0.3` 是MACD柱体上行，即使仍为负值。
- 例如 `1.2 -> 0.8 -> 0.3` 是MACD柱体下行，即使仍为正值。

### 4.3 MACD柱体反转（5 日确认）

取最近 5 个MACD柱体值，以中间第 3 根为反转中心：

```text
序列：h[n-4], h[n-3], h[n-2], h[n-1], h[n]
```

#### MACD柱体上行反转（顶部反转）

```text
h[n-4] < h[n-3] < h[n-2] > h[n-1] > h[n]
```

含义：连续两根上行后，连续两根下行，中间 `h[n-2]` 为局部顶。

#### MACD柱体下行反转（底部反转）

```text
h[n-4] > h[n-3] > h[n-2] < h[n-1] < h[n]
```

含义：连续两根下行后，连续两根上行，中间 `h[n-2]` 为局部底。

#### 示例

```text
上行反转：0.1, 0.4, 0.8, 0.5, 0.2
下行反转：0.8, 0.4, 0.1, 0.5, 0.9
```

注意：这只是MACD柱体自身的局部形态，不包含价格创新高 / 新低，因此**不等于顶背离或底背离**。

## 5. 修改内容

### 5.1 后端：`src/platform/marketdata/collectors/kline_collector.py`

#### 5.1.1 `TechnicalIndicators` 新增字段

```python
macd_cross: str | None = None          # 语义改为：仅交叉窗口内为 金叉/死叉
macd_cross_days: int | None = None     # 距离最近一次交叉的交易日数，保留
macd_alignment: str | None = None      # DIF在DEA上方 / DIF在DEA下方
macd_hist_trend: str | None = None     # 上行 / 下行 / 持平
macd_hist_reversal: str | None = None  # 上行反转 / 下行反转
```

#### 5.1.2 新增计算函数

```python
def _detect_cross_within_window(dif, dea, window=2) -> tuple[str | None, int | None]:
    """返回最近一次交叉类型及距今交易日数；仅窗口内返回交叉类型。"""

def _hist_trend(hist, lookback=3) -> str | None:
    """用最近 3 个MACD柱体判断上行 / 下行 / 持平。"""

def _hist_reversal(hist, window=5) -> str | None:
    """用最近 5 个MACD柱体判断上行反转 / 下行反转。"""
```

#### 5.1.3 `calculate_technical()` 调整

- 不再使用 `if macd_dif > macd_dea: macd_cross = "金叉"`。
- 改为调用 `_detect_cross_within_window()`。
- 非交叉窗口内 `macd_cross = None`。
- 新增 `macd_alignment` 表示当前 DIF/DEA 相对位置，供展示使用但不参与金叉/死叉评分。

#### 5.1.4 `get_kline_summary()` 调整

当前：

```python
macd_status = f"{交叉类型}({天数}日)"
```

改为：

```text
交叉窗口内：
  macd_status = "金叉" / "死叉"
交叉窗口外：
  macd_status = "DIF在DEA上方" / "DIF在DEA下方"
```

新增输出字段：

```json
{
  "macd_cross": "金叉 | 死叉 | null",
  "macd_cross_days": 11,
  "macd_alignment": "DIF在DEA上方 | DIF在DEA下方",
  "macd_hist_trend": "上行 | 下行 | 持平",
  "macd_hist_reversal": "上行反转 | 下行反转 | null"
}
```

保留 `macd_hist` 原数值字段，语义仍是MACD柱体数值正负。

### 5.2 前端评分：`frontend/src/lib/kline-scorer.ts`

删除原MACD柱体正负评分：

```ts
if (s.macd_hist > 0) addItem('macdPositive', 1)
else if (s.macd_hist < 0) addItem('macdNegative', -1)
```

替换为：

```ts
if (s.macd_hist_trend === '上行') addItem('macdHistUp', 1)
else if (s.macd_hist_trend === '下行') addItem('macdHistDown', -1)

if (s.macd_hist_reversal === '上行反转') addItem('macdHistReversalUp', -1)
else if (s.macd_hist_reversal === '下行反转') addItem('macdHistReversalDown', 1)
```

金叉/死叉评分保持不变，但由于后端 `macd_status` 只在交叉窗口内包含“金叉/死叉”，评分自然只在窗口内生效。

### 5.3 前端弹窗：`frontend/packages/biz-ui/src/components/kline-summary-dialog.tsx`

- 移除基于 `macd_hist > 0` 的 `statuses.positive/negative` 展示逻辑。
- 新增“MACD柱体上行 / MACD柱体下行 / MACD柱体持平”标签。
- 新增“MACD柱体上行反转 / MACD柱体下行反转”标签。
- 金叉/死叉标签继续读取 `macd_status`，但不再出现“金叉(N日)”这种状态型文案。

### 5.4 前端类型

需在以下位置补充字段类型：

- `frontend/packages/biz-ui/src/components/kline-summary-dialog.tsx` 的 `KlineSummary` 接口
- `frontend/packages/biz-ui/src/components/suggestion-badge.tsx`
- 如存在共享 API 类型定义，也需同步补充

新增字段类型建议：

```ts
macd_alignment?: 'DIF在DEA上方' | 'DIF在DEA下方' | null
macd_hist_trend?: '上行' | '下行' | '持平' | null
macd_hist_reversal?: '上行反转' | '下行反转' | null
```

### 5.5 国际化文案

需要修改：

- `frontend/src/i18n/locales/zh-CN/biz-ui.ts`
- `frontend/src/i18n/locales/en-US/biz-ui.ts`

建议新增：

```text
statuses.histUp: MACD柱体上行 / Histogram rising
statuses.histDown: MACD柱体下行 / Histogram falling
statuses.histFlat: MACD柱体持平 / Histogram flat
statuses.histReversalUp: MACD柱体上行反转 / Histogram upside reversal
statuses.histReversalDown: MACD柱体下行反转 / Histogram downside reversal

items.macdHistUp: MACDMACD柱体上行，动能增强
items.macdHistDown: MACDMACD柱体下行，动能减弱
items.macdHistReversalUp: MACDMACD柱体上行反转，MACD柱体见顶回落
items.macdHistReversalDown: MACDMACD柱体下行反转，MACD柱体见底回升
```

保留旧 `macdPositive` / `macdNegative` key 以兼容历史数据，但不再作为默认评分项。

更新说明文案：

```text
DIF 上穿 DEA 为金叉，下穿为死叉；仅在交叉前后两交易日内标记。MACD柱体上行/下行按最近 3 个交易日确认，MACD柱体反转按最近 5 个交易日确认。
```

### 5.6 策略与 AI 上下文

#### `src/modules/strategy/entry_candidates.py`

当前两处直接使用：

```python
if macd == "金叉": ...
elif macd == "死叉": ...
```

改为严格窗口事件后：

- `macd_golden` 策略标签只在金叉窗口内出现。
- 不会再因 DIF 长期在 DEA 上方而重复产生 MACD 金叉信号。
- 需要同步检查评分与证据文案，不再出现“金叉后 N 日”这种被误判为当前金叉的表述。

#### `src/modules/automation/tradingagents/toolkit_adapter.py`

`get_indicators(symbol, "macd")` 当前只返回：

```text
DIF / DEA / Hist / Latest cross
```

建议补充：

```text
Alignment / Hist trend / Hist reversal / Cross days
```

#### 其他消费方

- `src/modules/assistant/tool_adapters.py`：技术面工具文本增加MACD柱体趋势/反转字段。
- `src/modules/research/orchestration/reporting.py`：报告证据字段跟随 summary 新增字段。
- `src/modules/strategy/intraday_event_gate.py`：如使用 `macd_status`，需确认是否从状态判断改成事件判断。

### 5.7 测试

#### 后端新增单测

建议新增 `tests/test_kline_macd_signals.py`：

1. `test_cross_golden_event_window`
   - 构造上穿序列，验证交叉日及后 2 根为金叉，第 3 根后不再为金叉。
2. `test_cross_death_event_window`
   - 构造下穿序列，验证死叉窗口。
3. `test_hist_trend_negative_but_rising`
   - `-1.2, -0.8, -0.3` 判定为上行。
4. `test_hist_trend_positive_but_falling`
   - `1.2, 0.8, 0.3` 判定为下行。
5. `test_hist_reversal_peak`
   - `0.1, 0.4, 0.8, 0.5, 0.2` 判定为上行反转。
6. `test_hist_reversal_trough`
   - `0.8, 0.4, 0.1, 0.5, 0.9` 判定为下行反转。
7. `test_no_reversal_on_non_strict_sequence`
   - 相等或非严格单调时不反转。

#### 前端更新测试

- `frontend/tests/i18n/dynamic-labels.test.ts`
  - 该测试当前构造 `macd_hist: 0.2` 并期望英文标签。需改为构造 `macd_hist_trend` 并验证新文案。
- 建议新增评分测试：
  - 负值区上行仍加分
  - 正值区下行仍减分
  - 上行反转/下行反转分别加减分

## 6. 示例：工业富联（601138）

以 2026-12-07 线上数据为例：

- 最近一次金叉发生在 2026-11-23，`macd_cross_days = 11`
- 按新规则，当前不在交叉窗口内，`macd_cross = null`
- `macd_status` 不再显示“金叉(11日)”，改为“DIF在DEA上方”
- 最近 5 个MACD柱体约为：

```text
2026-12-01  2.4204
2026-12-02  2.4228
2026-12-03  2.2392
2026-12-04  1.7380
2026-12-07  0.9732
```

判断：

- 最近 3 根 `2.2392 > 1.7380 > 0.9732`，为**MACD柱体下行**
- 5 根序列为先微升后连续下行，不构成“两上两下且中间为顶”的严格反转形态
- 因此当前应为：`MACD柱体下行`，不显示金叉/死叉，不显示MACD柱体反转

## 7. 风险与兼容性

1. **语义变更**：`macd_cross` 从状态变为事件窗口，所有依赖该字段的策略与文案都会变化。
2. **前后端必须同时部署**：后端新增字段、前端按新字段评分；若只部署一侧，会出现标签缺失或旧评分残留。
3. **历史回测结果会变化**：`macd_golden` 策略信号将显著减少，更符合“交叉事件”定义。
4. **AI 上下文变化**：AI 将看到“MACD柱体上行/下行/反转”而不是“MACD柱体为正/为负”，分析口径需同步。
5. **不要与背离混用**：MACD柱体反转是局部MACD柱体形态，不等同于价格与指标之间的顶背离/底背离。

## 8. 结论

需求方向正确，建议按以下口径实施：

- 金叉/死叉：严格交叉事件 + 前后 2 交易日窗口
- MACD柱体趋势：最近 3 个交易日严格单调，命名为“MACD柱体上行 / MACD柱体下行”
- MACD柱体反转：最近 5 个交易日严格两上两下 / 两下两上，命名为“MACD柱体上行反转 / MACD柱体下行反转”
- 保留 `macd_hist` 原始正负值，但不再用正负做评分项
- 评分：金叉/死叉 `+2 / -2`，MACD柱体上行/下行 `+1 / -1`，MACD柱体上行反转 `-1`，MACD柱体下行反转 `+1`
- 使用“MACD柱体见顶回落 / MACD柱体见底回升”作为反转文案，避免误称“顶背离 / 底背离”

边界与评分权重均已确认，进入代码实现；实现完成后的实际字段与文案以代码和 API 返回为准。
