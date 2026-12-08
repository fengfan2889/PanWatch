import { describe, expect, it } from 'vitest'
import { classifyBollPosition, computeBoll } from '@panwatch/biz-ui/components/InteractiveKline'

describe('computeBoll', () => {
  it('uses population standard deviation like the backend summary', () => {
    const closes = [...Array.from({ length: 19 }, () => 10), 20]
    const { upper, mid, lower } = computeBoll(closes)

    expect(mid.slice(0, 19)).toEqual(Array(19).fill(null))
    expect(mid[19]).toBeCloseTo(10.5, 6)
    // 19 个 10 和 1 个 20：总体方差 4.75，样本方差会是 5，结果不同
    expect(upper[19]).toBeCloseTo(10.5 + 2 * Math.sqrt(4.75), 6)
    expect(lower[19]).toBeCloseTo(10.5 - 2 * Math.sqrt(4.75), 6)
  })

  it('supports a custom period', () => {
    const { upper, mid, lower } = computeBoll([1, 2, 3, 4, 5], 5, 2)
    expect(mid[4]).toBeCloseTo(3, 6)
    expect(upper[4]).toBeCloseTo(3 + 2 * Math.sqrt(2), 6)
    expect(lower[4]).toBeCloseTo(3 - 2 * Math.sqrt(2), 6)
  })

  it('keeps every point empty when there are too few closes', () => {
    const { upper, mid, lower } = computeBoll([10, 11, 12], 5)
    expect(upper).toEqual([null, null, null])
    expect(mid).toEqual([null, null, null])
    expect(lower).toEqual([null, null, null])
  })
})

describe('classifyBollPosition', () => {
  it('marks close prices outside the channel and inside it', () => {
    expect(classifyBollPosition(12, 11, 9)).toBe('breakout')
    expect(classifyBollPosition(8, 11, 9)).toBe('breakdown')
    expect(classifyBollPosition(10, 11, 9)).toBe('inside')
  })

  it('returns null without a complete channel', () => {
    expect(classifyBollPosition(12, null, 9)).toBeNull()
    expect(classifyBollPosition(null, 11, 9)).toBeNull()
  })
})
