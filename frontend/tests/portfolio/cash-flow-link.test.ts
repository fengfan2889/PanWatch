import { describe, expect, it } from 'vitest'
import { cashFlowKey, matchCashFlows, type CashFlowLinkInput } from '@/lib/cash-flow-link'

const flow = (
  id: number,
  accountId: number,
  direction: 'in' | 'out',
  amount: number,
  second = id,
): CashFlowLinkInput => ({
  id,
  account_id: accountId,
  direction,
  amount,
  occurred_at: `2026-12-12 10:00:${String(second).padStart(2, '0')}`,
})

const linkPairs = (result: ReturnType<typeof matchCashFlows>) =>
  result.links.map(link => [link.inKey, link.outKey, link.amount])

describe('资金流水 LIFO 配对', () => {
  it('默认 LIFO：一笔转出优先消耗最近一笔转入', () => {
    const result = matchCashFlows([
      flow(3, 1, 'out', 1200),
      flow(2, 1, 'in', 500),
      flow(1, 1, 'in', 1000),
    ])

    expect(linkPairs(result)).toEqual([
      ['cf-2', 'cf-3', 500],
      ['cf-1', 'cf-3', 700],
    ])
    expect(result.unmatchedIn).toBe(300)
    expect(result.runningByKey.get(cashFlowKey(3))).toBe(300)
  })

  it('同一笔转出在 FIFO 与 LIFO 下消耗不同的转入批次', () => {
    const flows = [
      flow(3, 1, 'out', 1200),
      flow(2, 1, 'in', 500),
      flow(1, 1, 'in', 1000),
    ]
    expect(linkPairs(matchCashFlows(flows, 'fifo'))).toEqual([
      ['cf-1', 'cf-3', 1000],
      ['cf-2', 'cf-3', 200],
    ])
    expect(linkPairs(matchCashFlows(flows, 'lifo'))).toEqual([
      ['cf-2', 'cf-3', 500],
      ['cf-1', 'cf-3', 700],
    ])
  })

  it('一笔转入可被多笔转出分批消耗', () => {
    const result = matchCashFlows([
      flow(3, 1, 'out', 400),
      flow(2, 1, 'out', 300),
      flow(1, 1, 'in', 1000),
    ])

    expect(linkPairs(result)).toEqual([
      ['cf-1', 'cf-2', 300],
      ['cf-1', 'cf-3', 400],
    ])
    expect(result.unmatchedIn).toBe(300)
  })

  it('不同账户独立排队，不产生跨账户连线', () => {
    const result = matchCashFlows([
      flow(3, 1, 'out', 500),
      flow(2, 2, 'in', 1000),
      flow(1, 1, 'in', 1000),
    ])

    expect(result.links).toEqual([
      { inKey: 'cf-1', outKey: 'cf-3', accountId: 1, amount: 500 },
    ])
    // 账户 1 剩 500、账户 2 剩 1000，合计 1500
    expect(result.unmatchedIn).toBe(1500)
    // 累计差按当前视图逐笔累计，不按账户分组；配对才按账户隔离
    expect(result.runningByKey.get(cashFlowKey(3))).toBe(1500)
  })

  it('同一时刻按 id 正序：先出现的转出没有之前转入，记缺口不借后面的转入', () => {
    const result = matchCashFlows([
      flow(2, 1, 'in', 500, 1),
      flow(1, 1, 'out', 500, 1),
    ])

    // id1 转出在前、id2 转入在后：转出不向前借，产生缺口；转入未被消耗。
    expect(result.links).toEqual([])
    expect(result.orphanOutKeys).toEqual(['cf-1'])
    expect(result.runningByKey.get(cashFlowKey(1))).toBe(-500)
    expect(result.runningByKey.get(cashFlowKey(2))).toBe(0)
    expect(result.unmatchedIn).toBe(500)
  })

  it('之前没有可用转入时不跨账户借后续转入，记缺口', () => {
    const result = matchCashFlows([
      flow(1, 1, 'out', 1000, 1),
      flow(2, 2, 'in', 5000, 2),
      flow(3, 1, 'in', 800, 3),
      flow(4, 1, 'in', 1200, 4),
    ])

    // 后续转入（无论同账户还是跨账户）都不参与配对，转出记缺口。
    expect(linkPairs(result)).toEqual([])
    expect(result.orphanOutKeys).toEqual(['cf-1'])
    expect(result.unmatchedIn).toBe(5000 + 800 + 1200)
  })

  it('部分配对仍有缺口时，也列入 orphanOutKeys，且不产生向后连线', () => {
    const result = matchCashFlows([
      flow(1, 1, 'in', 500, 1),
      flow(2, 1, 'out', 1500, 2),
      flow(3, 1, 'in', 1200, 3),
    ])

    // 转出只消耗之前的 id1（500），缺 1000；后续 id3 不借，转出记缺口。
    expect(linkPairs(result)).toEqual([['cf-1', 'cf-2', 500]])
    expect(result.orphanOutKeys).toEqual(['cf-2'])
    expect(result.unmatchedIn).toBe(1200)
  })

  it('按分累计，避免小数相加产生误差', () => {
    const result = matchCashFlows([
      flow(1, 1, 'in', 0.1),
      flow(2, 1, 'in', 0.2),
      flow(3, 1, 'out', 0.3),
    ])

    expect(result.runningByKey.get(cashFlowKey(3))).toBe(0)
    expect(result.unmatchedIn).toBe(0)
  })
})
