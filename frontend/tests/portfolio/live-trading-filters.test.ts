import { describe, expect, it } from 'vitest'
import {
  applyNumberSuggestion,
  computeColumnStats,
  computeColumnStatsMap,
  countActiveFilters,
  filterArchiveRows,
  filterRows,
  isFilterActive,
  mergeColumnFilter,
  suggestNumberFilter,
  type ArchiveFilters,
  type FilterableRow,
} from '@/lib/live-trading-filters'

const row = (overrides: Partial<FilterableRow> = {}): FilterableRow => ({
  stock_symbol: '002117',
  stock_name: '杭电股份',
  stock_market: 'CN',
  status: 'closed',
  quantity: null,
  cost_price: null,
  market_value: null,
  cumulative_pnl: 3299.06,
  sell: 33,
  buy: 29,
  closeCount: 6,
  opened_at: '2015-04-17 00:00:00',
  closed_at: '2019-10-28 00:00:00',
  days: 1655,
  ...overrides,
})

const rows: FilterableRow[] = [
  row(),
  row({
    stock_symbol: '601138',
    stock_name: '工业富联',
    status: 'open',
    quantity: 900,
    cost_price: 51.1916,
    market_value: 33552,
    cumulative_pnl: -7269.39,
    sell: 32,
    buy: 33,
    closeCount: 1,
    opened_at: '2025-01-08 09:30:00',
    closed_at: null,
    days: 300,
  }),
  row({
    stock_symbol: '000977',
    stock_name: '浪潮信息',
    status: 'closed',
    cumulative_pnl: 0,
    closeCount: 8,
    opened_at: null,
    closed_at: '2024-06-03 15:00:00',
    days: 42,
  }),
]

const symbols = (list: FilterableRow[]) => list.map(r => r.stock_symbol)

describe('isFilterActive', () => {
  it('空条件不算激活', () => {
    expect(isFilterActive(undefined)).toBe(false)
    expect(isFilterActive({ kind: 'text', keyword: '', values: [] })).toBe(false)
    expect(isFilterActive({ kind: 'number', op: 'between', value: undefined, value2: 10 })).toBe(false)
    expect(isFilterActive({ kind: 'date', from: '', to: '' })).toBe(false)
  })

  it('有实际值才算激活', () => {
    expect(isFilterActive({ kind: 'text', keyword: ' 601 ' })).toBe(true)
    expect(isFilterActive({ kind: 'number', op: 'gte', value: 0 })).toBe(true)
    expect(isFilterActive({ kind: 'date', empty: true })).toBe(true)
  })
})

describe('computeColumnStats', () => {
  it('奇数与偶数个值的中位数、四分位都用线性插值', () => {
    const odd = computeColumnStats([3, 1, 2])!
    expect(odd.median).toBe(2)
    expect(odd.p25).toBe(1.5)
    expect(odd.p75).toBe(2.5)

    const even = computeColumnStats([1, 2, 3, 4])!
    expect(even.median).toBe(2.5)
    expect(even.p25).toBe(1.75)
    expect(even.p75).toBe(3.25)
  })

  it('剔除空值；全空返回 null', () => {
    const partial = computeColumnStats([null, undefined, 5])!
    expect(partial.count).toBe(1)
    expect(partial.median).toBe(5)
    expect(computeColumnStats([null, undefined])).toBeNull()
  })

  it('nearestToMedian 取真实存在的值，避免 = 命中 0 行', () => {
    expect(computeColumnStats([1, 2, 3, 4])!.nearestToMedian).toBe(2)
    expect(computeColumnStats([10, 20, 30])!.nearestToMedian).toBe(20)
  })
})

describe('suggestNumberFilter', () => {
  const stats = computeColumnStats([1, 2, 3, 4])!

  it('≥/≤ 用中位数', () => {
    expect(suggestNumberFilter(stats, 'gte', 2)).toEqual({ value: 2.5 })
    expect(suggestNumberFilter(stats, 'lte', 0)).toEqual({ value: 3 })
  })

  it('= 用离中位数最近的真实值，连续列不填', () => {
    expect(suggestNumberFilter(stats, 'eq', 0)).toEqual({ value: 2 })
    const continuous = computeColumnStats(Array.from({ length: 40 }, (_, i) => i * 10))!
    expect(continuous.distinct).toBeGreaterThan(30)
    expect(suggestNumberFilter(continuous, 'eq', 0)).toEqual({})
  })

  it('区间用 P25–P75，取整后坍缩则退到全距', () => {
    expect(suggestNumberFilter(stats, 'between', 2)).toEqual({ value: 1.75, value2: 3.25 })

    const collapsed = computeColumnStats([1, 1, 1, 1, 2])!
    expect(suggestNumberFilter(collapsed, 'between', 0)).toEqual({ value: 1, value2: 2 })
  })
})

