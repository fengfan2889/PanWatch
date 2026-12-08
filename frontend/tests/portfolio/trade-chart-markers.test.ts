import { describe, expect, it } from 'vitest'
import { buildTradeChartMarkers } from '@/components/portfolio/StockTradeHistoryDialog'

describe('buildTradeChartMarkers', () => {
  it('merges same-day buy and sell into a single T marker', () => {
    const markers = buildTradeChartMarkers([
      { date: '2026-12-08 10:04:00.000000', direction: 'buy' },
      { date: '2026-12-08 15:19:00.000000', direction: 'sell', pnl: 92.57 },
      { date: '2026-12-08 15:20:00.000000', direction: 'buy' },
    ])

    expect(markers).toEqual([{ date: '2026-12-08', direction: 'both', count: 3, pnl: 92.57 }])
  })

  it('keeps one-sided days as buy or sell with the trade count', () => {
    const markers = buildTradeChartMarkers([
      { date: '2026-12-09', direction: 'sell' },
      { date: '2026-12-08', direction: 'buy' },
      { date: '2026-12-08', direction: 'buy' },
    ])

    expect(markers).toEqual([
      { date: '2026-12-08', direction: 'buy', count: 2, pnl: null },
      { date: '2026-12-09', direction: 'sell', count: 1, pnl: null },
    ])
  })

  it('sums same-day realized P&L so the T marker can use up/down colors', () => {
    const markers = buildTradeChartMarkers([
      { date: '2026-12-08', direction: 'buy' },
      { date: '2026-12-08', direction: 'sell', pnl: 12.5 },
      { date: '2026-12-09', direction: 'buy' },
      { date: '2026-12-09', direction: 'sell', pnl: -6.25 },
      { date: '2026-12-10', direction: 'buy' },
      { date: '2026-12-10', direction: 'sell' },
    ])

    expect(markers.map(m => m.pnl)).toEqual([12.5, -6.25, null])
  })

  it('returns no markers for an empty flow', () => {
    expect(buildTradeChartMarkers([])).toEqual([])
  })
})
