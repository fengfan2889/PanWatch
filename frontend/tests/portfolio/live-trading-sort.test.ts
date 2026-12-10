import { describe, expect, it } from 'vitest'
import { nextLivePositionSort } from '@/pages/LiveTrading'

describe('nextLivePositionSort', () => {
  it('数值列三态循环：降序 → 升序 → 取消', () => {
    const first = nextLivePositionSort(null, 'cumulative_pnl')
    expect(first).toEqual({ key: 'cumulative_pnl', dir: 'desc' })

    const second = nextLivePositionSort(first, 'cumulative_pnl')
    expect(second).toEqual({ key: 'cumulative_pnl', dir: 'asc' })

    const third = nextLivePositionSort(second, 'cumulative_pnl')
    expect(third).toBeNull()
  })

  it('代码/名称列三态循环：升序 → 降序 → 取消', () => {
    const first = nextLivePositionSort(null, 'stock_symbol')
    expect(first).toEqual({ key: 'stock_symbol', dir: 'asc' })

    const second = nextLivePositionSort(first, 'stock_symbol')
    expect(second).toEqual({ key: 'stock_symbol', dir: 'desc' })

    expect(nextLivePositionSort(second, 'stock_symbol')).toBeNull()
  })

  it('所有数值列都能进入升序（回归：旧实现 asc 分支不可达）', () => {
    const numericKeys = [
      'quantity', 'cost_price', 'market_value', 'days',
      'cumulative_pnl', 'trade_count', 'close_count', 'opened_at', 'closed_at',
    ] as const
    for (const key of numericKeys) {
      const desc = nextLivePositionSort(null, key)
      expect(desc?.dir, key).toBe('desc')
      expect(nextLivePositionSort(desc, key)?.dir, key).toBe('asc')
    }
  })

  it('切换列时回到新列的默认方向', () => {
    const byPnl = { key: 'cumulative_pnl' as const, dir: 'asc' as const }
    expect(nextLivePositionSort(byPnl, 'stock_name')).toEqual({ key: 'stock_name', dir: 'asc' })
    expect(nextLivePositionSort({ key: 'stock_name', dir: 'desc' }, 'close_count')).toEqual({
      key: 'close_count',
      dir: 'desc',
    })
  })
})
