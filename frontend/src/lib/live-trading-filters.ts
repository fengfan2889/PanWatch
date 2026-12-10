/**
 * 交易档案表格的列头过滤：纯数据逻辑，UI 组件在 ColumnFilterButton 里。
 *
 * 设计约束：
 * - 不同列之间 AND；同一列的多选值之间 OR。
 * - 空值（null/''）在启用条件时一律排除，除非显式勾选「只看空值」。
 * - 日期统一按 YYYY-MM-DD 字符串比较，避开时分秒和时区干扰。
 */

export type TextColumnFilter = { kind: 'text'; keyword?: string; values?: string[] }
export type NumberOperator = 'gte' | 'lte' | 'eq' | 'between'
export type NumberColumnFilter = {
  kind: 'number'
  op: NumberOperator
  value?: number
  value2?: number
}
export type DateColumnFilter = { kind: 'date'; from?: string; to?: string; empty?: boolean }
export type ColumnFilter = TextColumnFilter | NumberColumnFilter | DateColumnFilter
export type ArchiveFilters = Partial<Record<string, ColumnFilter>>

export type FilterableRow = {
  stock_symbol: string
  stock_name: string
  stock_market: string
  status: 'open' | 'closed'
  quantity: number | null
  cost_price: number | null
  market_value: number | null
  cumulative_pnl: number
  sell: number
  buy: number
  closeCount: number
  opened_at: string | null
  closed_at: string | null
  days: number
}

/** 只有真正带条件的过滤才算激活，避免空对象把整列过滤成空表 */
export function isFilterActive(filter: ColumnFilter | undefined): boolean {
  if (!filter) return false
  if (filter.kind === 'text') {
    return Boolean(filter.keyword?.trim()) || Boolean(filter.values?.length)
  }
  if (filter.kind === 'number') {
    // 区间必须两端都有值；只有一端时视为未完成输入，不过滤任何行
    return Number.isFinite(filter.value) &&
      (filter.op !== 'between' || Number.isFinite(filter.value2))
  }
  return Boolean(filter.from || filter.to || filter.empty)
}

const isBlank = (value: unknown): boolean =>
  value == null || value === '' || (typeof value === 'number' && Number.isNaN(value))

