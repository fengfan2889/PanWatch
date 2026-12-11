import { describe, expect, it } from 'vitest'
import { matchFlow, type TradeFlowTx } from './trade-flow'

const tx = (
  key: string,
  seq: number,
  direction: 'buy' | 'sell',
  price: number,
  qty: number,
  fees: number,
  date = '2026-01-01 10:00:00',
): TradeFlowTx => ({
  key, seq, date, direction, price, qty, fees,
  amount: price * qty,
})

describe('matchFlow', () => {
  it('FIFO 一笔卖出吃多个买入批次，并留下后半批持仓', () => {
    const flow = matchFlow([
      tx('buy-1', 1, 'buy', 10, 10, 1),
      tx('buy-2', 2, 'buy', 12, 10, 1, '2026-01-02 10:00:00'),
      tx('sell-1', 3, 'sell', 15, 15, 1.5, '2026-01-03 10:00:00'),
    ], 'fifo')

    const sell = flow.rows.find(r => r.key === 'sell-1')
    expect(sell?.pnl).toBe(62)
    expect(flow.links).toEqual([
      { buyKey: 'buy-1', sellKey: 'sell-1', pnl: 62 },
      { buyKey: 'buy-2', sellKey: 'sell-1', pnl: 62 },
    ])
    expect(flow.openQty).toBe(5)
    expect(flow.openCost).toBe(12.1)
    expect(flow.rows.find(r => r.key === 'buy-1')?.soldQty).toBe(10)
    expect(flow.rows.find(r => r.key === 'buy-2')?.soldQty).toBe(5)
  })

  it('LIFO 优先消耗最近买入批次，盈亏与剩余持仓成本随之改变', () => {
    const flow = matchFlow([
      tx('buy-1', 1, 'buy', 10, 10, 1),
      tx('buy-2', 2, 'buy', 12, 10, 1, '2026-01-02 10:00:00'),
      tx('sell-1', 3, 'sell', 15, 15, 1.5, '2026-01-03 10:00:00'),
    ], 'lifo')

    expect(flow.rows.find(r => r.key === 'sell-1')?.pnl).toBe(52)
    expect(flow.links.map(l => l.buyKey)).toEqual(['buy-2', 'buy-1'])
    expect(flow.openQty).toBe(5)
    expect(flow.openCost).toBe(10.1)
    expect(flow.rows.find(r => r.key === 'buy-2')?.soldQty).toBe(10)
    expect(flow.rows.find(r => r.key === 'buy-1')?.soldQty).toBe(5)
  })

  it('无买入可配的卖单不产生盈亏和连线，也不影响后续买入', () => {
    const flow = matchFlow([
      tx('sell-1', 1, 'sell', 15, 5, 1),
      tx('buy-1', 2, 'buy', 10, 5, 1, '2026-01-02 10:00:00'),
    ], 'fifo')

    expect(flow.rows.find(r => r.key === 'sell-1')?.pnl).toBeUndefined()
    expect(flow.links).toEqual([])
    expect(flow.openQty).toBe(5)
    expect(flow.rows.find(r => r.key === 'buy-1')?.open).toBe(true)
    expect(flow.rows.find(r => r.key === 'buy-1')?.soldQty).toBe(0)
  })

  it('输入乱序时仍按日期和流水号排序后再配对', () => {
    const flow = matchFlow([
      tx('sell-1', 3, 'sell', 15, 5, 0, '2026-01-03 10:00:00'),
      tx('buy-2', 2, 'buy', 12, 5, 0, '2026-01-02 10:00:00'),
      tx('buy-1', 1, 'buy', 10, 5, 0, '2026-01-01 10:00:00'),
    ], 'fifo')

    expect(flow.links.map(l => l.buyKey)).toEqual(['buy-1'])
    expect(flow.rows.find(r => r.key === 'sell-1')?.pnl).toBe(25)
    expect(flow.rows.find(r => r.key === 'buy-1')?.soldQty).toBe(5)
  })
})
