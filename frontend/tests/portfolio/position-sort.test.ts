import { describe, expect, it } from 'vitest'
import { nextPositionSort, nextWatchlistSort, sortPositions } from '@/pages/Stocks'
import type { Position } from '@/lib/portfolio-quotes'

const position = (symbol: string): Position => ({
  id: symbol.charCodeAt(0),
  stock_id: symbol.charCodeAt(0),
  symbol,
  name: symbol,
  market: 'CN',
  cost_price: 10,
  quantity: 100,
  invested_amount: null,
  trading_style: '',
  current_price: 10,
  current_price_cny: 10,
  change_pct: 0,
  market_value: 1000,
  market_value_cny: 1000,
  pnl: 0,
  pnl_pct: 0,
  daily_pnl: 0,
  daily_pnl_pct: 0,
  exchange_rate: null,
})

describe('sortPositions radar column', () => {
  it('sorts by computed score and keeps rows without a score last', () => {
    const rows = [position('A'), position('B'), position('C')]
    const scores: Record<string, number> = { A: -2, B: 5 }
    const sorted = sortPositions(rows, { key: 'radar', dir: 'desc' }, p => scores[p.symbol] ?? null)

    expect(sorted.map(p => p.symbol)).toEqual(['B', 'A', 'C'])
  })

  it('reverses the radar ranking when direction is ascending', () => {
    const rows = [position('A'), position('B'), position('C')]
    const scores: Record<string, number> = { A: -2, B: 5, C: 1 }
    const sorted = sortPositions(rows, { key: 'radar', dir: 'asc' }, p => scores[p.symbol] ?? null)

    expect(sorted.map(p => p.symbol)).toEqual(['A', 'C', 'B'])
  })
})

describe('nextPositionSort', () => {
  it('cycles numeric columns desc -> asc -> none', () => {
    expect(nextPositionSort(null, 'pnl')).toEqual({ key: 'pnl', dir: 'desc' })
    expect(nextPositionSort({ key: 'pnl', dir: 'desc' }, 'pnl')).toEqual({ key: 'pnl', dir: 'asc' })
    expect(nextPositionSort({ key: 'pnl', dir: 'asc' }, 'pnl')).toBeNull()
  })

  it('keeps the symbol column default ascending and resets when switching columns', () => {
    expect(nextPositionSort(null, 'symbol')).toEqual({ key: 'symbol', dir: 'asc' })
    expect(nextPositionSort({ key: 'symbol', dir: 'asc' }, 'symbol')).toEqual({ key: 'symbol', dir: 'desc' })
    expect(nextPositionSort({ key: 'symbol', dir: 'desc' }, 'symbol')).toBeNull()
    expect(nextPositionSort({ key: 'pnl', dir: 'desc' }, 'radar')).toEqual({ key: 'radar', dir: 'desc' })
  })
})

describe('nextWatchlistSort', () => {
  it('cycles trade count desc -> asc -> none', () => {
    expect(nextWatchlistSort(null, 'trade_count')).toEqual({ key: 'trade_count', dir: 'desc' })
    expect(nextWatchlistSort({ key: 'trade_count', dir: 'desc' }, 'trade_count')).toEqual({ key: 'trade_count', dir: 'asc' })
    expect(nextWatchlistSort({ key: 'trade_count', dir: 'asc' }, 'trade_count')).toBeNull()
  })
})