describe('applyNumberSuggestion', () => {
  const stats = computeColumnStats([1, 2, 3, 4])!

  it('只填空字段，已输入的值不覆盖', () => {
    const filled = applyNumberSuggestion({ kind: 'number', op: 'gte' }, stats, 0)
    expect(filled.filter.value).toBe(3)
    expect(filled.filledValue).toBe(true)

    const kept = applyNumberSuggestion({ kind: 'number', op: 'gte', value: 99 }, stats, 0)
    expect(kept.filter.value).toBe(99)
    expect(kept.filledValue).toBe(false)
  })

  it('切到非区间操作符时清掉残留的上限', () => {
    const next = applyNumberSuggestion({ kind: 'number', op: 'gte', value: 99, value2: 5 }, stats, 0)
    expect(next.filter.value2).toBeUndefined()
  })
})

describe('filterArchiveRows 派生列取值', () => {
  it('valueOf 能让交易次数、平仓次数按派生值过滤', () => {
    const derived = [{ ...row(), buy: 3, sell: 2, closeCount: 1 }]
    const valueOf = (r: FilterableRow, key: string): unknown =>
      key === 'trade_count' ? r.buy + r.sell : (r as unknown as Record<string, unknown>)[key]

    expect(filterArchiveRows(derived, { trade_count: { kind: 'number', op: 'gte', value: 5 } }, valueOf)).toHaveLength(1)
    expect(filterArchiveRows(derived, { trade_count: { kind: 'number', op: 'gte', value: 6 } }, valueOf)).toHaveLength(0)
  })
})

describe('mergeColumnFilter', () => {
  it('保留未填完的区间条件，UI 才能继续输入上限', () => {
    const next = mergeColumnFilter({}, 'cumulative_pnl', {
      kind: 'number',
      op: 'between',
      value: 10,
      value2: undefined,
    })
    // 条件必须留在状态里，否则下拉会被复位回 ≥
    expect(next.cumulative_pnl).toEqual({ kind: 'number', op: 'between', value: 10, value2: undefined })
    // 但未填完时不参与过滤
    expect(isFilterActive(next.cumulative_pnl)).toBe(false)
    expect(filterArchiveRows(rows, next)).toBe(rows)
  })

  it('补上另一端后立即生效，区间含边界', () => {
    let filters: ArchiveFilters = mergeColumnFilter({}, 'cumulative_pnl', {
      kind: 'number',
      op: 'between',
      value: -7269.39,
      value2: undefined,
    })
    expect(filterArchiveRows(rows, filters).length).toBe(rows.length)

    filters = mergeColumnFilter(filters, 'cumulative_pnl', {
      kind: 'number',
      op: 'between',
      value: -7269.39,
      value2: 0,
    })
    expect(isFilterActive(filters.cumulative_pnl)).toBe(true)
    expect(symbols(filterArchiveRows(rows, filters))).toEqual(['601138', '000977'])
  })

  it('传入 undefined 时清除该列条件', () => {
    const filters = mergeColumnFilter(
      { cumulative_pnl: { kind: 'number', op: 'gte', value: 0 } },
      'cumulative_pnl',
      undefined,
    )
    expect(filters.cumulative_pnl).toBeUndefined()
    expect(filterArchiveRows(rows, filters)).toBe(rows)
  })
})