const numberFrom = (value: unknown): number | null => {
  if (isBlank(value)) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// 金额/数量是浮点计算出来的，比较时留一点容差，避免 0.1+0.2 这种误差误判
const EPSILON = 1e-9

function matchesNumber(raw: unknown, filter: NumberColumnFilter): boolean {
  if (!isFilterActive(filter)) return true
  const value = numberFrom(raw)
  if (value == null) return false
  const a = numberFrom(filter.value)
  if (a == null) return false
  switch (filter.op) {
    case 'gte':
      return value >= a - EPSILON
    case 'lte':
      return value <= a + EPSILON
    case 'eq':
      return Math.abs(value - a) <= EPSILON
    case 'between': {
      const b = numberFrom(filter.value2)
      if (b == null) return true
      const [low, high] = a <= b ? [a, b] : [b, a]
      return value >= low - EPSILON && value <= high + EPSILON
    }
    default:
      return true
  }
}

function matchesText(raw: unknown, filter: TextColumnFilter): boolean {
  if (!isFilterActive(filter)) return true
  if (isBlank(raw)) return false
  const text = String(raw)
  const keyword = filter.keyword?.trim().toLowerCase()
  if (keyword && !text.toLowerCase().includes(keyword)) return false
  if (filter.values?.length && !filter.values.includes(text)) return false
  return true
}

function matchesDate(raw: unknown, filter: DateColumnFilter): boolean {
  if (!isFilterActive(filter)) return true
  const blank = isBlank(raw)
  if (filter.empty) return blank
  if (blank) return false
  // API 返回 'YYYY-MM-DD HH:mm:ss'，date 控件给 'YYYY-MM-DD'
  const day = String(raw).slice(0, 10)
  if (filter.from && day < filter.from) return false
  if (filter.to && day > filter.to) return false
  return true
}

export function matchesColumnFilter(raw: unknown, filter: ColumnFilter | undefined): boolean {
  if (!isFilterActive(filter)) return true
  if (filter!.kind === 'text') return matchesText(raw, filter as TextColumnFilter)
  if (filter!.kind === 'number') return matchesNumber(raw, filter as NumberColumnFilter)
  return matchesDate(raw, filter as DateColumnFilter)
}

/** 一列数值的分布摘要，用于给过滤条件提供建议值 */
export type ColumnStats = {
  count: number
  min: number
  max: number
  median: number
  p25: number
  p75: number
  /** 不同值个数，用来判断这列是离散型还是连续型 */
  distinct: number
  /** 离中位数最近的真实值：`=` 用它才能保证至少命中一行 */
  nearestToMedian: number
}

/**
 * 计算数值列统计量。
 *
 * 分位数用线性插值（与 Excel PERCENTILE.INC 一致），空值直接剔除，
 * 所以返回 null 表示这列没有可比较的数值。
 */
export function computeColumnStats(values: Array<number | null | undefined>): ColumnStats | null {
  const nums = values
    .map(value => numberFrom(value))
    .filter((value): value is number => value != null)
    .sort((a, b) => a - b)
  if (nums.length === 0) return null

  const at = (p: number): number => {
    if (nums.length === 1) return nums[0]
    const index = (nums.length - 1) * p
    const low = Math.floor(index)
    const high = Math.ceil(index)
    return nums[low] + (nums[high] - nums[low]) * (index - low)
  }

  const median = at(0.5)
  const nearestToMedian = nums.reduce(
    (best, value) => (Math.abs(value - median) < Math.abs(best - median) ? value : best),
    nums[0],
  )

  return {
    count: nums.length,
    min: nums[0],
    max: nums[nums.length - 1],
    median,
    p25: at(0.25),
    p75: at(0.75),
    distinct: new Set(nums).size,
    nearestToMedian,
  }
}

export type NumberSuggestion = { value?: number; value2?: number }

const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/** 供 UI 复用：点击统计值时按列精度取整后再填入 */
export { roundTo }

/**
 * 按操作符给出建议值：
 * - ≥/≤ 用中位数，把行切成上下两半；
 * - = 用离中位数最近的真实值（连续列不填，否则必然 0 行）；
 * - 区间用 P25–P75，即中间 50%；取整后坍缩则退到全距。
 */
export function suggestNumberFilter(
  stats: ColumnStats | null | undefined,
  op: NumberOperator,
  decimals = 0,
): NumberSuggestion {
  if (!stats || stats.count === 0) return {}
  const round = (value: number) => roundTo(value, decimals)

  if (op === 'gte' || op === 'lte') return { value: round(stats.median) }

  if (op === 'eq') {
    if (stats.distinct > 30) return {}
    return { value: round(stats.nearestToMedian) }
  }

  let low = round(stats.p25)
  let high = round(stats.p75)
  if (low > high) [low, high] = [high, low]
  if (low === high && stats.min !== stats.max) {
    low = round(stats.min)
    high = round(stats.max)
  }
  return { value: low, value2: high }
}

/**
 * 把建议值填进「用户还没填」的字段。
 *
 * 只填空字段，不覆盖已输入的值；返回的两个布尔值用于 UI 标记「建议」。
 * 切到非区间操作符时清掉 value2，避免残留值在下次切回区间时误导用户。
 */
export function applyNumberSuggestion(
  current: NumberColumnFilter,
  stats: ColumnStats | null | undefined,
  decimals = 0,
): { filter: NumberColumnFilter; filledValue: boolean; filledValue2: boolean } {
  const suggestion = suggestNumberFilter(stats, current.op, decimals)
  const filledValue = current.value == null && suggestion.value != null
  const filledValue2 = current.op === 'between' && current.value2 == null && suggestion.value2 != null

  return {
    filter: {
      ...current,
      value: filledValue ? suggestion.value : current.value,
      value2: current.op === 'between'
        ? (filledValue2 ? suggestion.value2 : current.value2)
        : undefined,
    },
    filledValue,
    filledValue2,
  }
}


/**
 * 写入一列过滤条件。
 *
 * 这里刻意保留「尚未填完」的条件（例如刚选了区间但还没填上限）：
 * 过滤函数会按 isFilterActive 跳过它们，而 UI 需要这些中间状态才能继续输入。
 * 早期版本在这里提前删除未激活条件，导致「区间」刚选上就被复位。
 */
export function mergeColumnFilter(
  filters: ArchiveFilters,
  key: string,
  next: ColumnFilter | undefined,
): ArchiveFilters {
  const copy = { ...filters }
  if (!next) delete copy[key]
  else copy[key] = next
  return copy
}

/** 通用列过滤：不要求行类型固定，取值交给 valueOf */
export function filterRows<T>(
  rows: T[],
  filters: ArchiveFilters,
  valueOf: (row: T, key: string) => unknown,
): T[] {
  const active = Object.entries(filters).filter(([, f]) => isFilterActive(f))
  if (active.length === 0) return rows
  return rows.filter(row =>
    active.every(([key, filter]) => matchesColumnFilter(valueOf(row, key), filter)),
  )
}

/** 当前有几列处于激活状态，用于「已过滤 X / N」和「清除全部」 */
export function countActiveFilters(filters: ArchiveFilters): number {
  return Object.values(filters).filter(isFilterActive).length
}

/**
 * 一次性算多列的统计摘要。
 * 口径：应用「其他列」的过滤后再统计本列，这样多列联动时建议值随视图收敛；
 * 若其他条件把行筛空，退回全量行，避免整列建议值消失。
 */
export function computeColumnStatsMap<T>(
  rows: T[],
  filters: ArchiveFilters,
  keys: readonly string[],
  valueOf: (row: T, key: string) => unknown,
): Record<string, ColumnStats | null> {
  const result: Record<string, ColumnStats | null> = {}
  for (const key of keys) {
    const others = { ...filters }
    delete others[key]
    const base = filterRows(rows, others, valueOf)
    const collect = (list: T[]) => list.map(row => valueOf(row, key) as number | null | undefined)
    result[key] = computeColumnStats(collect(base)) ?? computeColumnStats(collect(rows))
  }
  return result
}

/** 按列过滤行；先过滤再排序由调用方保证 */
export function filterArchiveRows<T extends FilterableRow>(
  rows: T[],
  filters: ArchiveFilters,
  valueOf?: (row: T, key: string) => unknown,
): T[] {
  return filterRows(
    rows,
    filters,
    valueOf ?? ((row, key) => (row as unknown as Record<string, unknown>)[key]),
  )
}
