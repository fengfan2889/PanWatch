# PanWatch 技术指标说明

- 更新日期：2026-12-11
- 适用范围：K 线摘要、技术指标徽标、评分卡、AI 上下文、K 线图副图
- 单一数据源：`src/platform/marketdata/collectors/kline_collector.py`（只输出状态字符串，**不输出分数**）
- 评分实现：`frontend/src/lib/kline-scorer.ts`（唯一实现，`buildKlineSuggestion`）。后端 `get_kline_summary()` 不含 `score` 字段；`kline-summary-dialog.tsx`、`suggestion-badge.tsx`、`stock-insight-modal.tsx`、`Stocks.tsx` 雷达排序都调用这一个函数，**不要在组件里重写累加逻辑**
- 评分单测：`frontend/tests/indicators/kline-scorer.test.ts`（权重表、动作阈值、明细与总分一致性）
- 副图状态徽标：`frontend/packages/biz-ui/src/components/InteractiveKline.tsx`。K 线副图标题右侧的状态由前端用本地 K 线重算（`detectCrossWithinWindow`、`interpretMacdStatus`、`interpretKdjStatus`、`interpretKdjSpreadReversal`、`interpretRsiStatus`、`interpretBollStatus`），**窗口与阈值必须与本文一致**，否则同一只股票会出现“图上说中性、摘要说金叉”。
- 详细 MACD 设计文档：`docs/macd-signal-enhancement.zh-CN.md`

此前项目只有 MACD 信号增强的专项设计文档，没有覆盖全部技术指标的统一说明。本文是现有指标的清单与口径说明。

## 目录

