import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchAPI, getToken, withBase } from '@panwatch/api/client'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@panwatch/base-ui/components/ui/dialog'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { marketSignTextClass } from '@/lib/market-colors'
import { AGENT_LAUNCH_URL, ensureAgentRunning } from '@/lib/agent-launcher'
import { loadSort, nextSort, saveSort } from '@/lib/persisted-sort'
import { sortRowsBy, type RowSort } from '@/lib/sort-rows'
import {
  computeColumnStatsMap,
  countActiveFilters,
  filterRows,
  mergeColumnFilter,
  type ArchiveFilters,
  type ColumnFilter,
} from '@/lib/live-trading-filters'
import { ColumnFilterButton, type ColumnFilterKind } from '@/components/portfolio/ColumnFilterButton'
import { FilterSummary } from '@/components/portfolio/FilterSummary'

interface SummaryRow {
  stockKey: string
  stockCode: string
  stockName: string
  stockType: string
  board: string | null
  lastPrice: number
  changePct: number
  strategyReturnPct: number
  bestStrategy: string
  strategyCount: number
  dataEnd: string
  status: string
  strategyReturns: Record<string, number>
}

interface SummaryPayload {
  items: SummaryRow[]
  total: number
}

interface StockDetailRank {
  strategyCode: string
  displayName: string
  strategyReturnPct: number
  stockReturnPct: number
  maxDrawdownPct: number
  stockMaxDrawdownPct: number
  sharpe: number
  tradeCount: number
  winRate: number
  currentStatus: string
  isBest: boolean
}

interface StockDetailPayload {
  stockKey: string
  stockCode: string
  stockType: string
  stopMode: string
  windowStart: string
  windowEnd: string
  dataQuality: string
  tradeDateCount: number
  strategies: StockDetailRank[]
}

interface StrategyTarget {
  stockKey: string
  strategyCode: string
  stopMode: string
}

interface ScoreEvidence {
  key: string
  delta: number
  tag: string | null
}

interface ScorePoint {
  tradeDate: string
  score: number
  evidence: ScoreEvidence[]
}

interface CurvePoint {
  tradeDate: string
  strategyPct: number
  stockPct: number
  position: number
  score: number | null
}

interface TradeItem {
  tradeDate: string
  direction: string
  price: number
  shares: number
  returnPct: number | null
  reason: string
}

interface StrategyDetail {
  displayName: string
  summary: {
    strategyReturnPct: number
    stockReturnPct: number
    maxDrawdownPct: number
    stockMaxDrawdownPct?: number
    sharpe?: number
    tradeCount: number
    winRate: number
    currentStatus: string
    currentEntryDate?: string
    currentEntryPrice?: number | null
    scorePeak: number | null
    scoreTrough: number | null
  }
  dayCount: number
  equityCurve: CurvePoint[]
  trades?: TradeItem[]
}

interface ServerStatus {
  dailyEnd: string
  financialPeriod: string
  stockCount: number
  staleCount: number
  lastBatchAt: string
}

interface LocalDataStatus {
  dailyEnd: string
  financialPeriod: string
  serverFinancialPeriod: string
  missingPeriods: string[]
}

interface SyncTask {
  id: string
  state: string
  detail: string
  ticket?: string
}

interface AgentStatus {
  mode?: string
  state: string
  detail: string
  progressText?: string
  progressPercent?: number | null
  staleKeys?: string[]
  missingPeriods?: string[]
  failedKeys?: string[]
  stockKeys?: string[]
  uploadedStockKeys?: string[]
}

interface ComputeStatus {
  taskId: string
  state: string
  detail: string
  total: number
  done: number
  currentStock: string
  progressPercent: number
  stockKeys: string[]
  doneStocks: string[]
  failedStocks: string[]
}

interface StockOption {
  code: string
  label: string
  stockKey: string
}

interface AgentHealth {
  autoClick: boolean
  clientDir: string
  mainWindowConnected: boolean
  selectorsReady: boolean
}

const ACTIVE_AGENT_STATES = new Set([
  'checking',
  'launching',
  'waiting_network',
  'downloading',
  'waiting_confirm',
  'uploading',
  'computing',
])

const LOCAL_ACTIONS = {
  sync: {
    trigger: 'manual',
    endpoint: '/sync',
    created: '同步任务已创建，正在调用本地组件…',
    started: '同步任务已开始，正在扫描本地数据',
    toast: '同步任务已开始',
    rejected: '本地组件拒绝同步请求',
  },
  update: {
    trigger: 'local_update',
    endpoint: '/local/update',
    created: '更新本地数据任务已创建，正在调用本地组件…',
    started: '更新本地数据任务已开始，正在扫描本地数据',
    toast: '更新本地数据任务已开始',
    rejected: '本地组件拒绝更新请求',
  },
  upload: {
    trigger: 'local_upload',
    endpoint: '/local/upload',
    created: '同步本地数据任务已创建，正在准备上传…',
    started: '同步本地数据任务已开始，正在上传本地文件',
    toast: '同步本地数据任务已开始',
    rejected: '本地组件拒绝同步本地数据请求',
  },
} as const

const MARKETS = [
  { key: 'sh', label: '上海' },
  { key: 'sz', label: '深圳' },
  { key: 'cyb', label: '创业板' },
] as const

const STOCK_TYPES = [
  { key: 'all', label: '全部' },
  { key: 'stock', label: '个股' },
  { key: 'index', label: '指数' },
] as const

const OWNERSHIP_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'holding', label: '持股' },
  { key: 'watchlist', label: '关注' },
] as const

type OwnershipFilter = (typeof OWNERSHIP_FILTERS)[number]['key']

const BOARDS = [
  { key: 'all', label: '全部板块' },
  { key: 'sh', label: '上海' },
  { key: 'sz', label: '深圳' },
  { key: 'cyb', label: '创业板' },
  { key: 'kcb', label: '科创板' },
  { key: 'other', label: '其他' },
] as const

const BOARD_LABELS: Record<string, string> = {
  sh: '上海', sz: '深圳', cyb: '创业板', kcb: '科创板', bj: '其他', other: '其他',
}

const STRATEGIES = [
  { code: 'dual_ma', label: '双均线' },
  { code: 'long_ma', label: '长均线' },
  { code: 'short_ma', label: '短均线' },
  { code: 'boll', label: 'BOLL' },
  { code: 'macd', label: 'MACD' },
  { code: 'kdj', label: 'KDJ' },
] as const

const STOP_MODES = [
  { key: 'strict', label: '严格(5%)' },
  { key: 'normal', label: '普通(10%)' },
  { key: 'none', label: '不止损' },
] as const

const STOP_LABELS: Record<string, string> = {
  strict: '严格(5%)', normal: '普通(10%)', none: '不止损',
}

interface StrategyMeta {
  name: string
  description: string
  buyRules: string[]
  sellRules: string[]
  guide: string[]
  defaultMode: string
  panel: string
}

const STRATEGY_META: Record<string, StrategyMeta> = {
  dual_ma: {
    name: '双周期均线',
    description: '双周期均线策略跟踪 5 日均线与 60 日均线。5 日均线向上突破 60 日均线视为中期趋势转强，买入；向下跌破或触及止损线离场。',
    buyRules: ['短周期均线向上突破长周期均线'],
    sellRules: ['短周期均线向下跌破长周期均线', '触及止损线'],
    guide: [
      '双周期均线用两条不同速度的均线观察趋势：MA5 反映短期情绪，MA60 代表中期方向。',
      'MA5 上穿 MA60（金叉）时，短期买盘强于中期成本，视为入场信号；下穿（死叉）视为趋势转弱。',
      '两条均线纠缠时信号会变多，策略叠加止损档位，用来压缩单边下跌中的回撤。',
    ],
    defaultMode: 'normal',
    panel: 'ma',
  },
  long_ma: {
    name: '长周期均线',
    description: '长周期均线策略用 20 日与 120 日均线判断中期方向。价格站上 120 日均线买入，跌破长均线或触及止损线时离场。',
    buyRules: ['价格站上 120 日均线'],
    sellRules: ['价格跌破 120 日均线', '触及止损线'],
    guide: [
      '长周期均线过滤短期噪声，只保留中期方向。MA120 常被视为半年线，价格在其上方视为多头环境。',
      '站上半年线后买入，代表用更慢的节奏换取更稳的趋势；跌破则退出，不预测底部。',
      '长周期信号少、持有时间长，最大回撤通常更小，但也会错过快速反弹。',
    ],
    defaultMode: 'normal',
    panel: 'ma',
  },
  short_ma: {
    name: '短周期均线',
    description: '短周期均线策略用 5 日与 10 日均线捕捉短期节奏。快线上穿慢线买入，下穿或触及止损线离场，交易频率高于双周期均线。',
    buyRules: ['5 日均线上穿 10 日均线'],
    sellRules: ['5 日均线下穿 10 日均线', '触及止损线'],
    guide: [
      '短周期均线对价格变化更敏感，金叉与死叉出现频繁，适合波动较大的标的复盘。',
      '信号快意味着交易次数多，手续费与滑点影响会被放大，因此默认使用更严格的止损档位。',
      '震荡区间里短均线容易被反复穿越，复盘时应重点看最大回撤而不是单次收益。',
    ],
    defaultMode: 'strict',
    panel: 'ma',
  },
  boll: {
    name: 'BOLL',
    description: 'BOLL 策略引入「股价通道」概念：价格向下突破下轨视为超卖区买点，向上突破上轨或触及止损线时离场。',
    buyRules: ['股价向下突破 BOLL 下轨'],
    sellRules: ['股价向上突破 BOLL 上轨', '触及止损线'],
    guide: [
      'BOLL 由中轨（20 日均线）与上下轨组成，通道宽度随波动率变化。',
      '价格跌破下轨代表短期超卖，策略在超卖区试探买入；升破上轨视为超买，兑现离场。',
      '通道收窄后再扩张时信号最有价值；单边趋势里价格可能长时间贴着轨道运行。',
    ],
    defaultMode: 'normal',
    panel: 'boll',
  },
  macd: {
    name: 'MACD',
    description: 'MACD 由快慢均线差值（DIF）与信号线（DEA）构成。DIF 上穿 DEA 视为金叉买入，下穿死叉或触及止损线时离场。',
    buyRules: ['MACD 金叉'],
    sellRules: ['MACD 死叉', '触及止损线'],
    guide: [
      'MACD 把两条均线的差值画成 DIF，再用 DIF 的均线（DEA）确认方向，柱状图表示两者之差。',
      'DIF 上穿 DEA 形成金叉，代表短期动能转强；下穿死叉代表动能衰减。',
      '零轴之上金叉更偏向趋势延续，零轴之下金叉更像反弹，可结合柱状图颜色变化观察。',
    ],
    defaultMode: 'strict',
    panel: 'macd',
  },
  kdj: {
    name: 'KDJ',
    description: 'KDJ 用 K、D、J 三条线刻画短期超买超卖。K 线上穿 D 线形成金叉时买入，死叉或触及止损线时离场。',
    buyRules: ['K 线上穿 D 线（金叉）'],
    sellRules: ['K 线下穿 D 线（死叉）', '触及止损线'],
    guide: [
      'KDJ 基于最近一段时间的最高价与最低价，衡量收盘价在区间中的相对位置。',
      'K 线上穿 D 线为金叉，通常出现在短期低点附近；下穿为死叉，提示短期动能转弱。',
      'J 值可越过 0 与 100，波动最大。策略默认不设止损，适合观察频繁交易下的真实回撤。',
    ],
    defaultMode: 'none',
    panel: 'kdj',
  },
  score_total: {
    name: '总分策略',
    description: '总分策略把各技术信号的分值汇总为单一分数，分数上穿买入阈值时入场，下穿卖出阈值或触及止损线时离场。',
    buyRules: ['总分上穿买入阈值'],
    sellRules: ['总分下穿卖出阈值', '触及止损线'],
    guide: [
      '总分策略把多条技术信号归一化到 ±9 分，减少单一指标发出的噪声信号。',
      '分数达到 +3 视为买入阈值，跌破 -3 视为卖出阈值；峰值与谷值反映区间内情绪强弱。',
      '复盘时重点看分值曲线与买卖阈值的距离，以及每次触发后的实际收益贡献。',
    ],
    defaultMode: 'normal',
    panel: 'score',
  },
}

