import { describe, expect, it } from 'vitest'
import { buildKlineSuggestion } from '@/lib/kline-scorer'
import type { KlineSummaryData } from '@panwatch/biz-ui/components/kline-summary-dialog'

// 用 key 本身当文案，断言里就能直接看出命中了哪条评分项
const tr = (key: string) => key

function score(summary: Partial<KlineSummaryData>, holding?: boolean) {
  return buildKlineSuggestion(summary as KlineSummaryData, holding, tr)
}

function deltaOf(summary: Partial<KlineSummaryData>, itemKey: string) {
  const item = score(summary).evidence.find((e) => e.text === `items.${itemKey}`)
  return item ? item.delta : undefined
}

describe('kline scorer 权重表', () => {
  it('趋势：多头 +2、空头 −2、交织 0 分但仍留在明细里', () => {
    expect(deltaOf({ trend: '多头排列' }, 'trendBull')).toBe(2)
    expect(deltaOf({ trend: '空头排列' }, 'trendBear')).toBe(-2)
    expect(deltaOf({ trend: '均线交织' }, 'trendMixed')).toBe(0)
  })

  it('MACD：金叉 +2、死叉 −2，三组互斥且优先级 交叉 > 柱体方向 > 反转', () => {
    expect(deltaOf({ macd_status: '金叉' }, 'macdGolden')).toBe(2)
    expect(deltaOf({ macd_status: '死叉' }, 'macdDeath')).toBe(-2)
    expect(deltaOf({ macd_hist_trend: '上行' }, 'macdHistUp')).toBe(1)
    expect(deltaOf({ macd_hist_trend: '下行' }, 'macdHistDown')).toBe(-1)
    // 上行反转是见顶回落、下行反转是见底回升，符号与柱体方向相反
    expect(deltaOf({ macd_hist_reversal: '上行反转' }, 'macdHistReversalUp')).toBe(-1)
    expect(deltaOf({ macd_hist_reversal: '下行反转' }, 'macdHistReversalDown')).toBe(1)
    // 交叉压倒柱体方向与反转
    const cross = score({ macd_status: '金叉', macd_hist_trend: '上行', macd_hist_reversal: '下行反转' })
    expect(cross.score).toBe(2)
    expect(cross.evidence).toHaveLength(1)
    // 无交叉时柱体方向压倒反转
    const trend = score({ macd_hist_trend: '上行', macd_hist_reversal: '下行反转' })
    expect(trend.score).toBe(1)
    expect(trend.evidence).toHaveLength(1)
  })

  it('RSI：超卖 +1、偏强 +1、超买 −1、偏弱 −1、中性 0 分', () => {
    expect(deltaOf({ rsi_status: '超卖' }, 'rsiOversold')).toBe(1)
    expect(deltaOf({ rsi_status: '偏强' }, 'rsiStrong')).toBe(1)
    expect(deltaOf({ rsi_status: '超买' }, 'rsiOverbought')).toBe(-1)
    expect(deltaOf({ rsi_status: '偏弱' }, 'rsiWeak')).toBe(-1)
    expect(deltaOf({ rsi_status: '中性' }, 'rsiNeutral')).toBe(0)
  })

  it('KDJ：交叉优先于开口，交叉在窗口内时不再按开口计分', () => {
    expect(deltaOf({ kdj_cross: '金叉' }, 'kdjGolden')).toBe(1)
    expect(deltaOf({ kdj_cross: '死叉' }, 'kdjDeath')).toBe(-1)
    // 交叉存在时开口变化被忽略，避免同一根 K 线重复计分
    const both = score({ kdj_cross: '金叉', kdj_spread: -3, kdj_spread_trend: '开口扩大' })
    expect(both.score).toBe(1)
    expect(both.evidence).toHaveLength(1)
  })

  it('KDJ 开口反转：顶部 −1、底部 +1，优先级低于开口变化', () => {
    expect(deltaOf({ kdj_spread_reversal: '顶部反转' }, 'kdjSpreadTopReversal')).toBe(-1)
    expect(deltaOf({ kdj_spread_reversal: '底部反转' }, 'kdjSpreadBottomReversal')).toBe(1)
    // 开口变化压倒反转，避免同一段形态重复计分
    const both = score({ kdj_spread_reversal: '顶部反转', kdj_spread: 6, kdj_spread_trend: '开口扩大' })
    expect(both.score).toBe(1)
    expect(both.evidence).toHaveLength(1)
    // 交叉仍是最优先的一组
    const cross = score({ kdj_cross: '金叉', kdj_spread_reversal: '顶部反转' })
    expect(cross.score).toBe(1)
    expect(cross.evidence).toHaveLength(1)
  })

  it('KDJ 开口：多头扩大 +1、空头扩大 −1、多头收缩 −1、空头收缩 +1', () => {
    expect(deltaOf({ kdj_spread: 6.3, kdj_spread_trend: '开口扩大' }, 'kdjSpreadExpandBull')).toBe(1)
    expect(deltaOf({ kdj_spread: -6.3, kdj_spread_trend: '开口扩大' }, 'kdjSpreadExpandBear')).toBe(-1)
    expect(deltaOf({ kdj_spread: 4.4, kdj_spread_trend: '开口收缩' }, 'kdjSpreadContractBull')).toBe(-1)
    expect(deltaOf({ kdj_spread: -4.4, kdj_spread_trend: '开口收缩' }, 'kdjSpreadContractBear')).toBe(1)
    // 开口为 0 时按多头处理（>= 0），与后端 sign 口径一致
    expect(deltaOf({ kdj_spread: 0, kdj_spread_trend: '开口扩大' }, 'kdjSpreadExpandBull')).toBe(1)
  })

  it('BOLL：2σ 外按均值回归计分，通道内才看中轨趋势', () => {
    expect(deltaOf({ boll_status: '突破上轨' }, 'bollUpper')).toBe(-1)
    expect(deltaOf({ boll_status: '跌破下轨' }, 'bollLower')).toBe(1)
    expect(deltaOf({ boll_trend: '上行趋势' }, 'bollUpTrend')).toBe(1)
    expect(deltaOf({ boll_trend: '下行趋势' }, 'bollDownTrend')).toBe(-1)
    // 突破时趋势不再重复计分
    const breakout = score({ boll_status: '突破上轨', boll_trend: '上行趋势' })
    expect(breakout.score).toBe(-1)
    expect(breakout.evidence).toHaveLength(1)
  })

  it('量能：放量 +1、缩量 −1', () => {
    expect(deltaOf({ volume_trend: '放量' }, 'volumeUp')).toBe(1)
    expect(deltaOf({ volume_trend: '缩量' }, 'volumeDown')).toBe(-1)
  })

  it('支撑压力：2% 内计分，边界值恰好命中', () => {
    expect(deltaOf({ last_close: 10.2, support: 10 }, 'nearSupport')).toBe(1)
    expect(deltaOf({ last_close: 10.21, support: 10 }, 'nearSupport')).toBeUndefined()
    expect(deltaOf({ last_close: 9.8, resistance: 10 }, 'nearResistance')).toBe(-1)
    expect(deltaOf({ last_close: 9.79, resistance: 10 }, 'nearResistance')).toBeUndefined()
    // 支撑为 0 或缺失时不参与，避免除零式误判
    expect(deltaOf({ last_close: 0.1, support: 0 }, 'nearSupport')).toBeUndefined()
  })

  it('总分数恒等于明细增量之和', () => {
    const s = score({
      trend: '多头排列',
      macd_status: '金叉',
      macd_hist_trend: '上行',
      macd_hist_reversal: '下行反转',
      rsi_status: '偏强',
      kdj_cross: '死叉',
      boll_status: '突破上轨',
      volume_trend: '放量',
      last_close: 10.1,
      support: 10,
      resistance: 10.3,
    })
    expect(s.score).toBe(s.evidence.reduce((sum, item) => sum + item.delta, 0))
    expect(s.score).toBe(4)
  })
})