- [指标清单](#指标清单)
- [1. 均线趋势与 MA](#1-均线趋势与-ma)
- [2. MACD](#2-macd)
- [3. RSI](#3-rsi)
- [4. KDJ](#4-kdj)
- [5. BOLL 布林带](#5-boll-布林带)
- [6. 量能](#6-量能)
- [7. 支撑与压力](#7-支撑与压力)
- [8. K 线形态](#8-k-线形态)
- [9. 涨跌幅](#9-涨跌幅)
- [10. 振幅](#10-振幅)
- [11. ATR 波动率](#11-atr-波动率)
- [12. 综合评分卡](#12-综合评分卡)
- [测试覆盖](#测试覆盖)

## 指标清单

| 序号 | 指标 | 主要字段 | 状态/结论 | 是否计分 | 主要用途 |
|---|---|---|---|---|---|
| 1 | 均线趋势与 MA | `ma5`, `ma10`, `ma20`, `ma60`, `trend` | 多头排列 / 空头排列 / 均线交织 | 是 | 判断中期方向 |
| 2 | MACD | `macd_status`, `macd_cross`, `macd_alignment`, `macd_hist_trend`, `macd_hist_reversal` | 金叉 / 死叉 / 相对位置 / 柱体趋势 / 柱体反转 | 是 | 趋势动能与拐点 |
| 3 | RSI | `rsi6`, `rsi12`, `rsi24`, `rsi_status` | 超买 / 偏强 / 中性 / 偏弱 / 超卖 | 是 | 短期冷热 |
| 4 | KDJ | `kdj_k`, `kdj_d`, `kdj_j`, `kdj_cross`, `kdj_alignment`, `kdj_spread`, `kdj_spread_trend`, `kdj_spread_reversal` | 金叉 / 死叉 / K在D上方或下方 / 开口扩大或收缩 / 开口顶部反转或底部反转 | 是 | 短期转折与 K/D 发散收敛 |
| 5 | BOLL | `boll_upper`, `boll_mid`, `boll_lower`, `boll_width`, `boll_status`, `boll_trend` | 突破上轨 / 跌破下轨 / 收口窄幅 / 开口放大 / 正常波动 / 上行趋势 / 下行趋势 | 部分 | 波动区间与偏离 |
| 6 | 量能 | `volume_ratio`, `volume_trend` | 放量 / 缩量 / 平量 | 是 | 确认突破或反弹 |
| 7 | 支撑与压力 | `support_s/m/l`, `resistance_s/m/l`, `support`, `resistance` | 接近支撑 / 接近压力 | 是 | 定位交易区间边界 |
| 8 | K 线形态 | `kline_pattern` | 单一形态名称 | 否 | 局部结构参考 |
| 9 | 涨跌幅 | `change_5d`, `change_20d` | 数值 | 否 | 短期与中期动量 |
| 10 | 振幅 | `amplitude`, `amplitude_avg5` | 数值 | 否 | 日内波动强度 |
| 11 | ATR 波动率 | `atr`, `atr_pct` | 数值 | 否 | 绝对与相对波动率 |
| 12 | 综合评分卡 | `score`, `action`, `evidence`, `tags` | 买入 / 加仓 / 持有 / 观望 / 减仓 / 卖出 / 回避 | 不适用 | 汇总上述指标 |

清单：

- [x] 均线趋势与 MA：已实现、已计分、已接入 AI
- [x] MACD：已实现、已计分、已接入 AI、有专项设计文档
- [x] RSI：已实现、已计分、已接入 AI
- [x] KDJ：已实现、已计分、已接入 AI、含 K/D 开口与反转判断
- [x] BOLL：已实现、部分计分、已接入 AI、含趋势判断
- [x] 量能：已实现、已计分、已接入 AI
- [x] 支撑与压力：已实现、已计分、已接入 AI
- [x] K 线形态：已实现、未计分、已接入 AI
- [x] 涨跌幅：已实现、未计分、已接入 AI
- [x] 振幅：已实现、未计分、已接入 AI
- [x] ATR 波动率：已实现、未计分、已接入 AI
- [x] 综合评分卡：已实现，含持仓/未持仓两套动作阈值

## 1. 均线趋势与 MA

参数：MA5、MA10、MA20、MA60。

```text
多头排列：ma5 > ma10 > ma20
空头排列：ma5 < ma10 < ma20
均线交织：其他情况
```

字段：

- `ma5`、`ma10`、`ma20`、`ma60`：各周期收盘价简单均线。
- `trend`：基于 MA5/MA10/MA20 的排列结论。

评分（单组，组内互斥）：

| 评分组 | 条件 | 分值 |
|---|---|---:|
| 均线排列 | 多头排列 | +2 |
| 均线排列 | 空头排列 | -2 |
| 均线排列 | 均线交织 | 0 |

边界：MA60 仅作为辅助数据输出，不参与 `trend` 判定；数据不足时 `trend = 数据不足`，不计分。

## 2. MACD

参数：快速 EMA12、慢速 EMA26、信号线 EMA9。

```text
DIF = EMA12 - EMA26
DEA = EMA(DIF, 9)
HIST = (DIF - DEA) * 2
```

金叉/死叉是**事件**，只在真实穿越后两个交易日内有效：

```text
金叉：DIF[i-1] <= DEA[i-1] 且 DIF[i] > DEA[i]
死叉：DIF[i-1] >= DEA[i-1] 且 DIF[i] < DEA[i]
当前实时信号：0 <= 最新索引 - i <= 2
```

字段：

- `macd_cross`：窗口内为金叉/死叉，否则为 `None`。
- `macd_cross_days`：距离最近一次穿越的交易日数，穿越当日为 1。
- `macd_alignment`：窗口外用 `DIF在DEA上方` / `DIF在DEA下方` 描述长期状态。
- `macd_status`：面向用户的综合结论，交叉或相对位置。
- `macd_hist_trend`：最近 3 个 HIST 严格递增为上行、严格递减为下行，其余为持平。
- `macd_hist_reversal`：最近 5 个 HIST 两上两下为上行反转，两下两上为下行反转。

评分（三组，组内互斥，组间按优先级只取一组）：

| 评分组 | 条件 | 分值 |
|---|---|---:|
| 1. 交叉事件 | 金叉（窗口内） | +2 |
| 1. 交叉事件 | 死叉（窗口内） | -2 |
| 2. 柱体方向 | MACD柱体上行 | +1 |
| 2. 柱体方向 | MACD柱体下行 | -1 |
| 3. 柱体反转 | MACD柱体上行反转（局部顶） | -1 |
| 3. 柱体反转 | MACD柱体下行反转（局部底） | +1 |

优先级 1 > 2 > 3：有交叉事件时不再看柱体方向与反转；无交叉事件时柱体方向优先于反转，同一天只命中一组。注意：MACD柱体反转是柱体自身的局部形态，不等同于价格与指标的顶背离/底背离。

详细设计见 `docs/macd-signal-enhancement.zh-CN.md`。

## 3. RSI

参数：6、12、24 日；评分主要使用 RSI6。

字段：

- `rsi6`、`rsi12`、`rsi24`：各周期相对强弱值。
- `rsi_status`：基于 RSI6 的状态。

阈值与评分（单组，组内互斥，按从上到下首次命中计分）：

| 评分组 | RSI6 | 状态 | 分值 |
|---|---:|---|---:|
| RSI6 阈值 | >= 80 | 超买 | -1 |
| RSI6 阈值 | >= 70 | 偏强 | +1 |
| RSI6 阈值 | <= 20 | 超卖 | +1 |
| RSI6 阈值 | <= 30 | 偏弱 | -1 |
| RSI6 阈值 | 其他 | 中性 | 0 |

注意：超卖按反弹加分、超买按回调减分，颜色随评分方向而非字面强弱。

## 4. KDJ

参数：9 日随机值，K 平滑 3 日，D 平滑 3 日。

```text
RSV = (收盘价 - 最近9日最低价) / (最近9日最高价 - 最近9日最低价) * 100
K = 2/3 * 前一日K + 1/3 * RSV
D = 2/3 * 前一日D + 1/3 * K
J = 3K - 2D
spread = K - D
```

字段：

- `kdj_k`、`kdj_d`、`kdj_j`：当前三值。
- `kdj_cross`、`kdj_cross_days`：真实 K/D 穿越事件及距今交易日数，窗口为 1 日，即只在交叉当日（`kdj_cross_days = 1`）与次日（`= 2`）给出金叉/死叉，第三根起为 `None`（天数仍保留）。
- `kdj_alignment`：窗口外用 `K在D上方` / `K在D下方`。
- `kdj_spread`：K-D 差值，正负表示多头/空头排列。
- `kdj_spread_trend`：`开口扩大` / `开口收缩`。
- `kdj_spread_reversal`：`顶部反转` / `底部反转`，最近 5 日开口的局部反转。
- `kdj_status`：面向用户的综合结论，可带 `/超买`（J > 100）或 `/超卖`（J < 0）。

开口判断：

```text
开口变化：取最近3日 abs(K-D)，窗口峰值 >= 5 且首末变化 >= 5，严格同向变化

开口反转：取最近5日 abs(K-D)，窗口峰值 >= 5
          顶部反转 v0<v1<v2>v3>v4：连续两日扩大到峰值，再连续两日收缩
          底部反转 v0>v1>v2<v3<v4：连续两日收缩到谷值，再连续两日扩大
          任一相邻相等都不成立；不要求首末差值，因为完整反转的首末高度常接近
```

评分（三组，组内互斥，组间按优先级只取一组）：

| 评分组 | 条件 | 分值 |
|---|---|---:|
| 1. 交叉事件 | 窗口内金叉 | +1 |
| 1. 交叉事件 | 窗口内死叉 | -1 |
| 2. 开口变化 | K>D 且开口扩大 | +1 |
| 2. 开口变化 | K>D 且开口收缩 | -1 |
| 2. 开口变化 | K<D 且开口扩大 | -1 |
| 2. 开口变化 | K<D 且开口收缩 | +1 |
| 3. 开口反转 | 顶部反转（两扩两缩） | -1 |
| 3. 开口反转 | 底部反转（两缩两扩） | +1 |

优先级 1 > 2 > 3：有交叉事件时不再看开口；无交叉事件时开口变化优先于开口反转，同一天只命中一组，避免同一段形态重复计分。历史遗留的 `kdj_status` 含“金叉/死叉”但无 `kdj_cross` 时不计分。J > 100 / J < 0 只追加超买/超卖文案，不改分值。开口反转与 MACD 柱体反转同构，但作用在 `|K-D|` 上，只描述间距的局部形态，不等同于价格顶背离/底背离。

## 5. BOLL 布林带

参数：20 日均线为中轨，上下轨为中轨 ±2 倍总体标准差。

```text
中轨 = MA20
上轨 = 中轨 + 2 * std(总体)
下轨 = 中轨 - 2 * std(总体)
带宽 = (上轨 - 下轨) / 中轨 * 100
```

字段：

- `boll_upper`、`boll_mid`、`boll_lower`：三轨数值。
- `boll_width`：带宽百分比。
- `boll_status`：突破上轨 / 跌破下轨 / 收口窄幅（带宽 < 5）/ 开口放大（带宽 > 15）/ 正常波动。
- `boll_trend`：上行趋势 / 下行趋势。

趋势判断：

```text
中轨最近3日严格递增 且 收盘价 < 中轨 => 上行趋势
中轨最近3日严格递减 且 收盘价 > 中轨 => 下行趋势
其他 => 不标注趋势
```

评分（两组，组内互斥，组间也互斥）：

| 评分组 | 条件 | 分值 |
|---|---|---:|
| 1. 价格位置 | 突破上轨 | -1 |
| 1. 价格位置 | 跌破下轨 | +1 |
| 2. 通道内趋势 | 中轨上行且收盘价在中轨下方 | +1 |
| 2. 通道内趋势 | 中轨下行且收盘价在中轨上方 | -1 |
| — | 收口窄幅 / 开口放大 / 正常波动 | 0 |

方向说明：BOLL 采用**均值回归**语义——收盘价跑到 2σ 外属于超买/超卖，与 RSI、支撑压力同向。此前按趋势跟随计分（突破上轨 +1），会与“收盘价 ≥ 压力×0.98 → −1”在同一天互相抵消；实测突破上轨日同时触发压力位的比例为中金岭南 80%、宁德时代 100%、工商银行 100%，等于这 ±1 长期白算。通道内趋势沿用同一口径：中轨上行但价格仍在中轨下方视为回踩机会（+1），中轨下行但价格仍在中轨上方视为反弹承压（−1），避免把趋势方向与价格位置同向重复计分。

突破/跌破与趋势互斥，避免同一段行情重复计分。

图表实现：`frontend/packages/biz-ui/src/components/InteractiveKline.tsx` 绘制三轨和收盘价，并对突破/跌破加箭头标记。

## 6. 量能

参数：5 日均量。

```text
volume_ratio = 今日成交量 / 5日均量
```

状态与评分（单组，组内互斥）：

| 评分组 | 量比 | 状态 | 分值 |
|---|---:|---|---:|
| 量比阈值 | > 1.5 | 放量 | +1 |
| 量比阈值 | < 0.7 | 缩量 | -1 |
| 量比阈值 | 其他 | 平量 | 0 |

## 7. 支撑与压力

参数窗口：5、20、60 日。

字段：

- `support_s`、`support_m`、`support_l`：短、中、长期支撑。
- `resistance_s`、`resistance_m`、`resistance_l`：短、中、长期压力。
- `support`、`resistance`：兼容旧调用方的代表值，通常为短期。

评分（两组，均可独立命中，同一天可叠加）：

| 评分组 | 条件 | 分值 |
|---|---|---:|
| 1. 接近支撑 | 收盘价 <= support * 1.02 | +1 |
| 2. 接近压力 | 收盘价 >= resistance * 0.98 | -1 |

## 8. K 线形态

字段：`kline_pattern`。由最近数根 K 线的实体与影线关系识别单一形态。

说明：

- 仅作为局部结构参考，不直接计分。
- 形态位置、是否靠近支撑压力、成交量配合比形态名称更重要。
- 已接入 AI 上下文与异动签名。

## 9. 涨跌幅

字段：

- `change_5d`：最近 5 个交易日涨跌百分比。
- `change_20d`：最近 20 个交易日涨跌百分比。

说明：仅作为动量描述，不直接计分。

## 10. 振幅

字段：

- `amplitude`：当日振幅百分比。
- `amplitude_avg5`：最近 5 日平均振幅百分比。

说明：用于描述日内波动强度，不直接计分。

## 11. ATR 波动率

字段：

- `atr`：平均真实波幅，绝对值。
- `atr_pct`：ATR / 最新收盘价 * 100，相对波动率。

说明：用于衡量波动水平，不直接计分。

## 12. 综合评分卡

实现：`frontend/src/lib/kline-scorer.ts` 的 `buildKlineSuggestion()`，全仓唯一。摘要弹窗、徽章、个股洞察弹窗、`Stocks.tsx` 雷达排序都调用它，组件内不再复算——此前 `kline-summary-dialog.tsx` 里有一份逐项重抄的实现，已删除，否则改一处规则要改两个文件。

返回值字段：`score`（总分）、`action` / `action_label`（动作）、`evidence`（明细，含 0 分项）、`tags`（命中标签，用于 `signal` 文案）。`signal` 由 tags 拼接，无标签时回退“技术面中性”。

评分是第 1 至第 7 节中可计分项目的代数和；均线交织、中性 RSI、普通带宽、K 线形态等不产生分值。

动作阈值：

| 持仓状态 | 条件 | 动作 |
|---|---|---|
| 未持仓 | score >= 3 | 买入 |
| 未持仓 | score <= -2 | 回避 |
| 未持仓 | 其他 | 观望 |
| 已持仓 | score >= 3 | 加仓 |
| 已持仓 | score >= 1 | 持有 |
| 已持仓 | score <= -3 | 卖出 |
| 已持仓 | score <= -1 | 减仓 |
| 已持仓 | 其他 | 观望 |

## 测试覆盖

后端：

- `tests/test_kline_macd_signals.py`
- `tests/test_kline_kdj_boll_signals.py`
- `tests/test_assistant_technical_context.py`

前端：

- `frontend/tests/indicators/kdj.test.ts`
- `frontend/tests/indicators/boll.test.ts`
- `frontend/tests/indicators/group-status.test.ts`
- `frontend/tests/indicators/kline-scorer.test.ts`
- `frontend/tests/i18n/dynamic-labels.test.ts`

新增或修改指标口径时，应同步更新：

1. `kline_collector.py` 的计算与摘要字段；
2. `KlineSummaryData` 类型定义；
3. `kline-scorer.ts` 的评分逻辑（只此一处）；
4. `InteractiveKline.tsx` 的副图状态判定（交叉窗口、阈值、带宽分档）；
5. 中英文案 `frontend/src/i18n/locales/{zh-CN,en-US}/biz-ui.ts`；
6. AI 上下文、TradingAgents 工具、研报与异动签名字段；
7. 本文清单与对应测试。