const MAIN_COLUMNS = [
  { key: 'stockCode', label: '标的' },
  { key: 'stockName', label: '名称' },
  { key: 'board', label: '板块' },
  { key: 'lastPrice', label: '最新价' },
  { key: 'changePct', label: '涨跌幅' },
  { key: 'returnPct', label: '区间收益' },
  { key: 'bestStrategy', label: '最优策略' },
  { key: 'strategyCount', label: '策略数' },
  { key: 'dataEnd', label: '数据截止' },
  { key: 'status', label: '状态' },
] as const

type ReviewSortKey = (typeof MAIN_COLUMNS)[number]['key'] | `strategy:${string}`
type StockSource = 'manual' | 'select' | 'holdings' | 'watchlist'

/** 排序状态存 localStorage，刷新后沿用，与持仓表格一致。 */
const REVIEW_SORT_STORAGE_KEY = 'panwatch_review_sort'
const REVIEW_SORT_KEYS: readonly ReviewSortKey[] = [
  ...MAIN_COLUMNS.map((column) => column.key),
  ...STRATEGIES.map((strategy): ReviewSortKey => `strategy:${strategy.code}`),
]
/** 文本列默认升序，数值列默认降序（先看最大），与持仓模块一致。 */
const REVIEW_ASC_SORT_KEYS = new Set<string>([
  'stockCode', 'stockName', 'board', 'bestStrategy', 'status',
])
const REVIEW_DEFAULT_SORT: RowSort = { key: 'returnPct', dir: 'desc' }
/** 列过滤类型：文本多选 / 数值区间 / 日期范围。 */
const reviewFilterKind = (key: ReviewSortKey): ColumnFilterKind => {
  if (REVIEW_ASC_SORT_KEYS.has(key)) return 'text'
  if (key === 'dataEnd') return 'date'
  return 'number'
}
/** 数值列统计摘要的取数范围与小数位。 */
const REVIEW_NUMERIC_KEYS: readonly string[] = [
  'lastPrice', 'changePct', 'returnPct', 'strategyCount',
  ...STRATEGIES.map((strategy) => `strategy:${strategy.code}`),
]
const REVIEW_DECIMALS: Record<string, number> = { strategyCount: 0 }
/** 排序与过滤共用的取值口径：板块取中文标签，策略列取 strategyReturns。 */
const reviewValueOf = (row: SummaryRow, key: string): unknown => {
  if (key.startsWith('strategy:')) {
    const value = row.strategyReturns[key.slice('strategy:'.length)]
    return value == null ? null : value
  }
  switch (key) {
    case 'stockCode': return row.stockCode
    case 'stockName': return row.stockName
    case 'board': return row.board ? (BOARD_LABELS[row.board] ?? row.board) : ''
    case 'lastPrice': return row.lastPrice
    case 'changePct': return row.changePct
    case 'returnPct': return row.strategyReturnPct
    case 'bestStrategy': return row.bestStrategy
    case 'strategyCount': return row.strategyCount
    case 'dataEnd': return row.dataEnd
    case 'status': return row.status
    default: return null
  }
}

const STOCK_SOURCE_MODES: Array<{ key: StockSource; label: string }> = [
  { key: 'manual', label: '输入代码' },
  { key: 'select', label: '下拉多选' },
  { key: 'holdings', label: '持仓股票' },
  { key: 'watchlist', label: '关注股票' },
]

const ACTIVE_COMPUTE_STATES = new Set(['queued', 'running'])

const parseStockKeys = (text: string): string[] =>
  Array.from(new Set(
    text
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  ))

/** 把持仓/自选的市场与代码转换为复盘接口使用的 stockKey；非 A 股不参与本地日线上传。 */
const stockKeyFromSymbol = (symbol: string, market?: string): string => {
  const raw = symbol.trim().toLowerCase()
  const prefixed = /^(sh|sz|bj)\d{6}$/.exec(raw)
  if (prefixed) return prefixed[0]
  if (market && !['cn', 'cn_a', 'a', 'sh', 'sz', 'bj'].includes(market.toLowerCase())) return ''
  const digits = raw.replace(/\D/g, '').slice(-6)
  return digits.length === 6 ? digits : ''
}

/** 合并本地组件状态：旧版 agent 不带进度字段时保留上一次值，进度条不会闪一下就消失。 */
const mergeAgentStatus = (previous: AgentStatus | null, next: AgentStatus): AgentStatus => ({
  ...next,
  mode: next.mode ?? previous?.mode,
  progressText: next.progressText || previous?.progressText || '等待本地组件上报进度（如持续显示，请更新并重启同步组件）',
  progressPercent: next.progressPercent ?? previous?.progressPercent ?? 0,
  staleKeys: next.staleKeys ?? previous?.staleKeys,
  missingPeriods: next.missingPeriods ?? previous?.missingPeriods,
  failedKeys: next.failedKeys ?? previous?.failedKeys,
  stockKeys: next.stockKeys ?? previous?.stockKeys,
  uploadedStockKeys: next.uploadedStockKeys ?? previous?.uploadedStockKeys,
})

