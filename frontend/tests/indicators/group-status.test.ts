import { describe, expect, it } from 'vitest'
import {
  interpretBollTrend,
  interpretKdjSpread,
  interpretKdjStatus,
  interpretMacdHistReversal,
  interpretMacdHistTrend,
  interpretMacdStatus,
  interpretRsiStatus,
} from '@panwatch/biz-ui/components/InteractiveKline'

describe('indicator group status', () => {
  it('reads MACD crosses first, then DIF/DEA alignment', () => {
    expect(interpretMacdStatus(12, 10, 9, 10)).toBe('goldenCross')
    expect(interpretMacdStatus(8, 10, 11, 10)).toBe('deathCross')
    expect(interpretMacdStatus(12, 10, 11, 10)).toBe('difAboveDea')
    expect(interpretMacdStatus(8, 10, 9, 10)).toBe('difBelowDea')
    expect(interpretMacdStatus(null, 10, 9, 10)).toBeNull()
  })

  it('classifies RSI levels for the group badge', () => {
    expect(interpretRsiStatus(85)).toBe('overbought')
    expect(interpretRsiStatus(72)).toBe('strong')
    expect(interpretRsiStatus(50)).toBe('neutral')
    expect(interpretRsiStatus(25)).toBe('weak')
    expect(interpretRsiStatus(15)).toBe('oversold')
    expect(interpretRsiStatus(null)).toBeNull()
  })

  it('reads KDJ cross first and otherwise uses J extremes', () => {
    expect(interpretKdjStatus(70, 60, 90, 50, 60)).toBe('kdjGolden')
    expect(interpretKdjStatus(40, 50, 20, 60, 50)).toBe('kdjDeath')
    expect(interpretKdjStatus(50, 50, 85, 50, 50)).toBe('overbought')
    expect(interpretKdjStatus(50, 50, 15, 50, 50)).toBe('oversold')
    expect(interpretKdjStatus(50, 50, 45, 50, 50)).toBe('neutral')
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