describe('kline scorer 动作阈值', () => {
  it('未持仓：≥3 买入、≤−2 回避、其余观望', () => {
    expect(score({ trend: '多头排列', rsi_status: '偏强' }, false).action).toBe('buy')
    expect(score({ trend: '多头排列' }, false).action).toBe('watch')
    expect(score({ trend: '空头排列' }, false).action).toBe('avoid')
    expect(score({ rsi_status: '偏弱' }, false).action).toBe('watch')
  })

  it('持仓：≥3 加仓、≥1 持有、0 观望、≤−1 减仓、≤−3 卖出', () => {
    expect(score({ trend: '多头排列', rsi_status: '偏强' }, true).action).toBe('add')
    expect(score({ trend: '多头排列' }, true).action).toBe('hold')
    expect(score({ rsi_status: '偏强' }, true).action).toBe('hold')
    expect(score({}, true).action).toBe('watch')
    expect(score({ rsi_status: '偏弱' }, true).action).toBe('reduce')
    expect(score({ trend: '空头排列' }, true).action).toBe('reduce')
    expect(score({ trend: '空头排列', rsi_status: '偏弱' }, true).action).toBe('sell')
  })

  it('holding 为 undefined 时按未持仓处理', () => {
    expect(score({ trend: '多头排列', rsi_status: '偏强' }).action).toBe('buy')
  })
})

describe('kline scorer 信号文案', () => {
  it('有标签时用标签拼接，去重后保持插入顺序', () => {
    const s = score({ trend: '多头排列', macd_status: '金叉', rsi_status: '超买' })
    expect(s.signal).toBe('tags.bullish / tags.macdGolden / tags.rsiOverbought')
    expect(s.tags).toEqual(['tags.bullish', 'tags.macdGolden', 'tags.rsiOverbought'])
  })

  it('没有标签时回退到中性文案', () => {
    expect(score({}).signal).toBe('neutralSignal')
    // 0 分项不带标签，不参与 signal，但仍出现在明细里
    expect(score({ trend: '均线交织', rsi_status: '中性' }).signal).toBe('neutralSignal')
  })

  it('明细包含 0 分项，与弹窗展示一致', () => {
    const s = score({ trend: '均线交织', rsi_status: '中性' })
    expect(s.evidence.map((item) => [item.text, item.delta])).toEqual([
      ['items.trendMixed', 0],
      ['items.rsiNeutral', 0],
    ])
    expect(s.score).toBe(0)
  })

  it('空摘要也能给出可渲染的结果', () => {
    const s = score({})
    expect(s).toMatchObject({ action: 'watch', action_label: 'actions.watch', score: 0, evidence: [], tags: [] })
  })
})