const pct = (value: number | undefined | null) =>
  value == null ? '--' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`

const MY_TRADE_DATES = [
  '25-12-11',
  '26-01-20',
  '26-03-17',
  '26-04-28',
  '26-05-19',
  '26-06-15',
  '26-08-10',
  '26-09-09',
  '26-12-10',
]

const MY_TRADE_VALUES = [-13.3, -5.5, 12.3, 25.1, 34.04, 38.0, 18.4, -0.5, 12.8]

const MY_TRADE_TICKS = [38, 25.1, 12.3, -0.5, -13.3]

const MY_TRADE_MARKERS: CurveMarker[] = [
  { date: '26-03-17', direction: 'buy' },
  { date: '26-04-28', direction: 'sell' },
  { date: '26-05-19', direction: 'buy' },
  { date: '26-09-09', direction: 'sell' },
]

function SampleTag() {
  return (
    <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300">
      示例数据
    </Badge>
  )
}

function DetailLoading({ title, hint }: { title: string; hint: string }) {
  return (
    <section className="rounded-xl border border-primary/20 bg-gradient-to-b from-primary/[0.06] to-card/95 p-6 text-center shadow-[0_1px_0_hsl(var(--border)/0.4)]">
      <div className="mx-auto flex h-10 w-10 items-center justify-center">
        <span className="h-7 w-7 animate-spin rounded-full border-2 border-primary/20 border-t-primary" />
      </div>
      <p className="mt-3 text-sm font-semibold text-foreground">{title}</p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{hint}</p>
      <div className="mx-auto mt-5 w-3/4 space-y-2">
        <div className="h-2 animate-pulse rounded-full bg-accent/70" />
        <div className="h-2 w-2/3 animate-pulse rounded-full bg-accent/50" />
      </div>
    </section>
  )
}

function MiniStat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-border/30 bg-accent/25 p-2.5">
      <p className="text-[10px] text-muted-foreground">{label}</p>
      <p className="mt-0.5 font-mono text-sm font-bold">{value}</p>
      {sub && <p className="mt-0.5 text-[10px] text-muted-foreground">{sub}</p>}
    </div>
  )
}

function DetailCard({ title, subtitle, actions, children, className = '' }: {
  title: string
  subtitle?: string
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={`rounded-xl border border-border/60 bg-card/95 p-4 shadow-[0_1px_0_hsl(var(--border)/0.4)] ${className}`}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="h-3.5 w-1 rounded-full bg-primary" />
        <h3 className="text-sm font-semibold tracking-tight">{title}</h3>
        {subtitle && <span className="text-xs text-muted-foreground">{subtitle}</span>}
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  )
}

function DetailStat({ label, value, sub, onClick, tone }: {
  label: string
  value: string
  sub?: ReactNode
  onClick?: () => void
  tone?: number | null
}) {
  const shell = `rounded-[10px] border border-border/40 bg-accent/25 p-3 text-center transition-colors ${onClick ? 'cursor-pointer hover:border-primary/40 hover:bg-primary/[0.06]' : ''}`
  const content = (
    <>
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className={`mt-1 font-mono text-2xl font-bold tracking-tight ${tone == null ? '' : marketSignTextClass(tone)}`}>{value}</p>
      {sub && <div className="mt-1 text-xs text-muted-foreground">{sub}</div>}
    </>
  )
  return onClick ? (
    <button type="button" onClick={onClick} className={shell}>
      {content}
    </button>
  ) : (
    <div className={shell}>{content}</div>
  )
}

interface CurveSeries {
  key: string
  values: number[]
  color: string
  width?: number
  dash?: string
}

interface CurveMarker {
  date: string
  direction: string
}

function ReviewCurve({ dates, series, markers = [], height = 176, markerSeriesKey, yTicks = [] }: {
  dates: string[]
  series: CurveSeries[]
  markers?: CurveMarker[]
  height?: number
  markerSeriesKey?: string
  yTicks?: number[]
}) {
  const width = 760
  const padX = 42
  const padY = 14
  const values = series.flatMap((item) => item.values.filter((value) => Number.isFinite(value)))
  if (!values.length || dates.length === 0) {
    return <div className="flex h-40 items-center justify-center rounded border text-sm text-muted-foreground">暂无曲线数据</div>
  }
  const max = Math.max(...values, ...yTicks, 0.5)
  const min = Math.min(...values, ...yTicks, -0.5)
  const span = max - min || 1
  const xAt = (index: number) => padX + (dates.length > 1 ? (index / (dates.length - 1)) * (width - padX - 16) : 0)
  const yAt = (value: number) => padY + ((max - value) / span) * (height - padY * 2)
  const zeroY = yAt(0)
  const indices = Array.from(new Set([0, Math.floor((dates.length - 1) / 2), dates.length - 1]))
  const tickNodes = yTicks.map((tick) => (
    <text key={tick} x={2} y={yAt(tick) + 3} className="fill-muted-foreground text-[9px]">
      {`${tick > 0 ? '+' : ''}${tick.toFixed(1)}%`}
    </text>
  ))
  const dateIndex = new Map(dates.map((date, index) => [date, index] as const))
  const markerSeries = series.find((item) => item.key === markerSeriesKey) ?? series[0]

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-44 w-full" preserveAspectRatio="none" role="img" aria-label="收益率曲线">
      <line x1={padX} x2={width - 16} y1={zeroY} y2={zeroY} stroke="currentColor" strokeOpacity="0.3" strokeDasharray="4 4" />
      {tickNodes}
      {series.map((item) => (
        <polyline
          key={item.key}
          fill="none"
          stroke={item.color}
          strokeWidth={item.width ?? 1.5}
          strokeDasharray={item.dash}
          vectorEffect="non-scaling-stroke"
          points={item.values.map((value, index) => `${xAt(index)},${yAt(value)}`).join(' ')}
        />
      ))}
      {markers.map((marker, index) => {
        const pointIndex = dateIndex.get(marker.date)
        if (pointIndex == null) return null
        const x = xAt(pointIndex)
        const y = yAt(markerSeries.values[pointIndex] ?? 0)
        const color = marker.direction === 'buy' ? 'hsl(var(--market-up))' : 'hsl(var(--market-down))'
        const points = marker.direction === 'buy'
          ? `${x},${y - 7} ${x - 5},${y + 2} ${x + 5},${y + 2}`
          : `${x},${y + 7} ${x - 5},${y - 2} ${x + 5},${y - 2}`
        return <polygon key={`${marker.date}-${index}`} points={points} fill={color} />
      })}
      {indices.map((index) => (
        <text key={index} x={xAt(index)} y={height - 2} textAnchor={index === 0 ? 'start' : index === dates.length - 1 ? 'end' : 'middle'} className="fill-muted-foreground text-[10px]">
          {dates[index]}
        </text>
      ))}
    </svg>
  )
}

function StrategyGuideArt({ panel }: { panel: string }) {
  const stroke = 'hsl(var(--primary))'
  const alt = 'hsl(var(--muted-foreground))'
  const paths = panel === 'boll'
    ? <><path d="M12 44 C45 28 70 40 95 32 C125 22 150 42 188 36" fill="none" stroke={alt} /><path d="M12 68 C45 52 70 64 95 56 C125 46 150 66 188 60" fill="none" stroke={stroke} /><path d="M12 88 C45 72 70 84 95 76 C125 66 150 86 188 80" fill="none" stroke={alt} /></>
    : panel === 'macd'
      ? <><line x1="12" y1="62" x2="188" y2="62" stroke={alt} strokeOpacity="0.4" /><path d="M12 76 C40 82 60 42 88 48 C120 55 148 26 188 34" fill="none" stroke={stroke} /><path d="M12 82 C42 86 62 54 90 56 C120 58 150 38 188 42" fill="none" stroke={alt} /></>
      : panel === 'kdj'
        ? <><path d="M12 66 C32 34 48 80 68 52 C88 26 104 74 122 44 C142 16 160 66 188 34" fill="none" stroke={stroke} /><path d="M12 70 C34 44 50 78 70 58 C90 40 106 72 124 52 C144 32 162 62 188 42" fill="none" stroke={alt} /></>
        : <><path d="M12 74 C40 70 54 60 76 57 C100 54 116 52 136 46 C156 40 170 32 188 28" fill="none" stroke={alt} /><path d="M12 82 C36 78 48 46 70 44 C94 42 108 76 130 66 C150 57 166 34 188 30" fill="none" stroke={stroke} /></>
  return (
    <svg viewBox="0 0 200 110" className="h-24 w-48 shrink-0" role="img" aria-label="策略示意图">
      <line x1="12" y1="98" x2="188" y2="98" stroke={alt} strokeOpacity="0.4" />
      {paths}
    </svg>
  )
}

export default function Review() {
  const [markets, setMarkets] = useState<string[]>(MARKETS.map((item) => item.key))
  const [stockType, setStockType] = useState<string>('all')
  const [board, setBoard] = useState<string>('all')
  const [ownership, setOwnership] = useState<OwnershipFilter>('watchlist')
  const [strategyCollapsed, setStrategyCollapsed] = useState(false)
  const [reviewSort, setReviewSort] = useState<RowSort>(() =>
    loadSort(REVIEW_SORT_STORAGE_KEY, REVIEW_SORT_KEYS) ?? REVIEW_DEFAULT_SORT,
  )
  const [columnFilters, setColumnFilters] = useState<ArchiveFilters>({})
  const [rows, setRows] = useState<SummaryRow[]>([])
  const [rowsLoading, setRowsLoading] = useState(true)
  const loadSeqRef = useRef(0)
  const [activeStock, setActiveStock] = useState<SummaryRow | null>(null)
  const [stockDetail, setStockDetail] = useState<StockDetailPayload | null>(null)
  const [stockDetailLoading, setStockDetailLoading] = useState(false)
  const [stockBestCurve, setStockBestCurve] = useState<CurvePoint[]>([])
  const [stockBestTrades, setStockBestTrades] = useState<TradeItem[]>([])
  const [selectorOpen, setSelectorOpen] = useState(false)
  const [strategyTarget, setStrategyTarget] = useState<StrategyTarget | null>(null)
  const [strategyDetail, setStrategyDetail] = useState<StrategyDetail | null>(null)
  const [strategyDetailLoading, setStrategyDetailLoading] = useState(false)
  const [strategyTrades, setStrategyTrades] = useState<TradeItem[]>([])
  const [scoreLog, setScoreLog] = useState<ScorePoint[]>([])
  const [hiddenSeries, setHiddenSeries] = useState<Record<string, boolean>>({})
  const [guideOpen, setGuideOpen] = useState(false)
  const [task, setTask] = useState<SyncTask | null>(null)
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null)
  const [agentHealth, setAgentHealth] = useState<AgentHealth | null>(null)
  const [agentPort, setAgentPort] = useState('27531')
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null)
  const [localData, setLocalData] = useState<LocalDataStatus | null>(null)
  const [syncOpen, setSyncOpen] = useState(false)
  const [message, setMessage] = useState('')
  const [action, setAction] = useState<'sync' | 'update' | 'upload' | null>(null)
  const [computeTaskId, setComputeTaskId] = useState('')
  const [computeStatus, setComputeStatus] = useState<ComputeStatus | null>(null)
  const computeLaunchRef = useRef('')
  const stockModeRef = useRef<StockSource>('manual')
  const [stockSource, setStockSource] = useState<StockSource>('manual')
  const [manualStockKeys, setManualStockKeys] = useState('')
  const [selectedStockKeys, setSelectedStockKeys] = useState<string[]>([])
  const [stockOptions, setStockOptions] = useState<StockOption[]>([])
  const [holdingOptions, setHoldingOptions] = useState<StockOption[]>([])
  const { toast } = useToast()

  const load = useCallback(async () => {
    const params = new URLSearchParams()
    markets.forEach((market) => params.append('markets', market))
    // 排序与列过滤都在前端完成，一次取满服务端上限 500 条，点击表头不再请求后台。
    params.set('limit', '500')
    if (ownership !== 'all') {
      const keys = ownership === 'holding'
        ? holdingOptions.map((option) => option.stockKey)
        : stockOptions.map((option) => option.stockKey)
      // 传占位符而不是省略参数，确保持仓列表尚未加载时不会误显示全部复盘数据。
      params.set('stockKeys', keys.length ? keys.join(',') : '__none__')
    }
    // 切换筛选时先清空表格并显示「载入数据中」，避免旧行停留造成误读；
    // 用递增序号丢弃过期响应，防止快速连点时旧请求覆盖新结果。
    const seq = loadSeqRef.current + 1
    loadSeqRef.current = seq
    setRowsLoading(true)
    setRows([])
    try {
      const payload = await fetchAPI<SummaryPayload>(`/review/summary?${params.toString()}`)
      if (seq !== loadSeqRef.current) return
      setRows(payload.items)
    } catch {
      if (seq !== loadSeqRef.current) return
      setRows([])
    } finally {
      if (seq === loadSeqRef.current) setRowsLoading(false)
    }
  }, [markets, ownership, holdingOptions, stockOptions])

  useEffect(() => {
    // 类型与板块虽然在前端过滤，但点击后同样重新拉取并展示载入中，体验与持股/关注一致。
    void load()
  }, [load, stockType, board])

  useEffect(() => {
    saveSort(REVIEW_SORT_STORAGE_KEY, reviewSort)
  }, [reviewSort])

  useEffect(() => {
    if (!activeStock) {
      setStockDetail(null)
      setStockBestCurve([])
      setStockBestTrades([])
      setSelectorOpen(false)
      setStrategyTarget(null)
      return
    }
    let cancelled = false
    setStockDetailLoading(true)
    setStockDetail(null)
    setStockBestCurve([])
    setStockBestTrades([])
    void (async () => {
      try {
        const result = await fetchAPI<StockDetailPayload>(`/review/stocks/${activeStock.stockKey}`)
        if (cancelled) return
        setStockDetail(result)
        const best = result.strategies.find((item) => item.isBest) ?? result.strategies[0]
        if (!best) return
        const bestQuery = `?stopMode=${encodeURIComponent(result.stopMode)}`
        const [bestDetail, bestTradeResult] = await Promise.all([
          fetchAPI<StrategyDetail>(`/review/stocks/${activeStock.stockKey}/strategies/${best.strategyCode}${bestQuery}`),
          fetchAPI<{ items: TradeItem[] }>(`/review/stocks/${activeStock.stockKey}/strategies/${best.strategyCode}/trades${bestQuery}`)
            .catch(() => ({ items: [] as TradeItem[] })),
        ])
        if (!cancelled) {
          setStockBestCurve(bestDetail.equityCurve)
          setStockBestTrades(bestTradeResult.items)
        }
      } catch {
        if (!cancelled) setStockDetail(null)
      } finally {
        if (!cancelled) setStockDetailLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [activeStock])

  useEffect(() => {
    if (!strategyTarget) {
      setStrategyDetail(null)
      setStrategyDetailLoading(false)
      setStrategyTrades([])
      setScoreLog([])
      return
    }
    let cancelled = false
    setStrategyDetailLoading(true)
    const query = `?stopMode=${encodeURIComponent(strategyTarget.stopMode)}`
    void Promise.all([
      fetchAPI<StrategyDetail>(
        `/review/stocks/${strategyTarget.stockKey}/strategies/${strategyTarget.strategyCode}${query}`,
      ),
      fetchAPI<{ items: TradeItem[] }>(
        `/review/stocks/${strategyTarget.stockKey}/strategies/${strategyTarget.strategyCode}/trades${query}`,
      ).catch(() => ({ items: [] as TradeItem[] })),
      fetchAPI<{ points: ScorePoint[] }>(
        `/review/stocks/${strategyTarget.stockKey}/strategies/${strategyTarget.strategyCode}/score-log`,
      ).catch(() => ({ points: [] as ScorePoint[] })),
    ]).then(([detailResult, tradesResult, scoreResult]) => {
      if (!cancelled) {
        setStrategyDetail(detailResult)
        setStrategyDetailLoading(false)
        setStrategyTrades(tradesResult.items)
        setScoreLog(scoreResult.points)
      }
    }).catch(() => {
      if (!cancelled) {
        setStrategyDetail(null)
        setStrategyDetailLoading(false)
        setStrategyTrades([])
        setScoreLog([])
      }
    })
    return () => { cancelled = true }
  }, [strategyTarget])

  useEffect(() => {
    if (!task) return
    const timer = window.setInterval(() => {
      void fetchAPI<SyncTask>(`/review/sync/tasks/${task.id}`)
        .then(setTask)
        .catch(() => undefined)
      void fetch(`http://127.0.0.1:${agentPort}/sync/${task.id}`)
        .then(async (response) => {
          if (response.status === 404) {
            setAgentStatus(null)
            return null
          }
          return response.ok ? ((await response.json()) as AgentStatus) : null
        })
        .then((payload) => payload && setAgentStatus((prev) => mergeAgentStatus(prev, payload)))
        .catch(() => undefined)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [task, agentPort])

  const toggleMarket = (key: string) => {
    setMarkets((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key],
    )
  }

  const applySort = (key: ReviewSortKey) => {
    // 三态循环：默认方向 → 反向 → 取消排序；纯前端排序，不请求后台。
    setReviewSort((prev) =>
      nextSort(prev, key, REVIEW_ASC_SORT_KEYS.has(key) ? 'asc' : 'desc'),
    )
  }

  const setColumnFilter = useCallback((key: string, next: ColumnFilter | undefined) => {
    setColumnFilters((prev) => mergeColumnFilter(prev, key, next))
  }, [])

  const openStockDetail = (row: SummaryRow) => {
    if (activeStock?.stockKey !== row.stockKey) setStrategyTarget(null)
    setActiveStock(row)
    setSelectorOpen(false)
    setHiddenSeries({})
    setGuideOpen(false)
  }

  const openStrategyFromRow = (row: SummaryRow, strategyCode: string) => {
    setActiveStock(row)
    setSelectorOpen(false)
    setStrategyTarget({
      stockKey: row.stockKey,
      strategyCode,
      stopMode: STRATEGY_META[strategyCode]?.defaultMode ?? 'normal',
    })
    setHiddenSeries({})
    setGuideOpen(false)
  }

  const openStrategy = (strategyCode: string, stopMode?: string) => {
    if (!activeStock) return
    const mode = stopMode ?? STRATEGY_META[strategyCode]?.defaultMode ?? 'normal'
    setSelectorOpen(false)
    setStrategyTarget({ stockKey: activeStock.stockKey, strategyCode, stopMode: mode })
    setHiddenSeries({})
    setGuideOpen(false)
  }

  const toggleSeries = (key: string) => {
    setHiddenSeries((current) => ({ ...current, [key]: !current[key] }))
  }

  const checkAgent = async (): Promise<boolean> => {
    try {
      const response = await fetch(`http://127.0.0.1:${agentPort}/health`)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      setAgentHealth((await response.json()) as AgentHealth)
      return true
    } catch {
      setAgentHealth(null)
      return false
    }
  }

  const ensureAgent = async (): Promise<boolean> => {
    const ready = await ensureAgentRunning({
      probe: checkAgent,
      launch: () => { window.location.href = AGENT_LAUNCH_URL },
    })
    if (ready) {
      setMessage('')
      try {
        const response = await fetch(`http://127.0.0.1:${agentPort}/data-status`)
        setLocalData(response.ok ? ((await response.json()) as LocalDataStatus) : null)
      } catch {
        setLocalData(null)
      }
    } else {
      setMessage('未能启动本地同步组件。浏览器如拦截外部程序请允许；或先运行本机 install.cmd 注册协议，再检查端口。')
    }
    return ready
  }

  const loadStatus = useCallback(async () => {
    void fetchAPI<ServerStatus>('/review/sync/status')
      .then(setServerStatus)
      .catch(() => setServerStatus(null))
    try {
      const response = await fetch(`http://127.0.0.1:${agentPort}/health`)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      setAgentHealth((await response.json()) as AgentHealth)
      const dataResponse = await fetch(`http://127.0.0.1:${agentPort}/data-status`)
      setLocalData(dataResponse.ok ? ((await dataResponse.json()) as LocalDataStatus) : null)
    } catch {
      setAgentHealth(null)
      setLocalData(null)
    }
  }, [agentPort])

  const loadStockOptions = useCallback(async (): Promise<{
    watchlist: StockOption[]
    holdings: StockOption[]
  }> => {
    try {
      const [stocks, positions] = await Promise.all([
        fetchAPI<Array<{ symbol: string; name: string; market: string }>>('/stocks'),
        fetchAPI<Array<{ stock_symbol?: string | null; stock_name?: string | null }>>('/positions')
          .catch(() => []),
      ])
      const marketBySymbol = new Map(
        stocks.map((stock) => [stock.symbol, stock.market] as const),
      )
      const watchlist = Array.from(new Map(
        stocks
          .map((stock) => ({
            code: stock.symbol,
            label: `${stock.symbol} ${stock.name}`.trim(),
            stockKey: stockKeyFromSymbol(stock.symbol, stock.market),
          }))
          .filter((option) => option.stockKey)
          .map((option) => [option.stockKey, option] as const),
      ).values())
      const holdings = Array.from(new Map(
        positions
          .map((position) => {
            const symbol = position.stock_symbol ?? ''
            const market = marketBySymbol.get(symbol) ?? 'CN'
            return {
              code: symbol,
              label: `${symbol} ${position.stock_name ?? ''}`.trim(),
              stockKey: stockKeyFromSymbol(symbol, market),
            }
          })
          .filter((option) => option.stockKey)
          .map((option) => [option.stockKey, option] as const),
      ).values())
      setStockOptions(watchlist)
      setHoldingOptions(holdings)
      return { watchlist, holdings }
    } catch {
      setStockOptions([])
      setHoldingOptions([])
      return { watchlist: [], holdings: [] }
    }
  }, [])

  useEffect(() => {
    void loadStockOptions()
  }, [loadStockOptions])

  const openSync = () => {
    setSyncOpen(true)
    void loadStatus()
    void loadStockOptions()
    void ensureAgent()
  }

  const recheck = () => {
    void loadStatus()
    void loadStockOptions()
    void ensureAgent()
  }

  const runLocalAction = async (kind: 'sync' | 'update' | 'upload') => {
    if (action) return
    const config = LOCAL_ACTIONS[kind]
    const uploadKeys = kind === 'upload'
      ? (stockSource === 'manual' ? parseStockKeys(manualStockKeys) : selectedStockKeys)
      : []
    setAction(kind)
    setComputeTaskId('')
    setComputeStatus(null)
    computeLaunchRef.current = ''
    // 点击后立即给出 0% 的本地状态，进度条无需等待后端响应即可显示。
    setAgentStatus({
      mode: kind,
      state: 'checking',
      detail: uploadKeys.length ? `${config.created} 指定 ${uploadKeys.length} 只标的` : config.created,
      progressText: '准备中：正在启动本地组件',
      progressPercent: 0,
    })
    try {
      const agentReady = await ensureAgent()
      if (!agentReady) {
        setTask(null)
        setAgentStatus((prev) => ({ ...prev, state: 'failed', detail: '本地组件未启动', progressText: '启动失败' }))
        toast('未能启动本地同步组件，请检查组件窗口或协议注册', 'error')
        return
      }
      const created = await fetchAPI<SyncTask>(
        `/review/sync/tasks?trigger=${config.trigger}`,
        { method: 'POST' },
      )
      setTask(created)
      setMessage(config.created)
      if (created.ticket) {
        const query = new URLSearchParams({ ticket: created.ticket, taskId: created.id })
        if (uploadKeys.length) query.set('stockKeys', uploadKeys.join(','))
        const response = await fetch(
          `http://127.0.0.1:${agentPort}${config.endpoint}?${query.toString()}`,
          { method: 'POST' },
        )
        if (!response.ok) {
          const detail = await response.text().catch(() => '')
          const errorText = `${config.rejected}：HTTP ${response.status}${detail ? ` ${detail.slice(0, 120)}` : ''}`
          setMessage(errorText)
          setAgentStatus((prev) => ({ ...prev, state: 'failed', detail: errorText, progressText: '请求被拒绝' }))
          toast(errorText, 'error')
        } else {
          const started = (await response.json()) as AgentStatus
          setAgentStatus((prev) => mergeAgentStatus(prev, started))
          if (uploadKeys.length && !(started.stockKeys?.length)) {
            const warning = '本地组件版本过旧，未接收选股参数；请重新下载并重启同步组件，否则本次会上传全部日线。'
            setMessage(warning)
            toast(warning, 'error')
          } else {
            setMessage(config.started)
            toast(config.toast, 'success')
          }
        }
      }
      void load()
      void loadStatus()
    } catch (error) {
      const detail = error instanceof Error ? error.message : '未知错误'
      setTask(null)
      setAgentStatus((prev) => ({ ...prev, state: 'failed', detail: detail, progressText: '任务失败' }))
      setMessage(`创建任务失败：${detail}`)
      toast(`创建任务失败：${detail}`, 'error')
    } finally {
      setAction(null)
    }
  }

  const startCompute = useCallback(async (keys: string[], sourceTaskId: string) => {
    if (!keys.length || computeLaunchRef.current === sourceTaskId) return
    computeLaunchRef.current = sourceTaskId
    try {
      const params = new URLSearchParams()
      keys.forEach((key) => params.append('stockKeys', key))
      const created = await fetchAPI<ComputeStatus>(
        `/review/compute/start?${params.toString()}`,
        { method: 'POST' },
      )
      setComputeTaskId(created.taskId)
      setComputeStatus(created)
      toast(`已启动逐股计算：${created.total} 只`, 'success')
    } catch (error) {
      const detail = error instanceof Error ? error.message : '未知错误'
      setComputeStatus({
        taskId: '',
        state: 'failed',
        detail: `启动计算失败：${detail}`,
        total: keys.length,
        done: 0,
        currentStock: '',
        progressPercent: 0,
        stockKeys: keys,
        doneStocks: [],
        failedStocks: keys,
      })
      toast(`启动计算失败：${detail}`, 'error')
    }
  }, [toast])

  // 上传结束后统一启动服务端逐股计算；本地任务只负责落数据，不再同步重算阻塞服务端。
  useEffect(() => {
    if (!task || !agentStatus) return
    if (!['done', 'partial'].includes(agentStatus.state)) return
    const keys = agentStatus.uploadedStockKeys ?? []
    if (!keys.length || computeLaunchRef.current === task.id) return
    void startCompute(keys, task.id)
  }, [task, agentStatus, startCompute])

  useEffect(() => {
    if (!computeTaskId) return
    let stopped = false
    const poll = async () => {
      try {
        const status = await fetchAPI<ComputeStatus>(`/review/compute/status/${computeTaskId}`)
        if (stopped) return
        setComputeStatus(status)
        if (!ACTIVE_COMPUTE_STATES.has(status.state)) stopped = true
      } catch {
        if (stopped) return
        setComputeStatus((prev) => prev && ({
          ...prev,
          detail: '计算进度查询失败，仍将继续轮询',
        }))
      }
    }
    void poll()
    const timer = window.setInterval(() => { if (!stopped) void poll() }, 1000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [computeTaskId])

  const downloadAgent = async () => {
    const token = getToken()
    if (!token) {
      setMessage('请先登录后再下载同步组件')
      return
    }
    try {
      const serverUrl = window.location.origin + withBase('/').replace(/\/$/, '')
      const response = await fetch(withBase('/api/review/agent/package'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ serverUrl, authToken: token }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = 'panwatch-review-agent.zip'
      anchor.click()
      URL.revokeObjectURL(url)
      setMessage('同步组件安装包已下载：在客户端机器解压，先运行 install.cmd，再运行 start_agent.cmd')
    } catch (error) {
      const detail = error instanceof Error ? error.message : '未知错误'
      setMessage(`同步组件下载失败：${detail}。请确认已登录。`)
    }
  }

  const strategyCodes = useMemo(() => STRATEGIES.map((item) => item.code), [])
  const reviewOptions = useMemo(() => {
    const options = new Map<string, StockOption>()
    rows.forEach((row) => options.set(row.stockKey, {
      code: row.stockCode,
      label: `${row.stockCode} ${row.stockName || row.stockKey}`.trim(),
      stockKey: row.stockKey,
    }))
    stockOptions.forEach((option) => options.set(option.stockKey, option))
    return Array.from(options.values()).sort((left, right) => left.stockKey.localeCompare(right.stockKey))
  }, [rows, stockOptions])
  const sourceOptions = useMemo(
    () => stockSource === 'select'
      ? reviewOptions
      : stockSource === 'holdings' ? holdingOptions : stockOptions,
    [stockSource, reviewOptions, holdingOptions, stockOptions],
  )
  const activeStockKeys = useMemo(
    () => stockSource === 'manual' ? parseStockKeys(manualStockKeys) : selectedStockKeys,
    [stockSource, manualStockKeys, selectedStockKeys],
  )
  const toggleSelectedStock = (stockKey: string) => {
    setSelectedStockKeys((current) =>
      current.includes(stockKey)
        ? current.filter((key) => key !== stockKey)
        : [...current, stockKey],
    )
  }
  const holdingStockKeys = useMemo(
    () => new Set(holdingOptions.map((option) => option.stockKey)),
    [holdingOptions],
  )
  const watchStockKeys = useMemo(
    () => new Set(stockOptions.map((option) => option.stockKey)),
    [stockOptions],
  )
  /** 文本列的过滤候选值，直接取单元格显示口径。 */
  const reviewColumnOptions = useMemo(() => {
    const options: Record<string, string[]> = {}
    for (const column of MAIN_COLUMNS) {
      if (reviewFilterKind(column.key) !== 'text') continue
      options[column.key] = rows
        .map((row) => String(reviewValueOf(row, column.key) ?? ''))
        .filter(Boolean)
    }
    return options
  }, [rows])

  /** 数值列统计摘要：用于过滤浮层的建议值和中位数提示。 */
  const reviewStats = useMemo(
    () => computeColumnStatsMap(rows, columnFilters, REVIEW_NUMERIC_KEYS, reviewValueOf),
    [rows, columnFilters],
  )

  const filteredRows = useMemo(() => {
    const byColumn = filterRows(rows, columnFilters, reviewValueOf)
      .filter((row) => stockType === 'all' || row.stockType === stockType)
      .filter((row) => {
        if (board === 'all' || row.board == null) return true
        return row.board === board || (board === 'other' && ['bj', 'other'].includes(row.board))
      })
      .filter((row) => {
        if (ownership === 'all') return true
        return ownership === 'holding'
          ? holdingStockKeys.has(row.stockKey)
          : watchStockKeys.has(row.stockKey)
      })
    return sortRowsBy(byColumn, reviewSort, reviewValueOf)
  }, [rows, columnFilters, stockType, board, ownership, holdingStockKeys, watchStockKeys, reviewSort])
  const visibleRows = filteredRows.slice(0, 100)
  const stockRanked = stockDetail?.strategies ?? []
  const stockBest = stockRanked.find((item) => item.isBest) ?? stockRanked[0]
  const stockCurveDates = stockBestCurve.map((point) => point.tradeDate)
  const curve = strategyDetail?.equityCurve ?? []
  const curveDates = curve.map((point) => point.tradeDate)
  const strategyCode = strategyTarget?.strategyCode ?? ''
  const strategyMeta = STRATEGY_META[strategyCode]
  const computeInProgress =
    computeStatus !== null && ACTIVE_COMPUTE_STATES.has(computeStatus.state)
  const syncInProgress =
    action !== null
    || computeInProgress
    || (agentStatus !== null && ACTIVE_AGENT_STATES.has(agentStatus.state))

  /** 表头单元格：点击切换三态排序 + 右侧列过滤按钮，样式与持仓表格一致。 */
  const renderHeaderTh = (key: ReviewSortKey, label: string, align: 'left' | 'right' = 'left') => {
    const active = reviewSort?.key === key
    const alignCls = align === 'right' ? 'text-right' : 'text-left'
    const kind = reviewFilterKind(key)
    return (
      <th key={key} className={`whitespace-nowrap ${alignCls} px-3 py-2 font-medium`}>
        <div className="inline-flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => applySort(key)}
            className={`inline-flex items-center gap-0.5 select-none transition-colors hover:text-foreground ${active ? 'text-foreground' : ''}`}
            aria-sort={active ? (reviewSort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            title="点击切换排序：默认方向 → 反向 → 取消"
          >
            <span>{label}</span>
            <span className={`text-[9px] leading-none ${active ? '' : 'opacity-30'}`}>
              {active ? (reviewSort!.dir === 'asc' ? '▲' : '▼') : '⇅'}
            </span>
          </button>
          <ColumnFilterButton
            columnKey={key}
            label={label}
            kind={kind}
            filter={columnFilters[key]}
            onChange={(next) => setColumnFilter(key, next)}
            options={kind === 'text' ? reviewColumnOptions[key] : undefined}
            stats={kind === 'number' ? reviewStats[key] ?? null : null}
            decimals={REVIEW_DECIMALS[key] ?? 2}
          />
        </div>
      </th>
    )
  }

  return (
    <div className="relative flex h-full flex-col gap-4 p-4">
      {rowsLoading && (
        // 绝对定位在页面内容区内，覆盖复盘页整块区域但不遮挡顶部导航；
        // 遮罩拦截点击，避免载入期间误操作筛选或打开详情。
        <div
          role="status"
          aria-live="polite"
          className="absolute inset-0 z-40 flex items-center justify-center rounded-lg bg-background/75 backdrop-blur-[2px]"
        >
          <div className="flex flex-col items-center gap-3 rounded-xl border bg-card px-6 py-5 shadow-sm">
            <span className="h-7 w-7 animate-spin rounded-full border-2 border-primary/20 border-t-primary" />
            <p className="text-sm font-medium text-foreground">载入数据中…</p>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-xl font-semibold">指标复盘</h1>
        {MARKETS.map((market) => (
          <Button
            key={market.key}
            variant={markets.includes(market.key) ? 'default' : 'outline'}
            size="sm"
            onClick={() => toggleMarket(market.key)}
          >
            {market.label}
          </Button>
        ))}
        <Button size="sm" onClick={openSync}>
          数据同步
        </Button>
        <Button size="sm" variant="outline" onClick={() => void downloadAgent()}>
          下载同步组件
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setStrategyCollapsed((value) => !value)}
        >
          {strategyCollapsed ? '展开策略列' : '折叠策略列'}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">类型</span>
        {STOCK_TYPES.map((type) => (
          <Button
            key={type.key}
            size="sm"
            variant={stockType === type.key ? 'default' : 'outline'}
            onClick={() => {
              setStockType(type.key)
              if (type.key === 'index') setBoard('all')
            }}
          >
            {type.label}
          </Button>
        ))}
        <span className="ml-2 text-muted-foreground">板块</span>
        {BOARDS.map((item) => (
          <Button
            key={item.key}
            size="sm"
            variant={board === item.key ? 'default' : 'outline'}
            disabled={stockType === 'index'}
            onClick={() => setBoard(item.key)}
          >
            {item.label}
          </Button>
        ))}
        <span className="ml-2 text-muted-foreground">持股/关注</span>
        {OWNERSHIP_FILTERS.map((item) => (
          <Button
            key={item.key}
            size="sm"
            variant={ownership === item.key ? 'default' : 'outline'}
            onClick={() => setOwnership(item.key)}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {message && <p className="text-sm text-muted-foreground">{message}</p>}

      {countActiveFilters(columnFilters) > 0 && (
        <div className="flex items-center gap-2">
          <FilterSummary
            shown={filteredRows.length}
            total={rows.length}
            activeCount={countActiveFilters(columnFilters)}
            onClear={() => setColumnFilters({})}
          />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto scrollbar rounded border">
        <table className="w-full min-w-max border-collapse text-sm">
          <thead className="sticky top-0 bg-muted">
            <tr>
              {MAIN_COLUMNS.map((column) => renderHeaderTh(column.key, column.label))}
              {!strategyCollapsed && STRATEGIES.map((strategy) =>
                renderHeaderTh(`strategy:${strategy.code}`, strategy.label, 'right'),
              )}
            </tr>
          </thead>
          <tbody>
            {rowsLoading ? null : visibleRows.length === 0 ? (
              <tr>
                <td
                  colSpan={MAIN_COLUMNS.length + (strategyCollapsed ? 0 : STRATEGIES.length)}
                  className="px-3 py-16 text-center text-muted-foreground"
                >
                  暂无数据
                </td>
              </tr>
            ) : visibleRows.map((row) => (
              <tr key={row.stockKey} className="border-t">
                <td className="sticky left-0 bg-background px-3 py-2 font-medium">
                  <button
                    type="button"
                    className="hover:text-primary hover:underline"
                    onClick={() => openStockDetail(row)}
                  >
                    {row.stockCode}
                  </button>
                  {row.stockType === 'index' && <Badge className="ml-1">指数</Badge>}
                </td>
                <td className="px-3 py-2">
                  <button
                    type="button"
                    className="hover:text-primary hover:underline"
                    onClick={() => openStockDetail(row)}
                  >
                    {row.stockName || '--'}
                  </button>
                </td>
                <td className="px-3 py-2">{row.board ? BOARD_LABELS[row.board] ?? row.board : '--'}</td>
                <td className="px-3 py-2">{row.lastPrice || '--'}</td>
                <td className={`px-3 py-2 ${marketSignTextClass(row.changePct)}`}>{pct(row.changePct)}</td>
                <td className={`px-3 py-2 ${marketSignTextClass(row.strategyReturnPct)}`}>
                  {pct(row.strategyReturnPct)}
                </td>
                <td className="px-3 py-2">{row.bestStrategy}</td>
                <td className="px-3 py-2">{row.strategyCount}</td>
                <td className="px-3 py-2">{row.dataEnd}</td>
                <td className="px-3 py-2">{row.status}</td>
                {!strategyCollapsed && strategyCodes.map((code) => (
                  <td key={code} className="px-3 py-2 text-right">
                    <button
                      type="button"
                      className={`hover:underline ${marketSignTextClass(row.strategyReturns[code] ?? 0)}`}
                      onClick={() => openStrategyFromRow(row, code)}
                    >
                      {pct(row.strategyReturns[code])}
                    </button>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={syncOpen} onOpenChange={setSyncOpen}>
        <DialogContent className="max-h-[85vh] overflow-auto scrollbar sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>数据同步</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded border p-3">
                <p className="font-medium">服务端数据状态</p>
                <p>日线截止：{serverStatus?.dailyEnd || '未知'}</p>
                <p>财务报告期：{serverStatus?.financialPeriod || '未知'}</p>
                <p>已汇总标的：{serverStatus?.stockCount ?? '--'} · 非 fresh：{serverStatus?.staleCount ?? '--'}</p>
                <p className="text-muted-foreground">最近批次：{serverStatus?.lastBatchAt || '无'}</p>
              </div>
              <div className="rounded border p-3">
                <p className="font-medium">本地数据状态</p>
                <p>组件：{agentHealth ? '已连接' : '未连接'}</p>
                <p>日线基线：{localData?.dailyEnd || '未知'}</p>
                <p>本地财务期：{localData?.financialPeriod || '未知'}</p>
                <p>服务端可下载期：{localData?.serverFinancialPeriod || '未知'}</p>
                <p className="text-muted-foreground">
                  待下载报告期：{localData?.missingPeriods.length
                    ? `${localData.missingPeriods.slice(0, 5).join('、')}${localData.missingPeriods.length > 5 ? ` 等 ${localData.missingPeriods.length} 期` : ''}`
                    : '无'}
                </p>
              </div>
            </div>
            {message && (
              <p className="rounded border bg-muted/40 px-3 py-2 text-muted-foreground">
                {message}
              </p>
            )}
            <div className="rounded border p-3">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="font-medium">测试选股</span>
                {STOCK_SOURCE_MODES.map((mode) => (
                  <Button
                    key={mode.key}
                    size="sm"
                    variant={stockSource === mode.key ? 'default' : 'outline'}
                    onClick={() => {
                      stockModeRef.current = mode.key
                      setStockSource(mode.key)
                      if (mode.key === 'holdings' || mode.key === 'watchlist') {
                        // 持仓/关注是范围选择，点击即全选；重新拉取确保用的是最新列表。
                        const cached = mode.key === 'holdings' ? holdingOptions : stockOptions
                        setSelectedStockKeys(cached.map((option) => option.stockKey))
                        void loadStockOptions().then(({ watchlist, holdings }) => {
                          if (stockModeRef.current !== mode.key) return
                          const options = mode.key === 'holdings' ? holdings : watchlist
                          setSelectedStockKeys(options.map((option) => option.stockKey))
                        })
                      } else {
                        setSelectedStockKeys([])
                      }
                    }}
                  >
                    {mode.label}
                  </Button>
                ))}
                <span className="ml-auto text-muted-foreground">已选 {activeStockKeys.length} 只</span>
              </div>
              {stockSource === 'manual' ? (
                <input
                  className="w-full rounded border bg-background px-2 py-1"
                  value={manualStockKeys}
                  onChange={(event) => setManualStockKeys(event.target.value)}
                  placeholder="600000,000001,sh600519"
                />
              ) : stockSource === 'select' ? (
                <Dialog>
                  <DialogTrigger asChild>
                    <Button size="sm" variant="outline">
                      选择股票（已选 {selectedStockKeys.length}）
                    </Button>
                  </DialogTrigger>
                  <DialogContent className="max-h-[70vh] overflow-auto scrollbar sm:max-w-lg">
                    <DialogHeader>
                      <DialogTitle>从复盘列表多选股票</DialogTitle>
                    </DialogHeader>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {sourceOptions.map((option) => (
                        <Button
                          key={option.stockKey}
                          size="sm"
                          variant={selectedStockKeys.includes(option.stockKey) ? 'default' : 'outline'}
                          onClick={() => toggleSelectedStock(option.stockKey)}
                        >
                          {option.label}
                        </Button>
                      ))}
                    </div>
                    {sourceOptions.length === 0 && (
                      <p className="text-sm text-muted-foreground">暂无可选股票。</p>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setSelectedStockKeys([])}
                    >
                      清空选择
                    </Button>
                  </DialogContent>
                </Dialog>
              ) : (
                <div className="flex flex-wrap items-center gap-2 rounded border bg-muted/30 px-3 py-2">
                  <span>
                    已自动选中全部{stockSource === 'holdings' ? '持仓' : '关注'}股票，共 {selectedStockKeys.length} 只
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setSelectedStockKeys([])}
                  >
                    清空选择
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void loadStockOptions().then(({ watchlist, holdings }) => {
                      const options = stockSource === 'holdings' ? holdings : watchlist
                      setSelectedStockKeys(options.map((option) => option.stockKey))
                    })}
                  >
                    重新全选
                  </Button>
                </div>
              )}
              {stockSource === 'holdings' && holdingOptions.length === 0 && (
                <p className="mt-1 text-xs text-muted-foreground">未读到持仓，或持仓股票不在 A 股本地日线范围。</p>
              )}
              {stockSource === 'watchlist' && stockOptions.length === 0 && (
                <p className="mt-1 text-xs text-muted-foreground">未读到关注股票，请先在持仓页添加自选。</p>
              )}
              {!!activeStockKeys.length && (
                <p className="mt-1 text-xs text-muted-foreground">
                  预览：{activeStockKeys.slice(0, 12).join('、')}{activeStockKeys.length > 12 ? ` 等 ${activeStockKeys.length} 只` : ''}
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                选股只作用于「同步本地数据」；不选则上传全部本地日线。财务包仍整体上传。
              </p>
            </div>
            <p>服务端任务：{task?.state ?? '未创建'} · {task?.detail || ''}</p>
            {agentStatus && (
              <div className="rounded border p-3">
                <p>
                  本地状态：{agentStatus.mode ? `[${agentStatus.mode}] ` : ''}
                  {agentStatus.state} · {agentStatus.detail}
                </p>
                <p className="text-muted-foreground">
                  {agentStatus.progressText || '等待本地组件上报进度（如持续显示，请更新并重启同步组件）'}
                </p>
                <div className="mt-2 h-2 w-full overflow-hidden rounded bg-muted">
                  <div
                    className="h-full bg-primary transition-all"
                    style={{ width: `${agentStatus.progressPercent ?? 0}%` }}
                  />
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  上传进度 {agentStatus.progressPercent ?? 0}%
                </p>
                {!!agentStatus.staleKeys?.length && <p>滞后日线：{agentStatus.staleKeys.join('、')}</p>}
                {!!agentStatus.missingPeriods?.length && <p>缺失财报：{agentStatus.missingPeriods.join('、')}</p>}
                {!!agentStatus.failedKeys?.length && <p>失败标的：{agentStatus.failedKeys.join('、')}</p>}
                {!!agentStatus.uploadedStockKeys?.length && (
                  <p className="text-muted-foreground">
                    本次上传标的：{agentStatus.uploadedStockKeys.slice(0, 10).join('、')}
                    {agentStatus.uploadedStockKeys.length > 10 ? ` 等 ${agentStatus.uploadedStockKeys.length} 只` : ''}
                  </p>
                )}
              </div>
            )}
            {computeStatus && (
              <div className="rounded border p-3">
                <p>
                  计算状态：{computeStatus.state} · {computeStatus.detail || '等待开始'}
                </p>
                <p className="text-muted-foreground">
                  进度：{computeStatus.done}/{computeStatus.total} · 当前：{computeStatus.currentStock || '--'}
                </p>
                <div className="mt-2 h-2 w-full overflow-hidden rounded bg-muted">
                  <div
                    className="h-full bg-primary transition-all"
                    style={{ width: `${computeStatus.progressPercent}%` }}
                  />
                </div>
                {!!computeStatus.failedStocks?.length && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    失败标的：{computeStatus.failedStocks.slice(0, 10).join('、')}
                    {computeStatus.failedStocks.length > 10 ? ` 等 ${computeStatus.failedStocks.length} 只` : ''}
                  </p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={syncInProgress}
                onClick={() => void runLocalAction('sync')}
              >
                {action === 'sync' ? '同步中…' : '立即同步'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={syncInProgress}
                onClick={() => void runLocalAction('update')}
              >
                {action === 'update' ? '更新中…' : '更新本地数据'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={syncInProgress}
                onClick={() => void runLocalAction('upload')}
              >
                {action === 'upload' ? '上传中…' : '同步本地数据'}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void loadStatus()}>刷新状态</Button>
              <Button size="sm" variant="outline" onClick={() => void downloadAgent()}>下载同步组件</Button>
            </div>
            <div className="flex items-center gap-2">
              <span>本地组件端口</span>
              <input
                className="w-24 rounded border bg-background px-2 py-1"
                value={agentPort}
                onChange={(event) => setAgentPort(event.target.value)}
              />
              <Button size="sm" variant="outline" onClick={recheck}>重新检测</Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => { window.location.href = AGENT_LAUNCH_URL }}
              >
                手动调起组件
              </Button>
            </div>
            <div className="rounded border p-3 text-xs text-muted-foreground">
              <p>当前没有定时自动同步；三个按钮都只在点击时创建任务。</p>
              <p>「立即同步」保留原流程：检查本地差异，必要时调用客户端下载，上传差异后自动启动逐股计算。</p>
              <p>「更新本地数据」只调用招商证券客户端更新本地日线/财务文件，不上传服务端。</p>
              <p>「同步本地数据」不调用客户端；可按上方选股只传指定日线与单股财务，gpcw 财务包整体上传。上传时不计算，完成后服务端一只一只计算并显示进度。</p>
              <p>部署步骤：① 在客户端机器下载压缩包并解压；② 双击 install.cmd；③ 双击 start_agent.cmd 保持窗口打开；④ 回到本页点「重新检测」。</p>
              <p>安装包已写入当前服务端地址与登录 token；自动点击默认关闭，下载时需在通达信对话框手工确认。</p>
              <p>若控制台出现 “CORS request did not succeed / status (null)”，通常是本地组件未启动或端口不一致，并非服务端 CORS。</p>
            </div>
            <p className="text-muted-foreground">
              自动点击默认关闭；需要自动下载时在客户端组件配置中显式开启。
            </p>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        modal={false}
        open={activeStock !== null}
        onOpenChange={(open) => {
          if (!open) {
            setActiveStock(null)
            setSelectorOpen(false)
            setStrategyTarget(null)
          }
        }}
      >
        <DialogContent
          className="!left-[calc(50%_-_min(46vw,680px)_-_0.75rem)] !top-1/2 !h-auto !max-h-[92vh] !w-[min(46vw,680px)] !max-w-none !translate-x-0 !-translate-y-1/2 overflow-y-auto scrollbar p-5 max-md:!left-[0.5rem] max-md:!top-[0.5rem] max-md:!w-[calc(100vw-1rem)] max-md:!translate-y-0"
          overlayClassName="!bg-transparent !pointer-events-none"
          style={{
            zIndex: 50,
            backgroundImage: 'linear-gradient(135deg, hsl(var(--primary) / 0.07), hsl(var(--success) / 0.03) 38%, hsl(var(--card)) 72%)',
          }}
        >
          <DialogHeader className="mb-4 pr-10">
            <div className="flex items-start justify-between gap-3">
              <div>
                <DialogTitle className="text-lg">
                  {activeStock?.stockName || activeStock?.stockCode}
                  <span className="ml-2 font-normal text-muted-foreground">{activeStock?.stockCode}</span>
                </DialogTitle>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="secondary">第一层 · 个股复盘</Badge>
                  <span>{activeStock?.board ? BOARD_LABELS[activeStock.board] ?? activeStock.board : '--'}</span>
                  <span>·</span>
                  <span>{stockDetail?.windowStart || '--'} 至 {stockDetail?.windowEnd || activeStock?.dataEnd || '--'}</span>
                  <span>·</span>
                  <span>等比前复权</span>
                </div>
              </div>
              <Button size="sm" variant="outline" disabled={!stockDetail} onClick={() => setSelectorOpen(true)}>
                选择策略
              </Button>
            </div>
          </DialogHeader>

          <div className="space-y-4 text-sm">
            {stockDetailLoading && (
              <DetailLoading
                title="正在拉取近一年复盘数据…"
                hint="首次打开需要汇总多个策略的收益曲线和交易记录，通常需要几秒。"
              />
            )}
            {!stockDetailLoading && !stockDetail && (
              <p className="text-muted-foreground">暂无策略结果或该标的复盘数据不存在。</p>
            )}
            {stockDetail && (
              <>
                <DetailCard title="收益率总览（近一年）" subtitle={`${stockDetail.windowStart || '--'} 至 ${stockDetail.windowEnd || '--'}`}>
                  <div className="grid gap-3 md:grid-cols-3">
                    <DetailStat
                      label="最优策略"
                      value={stockBest ? pct(stockBest.strategyReturnPct) : '--'}
                      sub={stockBest ? `${stockBest.displayName} · ${STOP_LABELS[stockDetail.stopMode]} · 查看 ›` : '--'}
                      onClick={stockBest ? () => openStrategy(stockBest.strategyCode) : undefined}
                      tone={stockBest?.strategyReturnPct ?? null}
                    />
                    <DetailStat
                      label={activeStock?.stockType === 'index' ? '期间点位' : '期间股价'}
                      value={stockBest ? pct(stockBest.stockReturnPct) : '--'}
                      sub={stockBest ? `最大回撤 ${pct(-Math.abs(stockBest.stockMaxDrawdownPct))}` : '--'}
                      tone={stockBest?.stockReturnPct ?? null}
                    />
                    <DetailStat
                      label="数据说明"
                      value={`${stockDetail.tradeDateCount} 个交易日`}
                      sub={`${stockRanked.length} 个策略 × 3 档止损`}
                    />
                  </div>
                </DetailCard>

                <DetailCard title="收益率曲线" subtitle="悬浮查看每日数值与持仓状态">
                  <div className="mb-2 flex flex-wrap items-center gap-3 text-xs">
                    <button type="button" className={hiddenSeries.stock ? 'text-muted-foreground line-through' : ''} onClick={() => toggleSeries('stock')}>
                      期间股价(%)
                    </button>
                    <button type="button" className={hiddenSeries.strategy ? 'text-muted-foreground line-through' : ''} onClick={() => toggleSeries('strategy')}>
                      最优策略(%)
                    </button>
                    <span className="text-muted-foreground">▲买入</span>
                    <span className="text-muted-foreground">▼卖出</span>
                  </div>
                  <ReviewCurve
                    dates={stockCurveDates}
                    markerSeriesKey="strategy"
                    markers={stockBestTrades.map((trade) => ({ date: trade.tradeDate, direction: trade.direction }))}
                    series={[
                      ...(hiddenSeries.stock ? [] : [{ key: 'stock', values: stockBestCurve.map((point) => point.stockPct), color: 'hsl(var(--muted-foreground))' }]),
                      ...(hiddenSeries.strategy ? [] : [{ key: 'strategy', values: stockBestCurve.map((point) => point.strategyPct), color: 'hsl(var(--primary))', width: 2 }]),
                    ]}
                  />
                </DetailCard>

                <DetailCard title="策略排行" subtitle="按近一年收益率排序" actions={<span className="text-xs text-muted-foreground">点击任意策略查看详情</span>}>
                  <div className="overflow-auto scrollbar rounded border">
                    <table className="w-full border-collapse text-xs">
                      <thead className="bg-muted/60">
                        <tr>
                          <th className="px-3 py-2 text-left">策略名称</th>
                          <th className="px-3 py-2 text-left">止损比例</th>
                          <th className="px-3 py-2 text-right">近一年收益率</th>
                          <th className="px-3 py-2 text-left">当前状态</th>
                          <th className="px-3 py-2 text-right">最大回撤</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stockRanked.map((item) => (
                          <tr
                            key={item.strategyCode}
                            className="cursor-pointer border-t hover:bg-accent/40"
                            onClick={() => openStrategy(item.strategyCode)}
                          >
                            <td className="px-3 py-2 font-medium">
                              {item.displayName}
                              {item.isBest && <Badge className="ml-2">最佳</Badge>}
                            </td>
                            <td className="px-3 py-2">{STOP_LABELS[STRATEGY_META[item.strategyCode]?.defaultMode ?? stockDetail.stopMode] ?? '--'}</td>
                            <td className={`px-3 py-2 text-right ${marketSignTextClass(item.strategyReturnPct)}`}>{pct(item.strategyReturnPct)}</td>
                            <td className="px-3 py-2">
                              <Badge variant={item.currentStatus === 'holding' ? 'default' : 'secondary'}>
                                {item.currentStatus === 'holding' ? '持仓' : '不持仓'}
                              </Badge>
                            </td>
                            <td className="px-3 py-2 text-right text-muted-foreground">{pct(-Math.abs(item.maxDrawdownPct))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </DetailCard>

                <DetailCard
                  title="我的交易记录（近一年）"
                  actions={
                    <>
                      <Badge variant="outline" className="border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                        待确认 · Q4
                      </Badge>
                      <SampleTag />
                    </>
                  }
                  className="border-amber-500/20 bg-gradient-to-b from-amber-500/[0.05] to-card"
                >
                  <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-700 dark:text-amber-300">
                    <span className="mt-0.5 font-semibold">!</span>
                    <span>个人成交依赖券商流水导入，数据口径与权限尚未确认。以下仅为布局示意，不代表本期交付范围。</span>
                  </div>
                  <div className="mb-2 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-0.5 w-4 rounded-full bg-muted-foreground/60" />
                      期间股价
                    </span>
                    <span className="inline-flex items-center gap-1.5 text-market-up">▲ 我的买入</span>
                    <span className="inline-flex items-center gap-1.5 text-market-down">▼ 我的卖出</span>
                  </div>
                  <ReviewCurve
                    dates={MY_TRADE_DATES}
                    series={[{ key: 'myTrades', values: MY_TRADE_VALUES, color: 'hsl(var(--muted-foreground))', width: 1.5 }]}
                    markers={MY_TRADE_MARKERS}
                    markerSeriesKey="myTrades"
                    yTicks={MY_TRADE_TICKS}
                    height={150}
                  />
                  <p className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <span className="rounded border border-primary/20 bg-primary/10 px-1.5 py-0.5 font-mono text-primary">2026-05-19</span>
                    <span>期间股价</span>
                    <span className={`font-mono font-semibold ${marketSignTextClass(34.04)}`}>+34.04%</span>
                    <span>· 左侧交易信号</span>
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
                    <MiniStat label="左侧交易" value="69%" sub="抄底 / 抢反弹" />
                    <MiniStat label="右侧交易" value="30%" sub="顺势 / 突破" />
                    <MiniStat label="1 日胜率" value="47%" sub="34 / 72 笔" />
                    <MiniStat label="周转率" value="8.73 倍" sub="近一年" />
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => toast('交易习惯分析尚未实现（Q4 待确认）', 'info')}
                    >
                      交易习惯分析
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        const code = stockBest?.strategyCode ?? stockRanked[0]?.strategyCode
                        if (code) openStrategy(code)
                        else toast('暂无可查看的交易详情', 'info')
                      }}
                    >
                      交易记录详情
                    </Button>
                  </div>
                </DetailCard>
              </>
            )}
          </div>

          <Dialog open={selectorOpen} onOpenChange={setSelectorOpen}>
            <DialogContent className="!z-[70] max-h-[80vh] max-w-lg overflow-y-auto scrollbar" overlayClassName="!z-[70]">
              <DialogHeader>
                <DialogTitle>选择策略</DialogTitle>
              </DialogHeader>
              <div className="space-y-2">
                {stockRanked.map((item) => (
                  <button
                    key={item.strategyCode}
                    type="button"
                    className="flex w-full items-center justify-between rounded-lg border p-3 text-left hover:border-primary/40 hover:bg-accent/40"
                    onClick={() => openStrategy(item.strategyCode)}
                  >
                    <span className="font-medium">{item.displayName}{item.isBest && <Badge className="ml-2">最佳</Badge>}</span>
                    <span className={marketSignTextClass(item.strategyReturnPct)}>{pct(item.strategyReturnPct)}</span>
                  </button>
                ))}
              </div>
              <p className="mt-3 text-xs text-muted-foreground">「最佳」按近一年收益率排序；点击任意策略即可切换详情页。</p>
            </DialogContent>
          </Dialog>

          <Dialog
            modal={false}
            open={strategyTarget !== null}
            onOpenChange={(open) => { if (!open) setStrategyTarget(null) }}
          >
            <DialogContent
              className="!left-[calc(50%_+_0.75rem)] !top-1/2 !h-auto !max-h-[92vh] !w-[min(46vw,680px)] !max-w-none !translate-x-0 !-translate-y-1/2 overflow-y-auto scrollbar p-5 max-md:!left-[0.5rem] max-md:!top-[0.5rem] max-md:!w-[calc(100vw-1rem)] max-md:!translate-y-0"
              overlayClassName="!bg-transparent !pointer-events-none"
              style={{
                zIndex: 51,
                backgroundImage: 'linear-gradient(135deg, hsl(var(--primary) / 0.07), hsl(var(--success) / 0.03) 38%, hsl(var(--card)) 72%)',
              }}
            >
              <DialogHeader className="mb-4 pr-10">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <DialogTitle className="text-lg">
                      {strategyDetail?.displayName ?? strategyMeta?.name ?? strategyCode}策略
                    </DialogTitle>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant="secondary">第二层 · 策略详情</Badge>
                      <span>{activeStock?.stockName || activeStock?.stockCode} {activeStock?.stockCode}</span>
                      <span>·</span>
                      <span>{STOP_LABELS[strategyTarget?.stopMode ?? 'normal']}</span>
                      <span>·</span>
                      <span>等比前复权</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button size="sm" variant="outline" onClick={() => setSelectorOpen(true)}>选择策略</Button>
                    <Button size="sm" variant="ghost" onClick={() => setStrategyTarget(null)}>返回个股</Button>
                  </div>
                </div>
              </DialogHeader>

              {strategyDetailLoading && (
                <DetailLoading
                  title="正在拉取策略详情…"
                  hint="正在加载收益曲线、交易记录与策略分值变化。"
                />
              )}
              {!strategyDetailLoading && !strategyDetail && (
                <p className="text-sm text-muted-foreground">暂无策略详情或数据加载失败。</p>
              )}
              {strategyDetail && (
                <div className="space-y-4 text-sm">
                  <DetailCard title="策略说明与买卖规则">
                    <p className="leading-relaxed text-muted-foreground">{strategyMeta?.description || '暂无策略说明。'}</p>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <div>
                        <Badge variant="default">买点</Badge>
                        <ul className="mt-2 list-decimal space-y-1 pl-5">
                          {(strategyMeta?.buyRules ?? []).map((rule) => <li key={rule}>{rule}</li>)}
                        </ul>
                      </div>
                      <div>
                        <Badge variant="secondary">卖点</Badge>
                        <ul className="mt-2 list-decimal space-y-1 pl-5">
                          {(strategyMeta?.sellRules ?? []).map((rule) => <li key={rule}>{rule}</li>)}
                        </ul>
                        <p className="mt-1 text-xs text-muted-foreground">（条件满足之一即可）</p>
                      </div>
                    </div>
                  </DetailCard>

                  <DetailCard
                    title={`策略总览（近一年 ${stockDetail?.windowStart || '--'} 至 ${stockDetail?.windowEnd || '--'}）`}
                    subtitle={`${strategyDetail.dayCount} 个交易日`}
                    actions={(
                      <div className="flex rounded-lg border p-0.5">
                        {STOP_MODES.map((mode) => (
                          <button
                            key={mode.key}
                            type="button"
                            className={`rounded-md px-2 py-1 text-xs ${strategyTarget?.stopMode === mode.key ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent'}`}
                            onClick={() => setStrategyTarget((current) => current ? { ...current, stopMode: mode.key } : null)}
                          >
                            {mode.label}
                          </button>
                        ))}
                      </div>
                    )}
                  >
                    <div className="grid items-center gap-3 md:grid-cols-[1fr_auto_1fr]">
                      <DetailStat
                        label="策略收益"
                        value={pct(strategyDetail.summary.strategyReturnPct)}
                        sub={`最大回撤 ${pct(-Math.abs(strategyDetail.summary.maxDrawdownPct))} · 夏普 ${strategyDetail.summary.sharpe?.toFixed(2) ?? '--'}`}
                        tone={strategyDetail.summary.strategyReturnPct}
                      />
                      <span className="text-center text-sm font-semibold text-muted-foreground">VS</span>
                      <DetailStat
                        label={activeStock?.stockType === 'index' ? '期间点位' : '期间股价'}
                        value={pct(strategyDetail.summary.stockReturnPct)}
                        sub={`最大回撤 ${pct(-Math.abs(strategyDetail.summary.stockMaxDrawdownPct ?? 0))}`}
                        tone={strategyDetail.summary.stockReturnPct}
                      />
                    </div>
                    <p className="mt-3 rounded-lg bg-muted/40 px-3 py-2">
                      策略当前状态：<b>{strategyDetail.summary.currentStatus === 'holding' ? '持仓' : '不持仓'}</b>
                      <span className="mx-2 text-muted-foreground">·</span>
                      止损档位：{STOP_LABELS[strategyTarget?.stopMode ?? 'normal']}
                    </p>
                  </DetailCard>

                  <DetailCard title="策略买卖点详情" subtitle="全仓买卖 · 悬浮查看每日数值">
                    <div className="mb-2 flex flex-wrap items-center gap-3 text-xs">
                      <button type="button" className={hiddenSeries.stock ? 'text-muted-foreground line-through' : ''} onClick={() => toggleSeries('stock')}>期间股价(%)</button>
                      <button type="button" className={hiddenSeries.strategy ? 'text-muted-foreground line-through' : ''} onClick={() => toggleSeries('strategy')}>{strategyMeta?.name ?? strategyCode}(%)</button>
                      <span className="text-muted-foreground">▲买入</span>
                      <span className="text-muted-foreground">▼卖出</span>
                    </div>
                    <ReviewCurve
                      dates={curveDates}
                      markerSeriesKey="strategy"
                      markers={strategyTrades.map((trade) => ({ date: trade.tradeDate, direction: trade.direction }))}
                      series={[
                        ...(hiddenSeries.stock ? [] : [{ key: 'stock', values: curve.map((point) => point.stockPct), color: 'hsl(var(--muted-foreground))' }]),
                        ...(hiddenSeries.strategy ? [] : [{ key: 'strategy', values: curve.map((point) => point.strategyPct), color: 'hsl(var(--primary))', width: 2 }]),
                      ]}
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      当前档位：{STOP_LABELS[strategyTarget?.stopMode ?? 'normal']} · 共 {strategyTrades.filter((trade) => trade.direction === 'buy').length} 次买入、{strategyTrades.filter((trade) => trade.direction === 'sell').length} 次卖出。
                    </p>
                  </DetailCard>

                  {strategyCode === 'score_total' && (
                    <DetailCard title="分值变化" subtitle={`±3 为买卖阈值 · 峰值 ${strategyDetail.summary.scorePeak ?? '--'} / 谷值 ${strategyDetail.summary.scoreTrough ?? '--'}`}>
                      <div className="max-h-48 space-y-1 overflow-auto scrollbar">
                        {scoreLog.map((point) => (
                          <div key={point.tradeDate} className="flex justify-between rounded border px-2 py-1 text-xs">
                            <span>{point.tradeDate}</span>
                            <span className={marketSignTextClass(point.score)}>{point.score}</span>
                          </div>
                        ))}
                      </div>
                    </DetailCard>
                  )}

                  {!!strategyMeta?.guide.length && (
                    <DetailCard
                      title={`${strategyMeta.name}怎么看`}
                      actions={(
                        <Button size="sm" variant="ghost" onClick={() => setGuideOpen((value) => !value)}>
                          {guideOpen ? '收起' : '展开'}
                        </Button>
                      )}
                    >
                      {guideOpen && (
                        <div className="flex flex-wrap items-start gap-4">
                          <StrategyGuideArt panel={strategyMeta.panel} />
                          <div className="min-w-[240px] flex-1 space-y-2 text-xs leading-relaxed text-muted-foreground">
                            {strategyMeta.guide.map((text) => <p key={text}>{text}</p>)}
                          </div>
                        </div>
                      )}
                    </DetailCard>
                  )}

                  <DetailCard title="期间股价曲线（前复权）" subtitle="持仓区间底色 · 指标副图按策略切换">
                    <ReviewCurve
                      dates={curveDates}
                      series={[{ key: 'price', values: curve.map((point) => point.stockPct), color: 'hsl(var(--muted-foreground))' }]}
                    />
                  </DetailCard>

                  <DetailCard title="交易详情" subtitle="策略交易均为全仓买卖" actions={<span className="text-xs text-muted-foreground">共 {strategyTrades.length} 笔 · {STOP_LABELS[strategyTarget?.stopMode ?? 'normal']}</span>}>
                    <div className="max-h-56 overflow-auto scrollbar rounded border">
                      <table className="w-full border-collapse text-xs">
                        <thead className="bg-muted/60">
                          <tr>
                            <th className="px-3 py-2 text-left">成交时间</th>
                            <th className="px-3 py-2 text-left">交易方向</th>
                            <th className="px-3 py-2 text-right">{activeStock?.stockType === 'index' ? '点位' : '价格'}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {strategyTrades.map((trade, index) => (
                            <tr key={`${trade.tradeDate}-${index}`} className="border-t">
                              <td className="px-3 py-2">{trade.tradeDate}</td>
                              <td className={trade.direction === 'buy' ? 'px-3 py-2 text-[hsl(var(--market-up))]' : 'px-3 py-2 text-[hsl(var(--market-down))]'}>
                                {trade.direction === 'buy' ? '买入' : '卖出'}
                              </td>
                              <td className="px-3 py-2 text-right">{trade.price.toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {strategyTrades.length === 0 && <p className="p-4 text-center text-muted-foreground">该策略在区间内没有产生交易</p>}
                    </div>
                  </DetailCard>
                </div>
              )}

            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>
    </div>
  )
}
