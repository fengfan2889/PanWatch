import { describe, expect, it } from 'vitest'
import { computeKdj } from '@panwatch/biz-ui/components/InteractiveKline'

function bar(close: number, high = 10, low = 0) {
  return { date: '2026-12-07', open: close, close, high, low, volume: 100 }
}

describe('computeKdj', () => {
  it('starts at 50 and applies 2/3 smoothing like the backend', () => {
    const bars = [...Array.from({ length: 9 }, () => bar(5)), bar(10)]
    const { k, d, j } = computeKdj(bars)

    expect(k.slice(0, 8)).toEqual(Array(8).fill(null))
    expect(k[8]).toBe(50)
    expect(d[8]).toBe(50)
    expect(j[8]).toBe(50)

    const expectedK = (2 / 3) * 50 + (1 / 3) * 100
    const expectedD = (2 / 3) * 50 + (1 / 3) * expectedK
    expect(k[9]).toBeCloseTo(expectedK, 6)
    expect(d[9]).toBeCloseTo(expectedD, 6)
    expect(j[9]).toBeCloseTo(3 * expectedK - 2 * expectedD, 6)
  })

  it('returns empty arrays when there are fewer than nine bars', () => {
    const { k, d, j } = computeKdj([bar(5), bar(5)])
    expect(k).toEqual([null, null])
    expect(d).toEqual([null, null])
    expect(j).toEqual([null, null])
  })
})