describe('filterArchiveRows', () => {
  it('没有激活条件时原样返回', () => {
    const filters: ArchiveFilters = { stock_symbol: { kind: 'text', keyword: '', values: [] } }
    expect(filterArchiveRows(rows, filters)).toBe(rows)
  })

  it('文本列包含搜索不区分大小写', () => {
    const filters: ArchiveFilters = { stock_symbol: { kind: 'text', keyword: '601' } }
    expect(symbols(filterArchiveRows(rows, filters))).toEqual(['601138'])
    const byName: ArchiveFilters = { stock_name: { kind: 'text', keyword: '工业' } }
    expect(symbols(filterArchiveRows(rows, byName))).toEqual(['601138'])
  })

  it('文本列多选值取 OR，且与关键字取 AND', () => {
    const onlyValues: ArchiveFilters = {
      stock_symbol: { kind: 'text', values: ['002117', '000977'] },
    }
    expect(symbols(filterArchiveRows(rows, onlyValues))).toEqual(['002117', '000977'])

    const combined: ArchiveFilters = {
      stock_symbol: { kind: 'text', values: ['002117', '000977'], keyword: '000' },
    }
    expect(symbols(filterArchiveRows(rows, combined))).toEqual(['000977'])
  })

  it('数值列支持四种运算且区间含边界', () => {
    const gte: ArchiveFilters = { cumulative_pnl: { kind: 'number', op: 'gte', value: 0 } }
    expect(symbols(filterArchiveRows(rows, gte))).toEqual(['002117', '000977'])

    const lte: ArchiveFilters = { cumulative_pnl: { kind: 'number', op: 'lte', value: -7269.39 } }
    expect(symbols(filterArchiveRows(rows, lte))).toEqual(['601138'])

    const eq: ArchiveFilters = { closeCount: { kind: 'number', op: 'eq', value: 8 } }
    expect(symbols(filterArchiveRows(rows, eq))).toEqual(['000977'])

    const between: ArchiveFilters = {
      cumulative_pnl: { kind: 'number', op: 'between', value: -7269.39, value2: 0 },
    }
    expect(symbols(filterArchiveRows(rows, between))).toEqual(['601138', '000977'])
  })

  it('数值列把空值排除而不是当 0', () => {
    const filters: ArchiveFilters = { cost_price: { kind: 'number', op: 'gte', value: 0 } }
    expect(symbols(filterArchiveRows(rows, filters))).toEqual(['601138'])
  })

  it('日期列按日期比较，不受时分秒影响', () => {
    const from: ArchiveFilters = { opened_at: { kind: 'date', from: '2020-01-01' } }
    expect(symbols(filterArchiveRows(rows, from))).toEqual(['601138'])

    const to: ArchiveFilters = { closed_at: { kind: 'date', to: '2019-12-31' } }
    expect(symbols(filterArchiveRows(rows, to))).toEqual(['002117'])
  })

  it('平仓时间空值选项只返回持仓中行', () => {
    const filters: ArchiveFilters = { closed_at: { kind: 'date', empty: true } }
    expect(symbols(filterArchiveRows(rows, filters))).toEqual(['601138'])
  })

  it('不同列之间取 AND', () => {
    const filters: ArchiveFilters = {
      cumulative_pnl: { kind: 'number', op: 'lte', value: 0 },
      closed_at: { kind: 'date', empty: false, from: '2024-01-01' },
    }
    // 601138 的累计盈亏也 ≤0，但平仓时间为空，被日期条件排除；000977 满足两条
    expect(symbols(filterArchiveRows(rows, filters))).toEqual(['000977'])

    const match: ArchiveFilters = {
      cumulative_pnl: { kind: 'number', op: 'gte', value: 3000 },
      closeCount: { kind: 'number', op: 'gte', value: 5 },
    }
    expect(symbols(filterArchiveRows(rows, match))).toEqual(['002117'])
  })
})

describe('通用列过滤（多表复用）', () => {
  const items = [
    { code: 'A', qty: 10, pnl: 100 },
    { code: 'B', qty: 20, pnl: -50 },
    { code: 'C', qty: 30, pnl: 0 },
  ]
  const valueOf = (row: (typeof items)[number], key: string): unknown =>
    (row as unknown as Record<string, unknown>)[key]

  it('filterRows 按 valueOf 取值过滤', () => {
    const filters: ArchiveFilters = { qty: { kind: 'number', op: 'gte', value: 20 } }
    expect(filterRows(items, filters, valueOf).map(r => r.code)).toEqual(['B', 'C'])
  })

  it('countActiveFilters 只数已激活条件', () => {
    expect(countActiveFilters({
      qty: { kind: 'number', op: 'between', value: 10, value2: undefined },
      code: { kind: 'text', keyword: 'A' },
    })).toBe(1)
  })

  it('computeColumnStatsMap 用其他列过滤后的行统计', () => {
    const stats = computeColumnStatsMap(items, { code: { kind: 'text', keyword: 'A' } }, ['qty', 'pnl'], valueOf)
    expect(stats.qty?.count).toBe(1)
    expect(stats.qty?.median).toBe(10)
    expect(stats.pnl?.median).toBe(100)
  })

  it('本列条件不参与自身统计', () => {
    const stats = computeColumnStatsMap(items, { qty: { kind: 'number', op: 'gte', value: 25 } }, ['qty'], valueOf)
    expect(stats.qty?.count).toBe(3)
    expect(stats.qty?.median).toBe(20)
  })

  it('其他条件把行筛空时退回全量行', () => {
    const stats = computeColumnStatsMap(items, { code: { kind: 'text', keyword: 'ZZZ' } }, ['qty'], valueOf)
    expect(stats.qty?.count).toBe(3)
  })
})
