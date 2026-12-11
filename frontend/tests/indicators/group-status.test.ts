import { describe, expect, it } from 'vitest'
import {
  buildCrossMarkers,
  buildThresholdMarkers,
  computeCrossEvents,
  detectCrossWithinWindow,
  interpretBollStatus,
  interpretBollTrend,
  interpretKdjSpread,
  interpretKdjSpreadReversal,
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
    expect(interpretMacdStatus([9, 12], [10, 10])).toEqual({ key: 'goldenCross', days: 1 })
    // 交叉当日 + 之后 2 根仍在窗口内，括号里的天数供徽标显示
    expect(interpretMacdStatus([9, 12, 12, 12], [10, 10, 10, 10])).toEqual({ key: 'goldenCross', days: 3 })
    // 第 3 根起只给相对位置，天数不再显示
    expect(interpretMacdStatus([9, 12, 12, 12, 12], [10, 10, 10, 10, 10]))
      .toEqual({ key: 'difAboveDea', days: null })
    expect(interpretMacdStatus([12, 9, 9], [10, 10, 10])).toEqual({ key: 'deathCross', days: 2 })
    expect(interpretMacdStatus([null, 12], [10, 10])).toEqual({ key: 'difAboveDea', days: null })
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
    expect(interpretKdjStatus([50, 70], [60, 60], [40, 80]))
      .toEqual({ key: 'kdjGolden', extra: null, days: 1 })
    expect(interpretKdjStatus([50, 70, 72], [60, 60, 60], [40, 80, 84]))
      .toEqual({ key: 'kdjGolden', extra: null, days: 2 })
    // 第 3 根起退回 K/D 相对位置，与后端 kdj_cross 的 1 日窗口一致
    expect(interpretKdjStatus([50, 70, 72, 72], [60, 60, 60, 60], [40, 80, 84, 84]))
      .toEqual({ key: 'kdjAbove', extra: null, days: null })
    expect(interpretKdjStatus([70, 50, 48, 48], [60, 60, 60, 60], [80, 40, 36, 36]))
      .toEqual({ key: 'kdjBelow', extra: null, days: null })
  })

  it('appends J extremes only beyond 100 / below 0, like the backend', () => {
    expect(interpretKdjStatus([70, 70], [60, 60], [80, 101]))
      .toEqual({ key: 'kdjAbove', extra: 'overbought', days: null })
    expect(interpretKdjStatus([50, 50], [60, 60], [20, -1]))
      .toEqual({ key: 'kdjBelow', extra: 'oversold', days: null })
    // J 在 80/20 之间不标注，避免和开口变化抢同一行
    expect(interpretKdjStatus([70, 70], [60, 60], [80, 85]))
      .toEqual({ key: 'kdjAbove', extra: null, days: null })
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

  it('detects KDJ spread reversal with strict two-by-two gaps', () => {
    const d = [50, 50, 50, 50, 50]
    expect(interpretKdjSpreadReversal([52, 54, 60, 57, 54], d)).toEqual({ key: 'kdjSpreadTopReversal' })
    expect(interpretKdjSpreadReversal([60, 57, 54, 57, 60], d)).toEqual({ key: 'kdjSpreadBottomReversal' })
    // 空头排列同样按 |K-D| 判断
    expect(interpretKdjSpreadReversal([48, 46, 40, 43, 46], d)).toEqual({ key: 'kdjSpreadTopReversal' })
    // 相邻相等、峰值不足、历史不够都不成立
    expect(interpretKdjSpreadReversal([52, 54, 60, 60, 54], d)).toBeNull()
    expect(interpretKdjSpreadReversal([51, 52, 54, 53, 52], d)).toBeNull()
    expect(interpretKdjSpreadReversal([52, 54, 60, 57], d.slice(0, 4))).toBeNull()
  })

  it('defines BOLL trend when middle band slope and price position are inverse', () => {
    expect(interpretBollTrend([10, 11, 12], 11)).toBe('bollUpTrend')
    expect(interpretBollTrend([12, 11, 10], 11)).toBe('bollDownTrend')
    expect(interpretBollTrend([10, 11, 12], 12)).toBeNull()
    expect(interpretBollTrend([12, 11, 10], 10)).toBeNull()
    expect(interpretBollTrend([10, 11], 11)).toBeNull()
  })
})

describe('cross point markers', () => {
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']
  const texts = { golden: '金叉', death: '死叉' }
  const colors = { up: '#ef4444', down: '#10b981' }
  const rsiUpper = { text: '上穿70', position: 'aboveBar' as const, shape: 'arrowDown' as const, color: '#ef4444' }
  const rsiLower = { text: '下穿30', position: 'belowBar' as const, shape: 'arrowUp' as const, color: '#10b981' }

  it('lists cross events oldest first with the backend day numbering', () => {
    const events = computeCrossEvents([9, 12, 9, 12], [10, 10, 10, 10])
    expect(events).toEqual([
      { index: 1, kind: 'golden', days: 3 },
      { index: 2, kind: 'death', days: 2 },
      { index: 3, kind: 'golden', days: 1 },
    ])
    // 标记位置与徽标天数是同一根 K 线：index === 总根数 - days
    for (const event of events) {
      expect(dates.length - event.days).toBe(event.index)
    }
    expect(computeCrossEvents([9], [10])).toEqual([])
  })

  it('marks every cross but only labels the latest one', () => {
    const markers = buildCrossMarkers(dates, [9, 12, 9, 12], [10, 10, 10, 10], texts, colors)
    expect(markers.map(m => m.date)).toEqual(['2026-12-02', '2026-12-03', '2026-12-04'])
    // 历史交叉退化成空心圆点，避免 110px 高的副图被文字塞满
    expect(markers.slice(0, 2).every(m => m.shape === 'circle' && m.text === '')).toBe(true)
    expect(markers[2]).toMatchObject({ shape: 'arrowUp', position: 'belowBar', text: '金叉', color: colors.up })
  })

  it('points death crosses down from above the bar', () => {
    const markers = buildCrossMarkers(dates.slice(0, 2), [12, 9], [10, 10], texts, colors)
    expect(markers).toHaveLength(1)
    expect(markers[0]).toMatchObject({ date: '2026-12-02', shape: 'arrowDown', position: 'aboveBar', text: '死叉' })
  })

  it('marks a threshold only on the bar that actually crosses it', () => {
    // 72→75 仍在 70 上方、68 没跌到 30，只有 60→72 那一根算穿越
    const markers = buildThresholdMarkers(dates, [60, 72, 75, 68], 70, 30, rsiUpper, rsiLower)
    expect(markers).toHaveLength(1)
    expect(markers[0]).toMatchObject({ date: '2026-12-02', text: '上穿70', position: 'aboveBar' })
  })

  it('supports per-bar thresholds so BOLL bands can be marked', () => {
    const markers = buildThresholdMarkers(
      dates,
      [10, 12, 11, 8],
      [11, 11, 11, 11],
      [9, 9, 9, 9],
      rsiUpper,
      rsiLower,
    )
    expect(markers.map(m => m.date)).toEqual(['2026-12-02', '2026-12-04'])
    expect(markers.map(m => m.position)).toEqual(['aboveBar', 'belowBar'])
  })
})
