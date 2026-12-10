import { describe, expect, it } from 'vitest'
import { countCloseCycles } from '@/pages/LiveTrading'

const tx = (
  stock_symbol: string,
  trade_date: string,
  direction: 'buy' | 'sell',
  quantity: number,
  id = 0,
) => ({ id, stock_symbol, trade_date, direction, quantity })

describe('countCloseCycles', () => {
  it('单笔买入全额卖出算一次', () => {
    const cycles = countCloseCycles([
      tx('002117', '2015-04-17', 'buy', 200, 1),
      tx('002117', '2015-05-15', 'sell', 200, 2),
    ])
    expect(cycles.get('002117')).toBe(1)
  })

  it('分批卖出只算一次，不按卖出笔数计数', () => {
    const cycles = countCloseCycles([
      tx('600000', '2018-01-02', 'buy', 300, 1),
      tx('600000', '2018-02-01', 'sell', 100, 2),
      tx('600000', '2018-02-02', 'sell', 100, 3),
      tx('600000', '2018-02-03', 'sell', 100, 4),
    ])
    expect(cycles.get('600000')).toBe(1)
  })

  it('中间加减仓不打断周期，清仓后才 +1', () => {
    const cycles = countCloseCycles([
      tx('002117', '2018-01-02', 'buy', 100, 1),
      tx('002117', '2018-02-02', 'buy', 100, 2),
      tx('002117', '2018-03-02', 'sell', 50, 3),
      tx('002117', '2018-04-02', 'buy', 50, 4),
      tx('002117', '2018-05-02', 'sell', 200, 5),
      tx('002117', '2019-01-02', 'buy', 100, 6),
      tx('002117', '2019-02-02', 'sell', 100, 7),
    ])
    expect(cycles.get('002117')).toBe(2)
  })

  it('仍持仓的最后一段不计入', () => {
    const cycles = countCloseCycles([
      tx('601138', '2025-01-02', 'buy', 900, 1),
      tx('601138', '2025-02-02', 'sell', 200, 2),
    ])
    expect(cycles.get('601138') ?? 0).toBe(0)
  })

  it('卖出多于持仓时归零且只记一次', () => {
    const cycles = countCloseCycles([
      tx('300059', '2020-01-02', 'buy', 100, 1),
      tx('300059', '2020-02-02', 'sell', 300, 2),
      tx('300059', '2020-03-02', 'sell', 100, 3),
    ])
    expect(cycles.get('300059')).toBe(1)
  })

  it('按交易日期排序，乱序输入结果一致', () => {
    const ordered = [
      tx('600000', '2018-01-02', 'buy', 100, 1),
      tx('600000', '2018-03-02', 'sell', 100, 2),
      tx('600000', '2018-04-02', 'buy', 100, 3),
      tx('600000', '2018-05-02', 'sell', 100, 4),
    ]
    const shuffled = [ordered[3], ordered[0], ordered[2], ordered[1]]
    expect(countCloseCycles(shuffled).get('600000')).toBe(2)
    expect(countCloseCycles(ordered).get('600000')).toBe(2)
  })

  it('多只股票互不影响', () => {
    const cycles = countCloseCycles([
      tx('A', '2020-01-02', 'buy', 100, 1),
      tx('B', '2020-01-03', 'buy', 100, 2),
      tx('A', '2020-02-02', 'sell', 100, 3),
    ])
    expect(cycles.get('A')).toBe(1)
    expect(cycles.get('B')).toBeUndefined()
  })
})
