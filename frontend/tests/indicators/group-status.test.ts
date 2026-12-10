import { describe, expect, it } from 'vitest'
import {
  detectCrossWithinWindow,
  interpretBollStatus,
  interpretBollTrend,
  interpretKdjSpread,
  interpretKdjStatus,
  interpretMacdHistReversal,
  interpretMacdHistTrend,
  interpretMacdStatus,
  interpretRsiStatus,
} from '@panwatch/biz-ui/components/InteractiveKline'

describe('indicator group status', () => {
  it('detects crosses inside the window and keeps the day count outside it', () => {
    expect(detectCrossWithinWindow([9, 12, 12], [10, 10, 10], 2)).toEqual({ key: 'goldenCross', days: 2 })
    expect(detectCrossWithinWindow([9, 12, 12, 12, 12], [10, 10, 10, 10, 10], 2)).toEqual({ key: null, days: 4 })
    expect(detectCrossWithinWindow([12, 9, 9], [10, 10, 10], 2)).toEqual({ key: 'deathCross', days: 2 })
    expect(detectCrossWithinWindow([12], [10], 2)).toEqual({ key: null, days: null })
  })

  it('reads MACD crosses with the same two-day window as the backend', () => {
    expect(interpretMacdStatus([9, 12], [10, 10])).toBe('goldenCross')
    // 交叉当日 + 之后 2 根仍在窗口内
    expect(interpretMacdStatus([9, 12, 12, 12], [10, 10, 10, 10])).toBe('goldenCross')
    // 第 3 根起只给相对位置
    expect(interpretMacdStatus([9, 12, 12, 12, 12], [10, 10, 10, 10, 10])).toBe('difAboveDea')
    expect(interpretMacdStatus([12, 9, 9], [10, 10, 10])).toBe('deathCross')
    expect(interpretMacdStatus([null, 12], [10, 10])).toBe('difAboveDea')
    expect(interpretMacdStatus([], [])).toBeNull()
  })

  it('classifies RSI levels with the backend thresholds', () => {
    expect(interpretRsiStatus(81)).toBe('overbought')
    // 后端是 >80 / >70 / <20 / <30，边界值不落入更极端的档
    expect(interpretRsiStatus(80)).toBe('strong')
    expect(interpretRsiStatus(71)).toBe('strong')
    expect(interpretRsiStatus(70)).toBe('neutral')
    expect(interpretRsiStatus(30)).toBe('neutral')
    expect(interpretRsiStatus(29)).toBe('weak')
    expect(interpretRsiStatus(20)).toBe('weak')
    expect(interpretRsiStatus(19)).toBe('oversold')
    expect(interpretRsiStatus(null)).toBeNull()
  })

  it('reads KDJ cross on the crossover bar and the next day only', () => {
    expect(interpretKdjStatus([50, 70], [60, 60], [40, 80])).toEqual({ key: 'kdjGolden', extra: null })
    expect(interpretKdjStatus([50, 70, 72], [60, 60, 60], [40, 80, 84])).toEqual({ key: 'kdjGolden', extra: null })
    // 第 3 根起退回 K/D 相对位置，与后端 kdj_cross 的 1 日窗口一致
    expect(interpretKdjStatus([50, 70, 72, 72], [60, 60, 60, 60], [40, 80, 84, 84]))
      .toEqual({ key: 'kdjAbove', extra: null })
    expect(interpretKdjStatus([70, 50, 48, 48], [60, 60, 60, 60], [80, 40, 36, 36]))
      .toEqual({ key: 'kdjBelow', extra: null })
  })

  it('appends J extremes only beyond 100 / below 0, like the backend', () => {
    expect(interpretKdjStatus([70, 70], [60, 60], [80, 101])).toEqual({ key: 'kdjAbove', extra: 'overbought' })
    expect(interpretKdjStatus([50, 50], [60, 60], [20, -1])).toEqual({ key: 'kdjBelow', extra: 'oversold' })
    // J 在 80/20 之间不标注，避免和开口变化抢同一行
    expect(interpretKdjStatus([70, 70], [60, 60], [80, 85])).toEqual({ key: 'kdjAbove', extra: null })
  })

  it('classifies BOLL status with the backend bandwidth buckets', () => {
    expect(interpretBollStatus(12, 11, 9, 20)).toBe('breakout')
    expect(interpretBollStatus(8, 11, 9, 20)).toBe('breakdown')
    expect(interpretBollStatus(10, 11, 9, 4.9)).toBe('bollSqueeze')
    expect(interpretBollStatus(10, 11, 9, 5)).toBe('bollNormal')
    expect(interpretBollStatus(10, 11, 9, 15)).toBe('bollNormal')
    expect(interpretBollStatus(10, 11, 9, 15.1)).toBe('bollExpand')
    expect(interpretBollStatus(10, 11, 9, 0)).toBe('inside')
    expect(interpretBollStatus(null, 11, 9, 10)).toBeNull()
  })

  it('reads MACD histogram trend and reversal from the latest bars', () => {
    expect(interpretMacdHistTrend([1, 2, 3])).toBe('histUp')
    expect(interpretMacdHistTrend([3, 2, 1])).toBe('histDown')
    expect(interpretMacdHistTrend([1, 3, 2])).toBe('histFlat')
    expect(interpretMacdHistReversal([1, 2, 3, 2, 1])).toBe('histReversalUp')
    expect(interpretMacdHistReversal([3, 2, 1, 2, 3])).toBe('histReversalDown')
    expect(interpretMacdHistReversal([1, 2, 3, 4, 5])).toBeNull()
  })

  it('detects KDJ spread widening and narrowing with its direction', () => {
    expect(interpretKdjSpread([60, 64, 68], [55, 55, 55])).toEqual({ key: 'spreadExpand', sign: 1 })
    expect(interpretKdjSpread([40, 36, 32], [45, 45, 45])).toEqual({ key: 'spreadExpand', sign: -1 })
    expect(interpretKdjSpread([68, 64, 60], [55, 55, 55])).toEqual({ key: 'spreadContract', sign: 1 })
    // 收敛到间距 2 仍算收缩：阈值看窗口峰值与整体变化，而非最新间距
    expect(interpretKdjSpread([72, 68, 64], [50, 60, 62])).toEqual({ key: 'spreadContract', sign: 1 })
    expect(interpretKdjSpread([50, 51, 52], [50, 50, 50])).toBeNull()
  })

  it('defines BOLL trend only when middle band slope and price agree', () => {
    expect(interpretBollTrend([10, 11, 12], 12)).toBe('bollUpTrend')
    expect(interpretBollTrend([12, 11, 10], 10)).toBe('bollDownTrend')
    expect(interpretBollTrend([12, 11, 10], 12)).toBeNull()
    expect(interpretBollTrend([10, 11], 12)).toBeNull()
  })
})
