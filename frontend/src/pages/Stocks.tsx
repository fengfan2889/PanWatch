import { useConfirm } from '@panwatch/base-ui/components/ui/confirm-dialog'
import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Plus, Trash2, Pencil, Search, X, TrendingUp, Bot, Play, RefreshCw, Wallet, PiggyBank, ArrowUpRight, ArrowDownRight, Building2, ChevronDown, ChevronRight, Cpu, Bell, Clock, Newspaper, ExternalLink, BarChart3, Brain, Star, Receipt } from 'lucide-react'
import { withBase } from '@panwatch/api/client'
import { fetchAPI, stocksApi, type AIService, type NotifyChannel } from '@panwatch/api'
import { klinesApi } from '@panwatch/api/klines'
import { useLocalStorage } from '@/lib/utils'
import {
  buildPortfolioStockKeys,
  loadPortfolioPageBackgroundData,
  loadPortfolioPageCoreData,
  loadPortfolioPageQuoteData,
} from '@/lib/portfolio-page-data'
import { SuggestionBadge, type SuggestionInfo, type KlineSummary } from '@panwatch/biz-ui/components/suggestion-badge'
import { StockKlinePanel } from '@panwatch/biz-ui/components/stock-kline-panel'
import { KlineSummaryDialog } from '@panwatch/biz-ui/components/kline-summary-dialog'
import { buildKlineSuggestion } from '@/lib/kline-scorer'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Input } from '@panwatch/base-ui/components/ui/input'
import { Label } from '@panwatch/base-ui/components/ui/label'
import { Switch } from '@panwatch/base-ui/components/ui/switch'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { Skeleton } from '@panwatch/base-ui/components/ui/skeleton'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@panwatch/base-ui/components/ui/dialog'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectLabel, SelectItem } from '@panwatch/base-ui/components/ui/select'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import StockInsightModal from '@panwatch/biz-ui/components/stock-insight-modal'
import { DeepAnalysisModal } from '@panwatch/biz-ui/components/deep-analysis-modal'
import StockPriceAlertPanel from '@panwatch/biz-ui/components/stock-price-alert-panel'
import { useTranslation } from 'react-i18next'
import { localizeAgentDescription, localizeAgentName } from '@/i18n/agent-labels'
import { getCurrentLocale } from '@/i18n'
import { browserTimezone } from '@panwatch/base-ui'
import { applyMarketStatuses, mergePortfolioQuotes, toQuoteMap, type Position, type PortfolioSummary, type QuoteResponse, type DisplayQuote } from '@/lib/portfolio-quotes'
import { MarketCalendarStatus, type MarketStatus } from '@/components/MarketCalendarStatus'
import { marketSignTextClass } from '@/lib/market-colors'
import { parseAssistantPortfolioTarget } from '@/lib/assistant-navigation'
import { useGuidedTour } from '@/components/onboarding/GuidedTour'
import FirstAnalysis from '@/components/onboarding/FirstAnalysis'

import type { AgentResult, StockAgentInfo, Stock, Account, AgentConfig, SchedulePreview, SearchResult, QuoteRequestItem, StockForm, AccountForm, PositionForm, PoolSuggestion, NewsItem, PriceAlertRuleSummary } from '@/components/portfolio/types'
import { AccountDialog } from '@/components/portfolio/AccountDialog'
import { NewsDialog } from '@/components/portfolio/NewsDialog'
import { PositionDialog } from '@/components/portfolio/PositionDialog'
import { StockTradeHistoryDialog } from '@/components/portfolio/StockTradeHistoryDialog'
import { ManualTradeDialog } from '@/components/portfolio/ManualTradeDialog'
import { useQuoteRefresh } from '@/hooks/useQuoteRefresh'
import { loadSort, nextSort, saveSort } from '@/lib/persisted-sort'
import { computeColumnStatsMap, countActiveFilters, filterRows, mergeColumnFilter, type ArchiveFilters, type ColumnFilter } from '@/lib/live-trading-filters'
import { ColumnFilterButton, type ColumnFilterKind } from '@/components/portfolio/ColumnFilterButton'
import { FilterSummary } from '@/components/portfolio/FilterSummary'

const emptyStockForm: StockForm = { symbol: '', name: '', market: 'CN', asset_type: 'stock' }
const emptyAccountForm: AccountForm = { name: '', available_funds: '0' }

/** 行情缺失（含异常 0 价）时一律按“无报价”处理，避免盈亏被算成 -100% */
const hasQuotePrice = (price: number | null | undefined): price is number =>
  price != null && Number.isFinite(price) && price > 0

/** 持仓表格可排序的列 */
type PositionSortKey =
  | 'symbol'
  | 'current_price'
  | 'change_pct'
  | 'cost_price'
  | 'quantity'
  | 'market_value'
  | 'pnl'
  | 'daily_pnl'
  | 'radar'

type PositionSort = { key: PositionSortKey; dir: 'asc' | 'desc' } | null

type WatchlistSortKey =
  | 'symbol'
  | 'radar'
  | 'holding'
  | 'current_price'
  | 'change_pct'
  | 'build_time'
  | 'close_time'
  | 'cumulative_pnl'
  | 'trade_count'
  | 'style'

type WatchlistSort = { key: WatchlistSortKey; dir: 'asc' | 'desc' } | null

/** 列头过滤：数值列的统计范围与小数位 */
const POSITION_NUMERIC_KEYS: readonly PositionSortKey[] = [
  'radar', 'current_price', 'change_pct', 'cost_price', 'quantity', 'market_value', 'pnl', 'daily_pnl',
]
const POSITION_DECIMALS: Partial<Record<PositionSortKey, number>> = { radar: 0, quantity: 0 }
const WATCHLIST_NUMERIC_KEYS: readonly WatchlistSortKey[] = [
  'radar', 'current_price', 'change_pct', 'cumulative_pnl', 'trade_count',
]
const WATCHLIST_DECIMALS: Partial<Record<WatchlistSortKey, number>> = { radar: 0, trade_count: 0 }

const positionFilterKind = (key: PositionSortKey): ColumnFilterKind =>
  key === 'symbol' ? 'text' : 'number'

const watchlistFilterKind = (key: WatchlistSortKey): ColumnFilterKind => {
  if (key === 'symbol' || key === 'holding' || key === 'style') return 'text'
  if (key === 'build_time' || key === 'close_time') return 'date'
  return 'number'
}

/** 关注列表用的已平仓交易摘要 */
type WatchTrade = {
  id: number
  stock_symbol: string
  stock_market?: string
  pnl: number
  opened_at: string
  closed_at: string
  trade_style?: string | null
}

type WatchTradeStats = {
  pnl: number
  openedAt: string | null
  closedAt: string | null
  style: string | null
}

type WatchOpenPosition = {
  stock_symbol: string
  stock_market?: string
  opened_at: string
  trade_style?: string | null
}

type WatchTransaction = {
  stock_symbol: string
  stock_market?: string
  trade_date: string
  direction: 'buy' | 'sell'
}

type WatchTxStats = {
  buy: number
  sell: number
  firstAt: string | null
  lastAt: string | null
}

/** 排序状态存 localStorage，刷新后沿用 */
const POSITION_SORT_STORAGE_KEY = 'panwatch_position_sort_portfolio'
const POSITION_SORT_KEYS: readonly PositionSortKey[] = [
  'symbol', 'current_price', 'change_pct', 'cost_price',
  'quantity', 'market_value', 'pnl', 'daily_pnl', 'radar',
]

const WATCHLIST_SORT_STORAGE_KEY = 'panwatch_watchlist_sort'
const WATCHLIST_SORT_KEYS: readonly WatchlistSortKey[] = [
  'symbol', 'radar', 'holding', 'current_price', 'change_pct',
  'build_time', 'close_time', 'cumulative_pnl', 'trade_count', 'style',
]

/**
 * 点击列头的三态循环：默认方向 → 反向 → 取消排序。
 * 数值列默认降序（先看最大），代码列默认升序。
 */
export const nextPositionSort = (prev: PositionSort, key: PositionSortKey): PositionSort =>
  nextSort(prev, key, key === 'symbol' ? 'asc' : 'desc')

export const nextWatchlistSort = (prev: WatchlistSort, key: WatchlistSortKey): WatchlistSort =>
  nextSort(prev, key, key === 'symbol' || key === 'style' ? 'asc' : 'desc')

/**
 * 按指定列排序持仓。
 * 空值（没有行情的现价/涨跌/市值/盈亏）无论升降序都排在最后，
 * 否则降序时一排 "--" 会顶到最上面。
 */
export const sortPositions = (
  list: Position[],
  sort: PositionSort,
  scoreOf?: (position: Position) => number | null,
): Position[] => {
  if (!sort) return list
  const sign = sort.dir === 'asc' ? 1 : -1
  return [...list].sort((a, b) => {
    if (sort.key === 'symbol') {
      return sign * a.symbol.localeCompare(b.symbol)
    }
    const pick = (p: Position): number | null => {
      if (sort.key === 'radar') return scoreOf?.(p) ?? null
      if (sort.key === 'market_value') return p.market_value_cny ?? p.market_value ?? null
      return (p[sort.key as keyof Position] as number | null | undefined) ?? null
    }
    const av = pick(a)
    const bv = pick(b)
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    return sign * (av - bv)
  })
}

const buildQuoteItemsFrom = (stockList: Stock[], portfolio: PortfolioSummary | null): QuoteRequestItem[] => {
  const items: QuoteRequestItem[] = []
  const seen = new Set<string>()
  const add = (symbol: string, market: string) => {
    const key = `${market}:${symbol}`
    if (seen.has(key)) return
    seen.add(key)
    items.push({ symbol, market })
  }

  for (const stock of stockList) add(stock.symbol, stock.market)
  for (const account of portfolio?.accounts || []) {
    for (const pos of account.positions) add(pos.symbol, pos.market)
  }
  return items
}


const toPriceAlertSummaryMap = (rows: PriceAlertRuleSummary[]): Record<string, { total: number; enabled: number }> => {
  const map: Record<string, { total: number; enabled: number }> = {}
  for (const row of rows || []) {
    const key = `${String(row.market || 'CN').toUpperCase()}:${String(row.stock_symbol || '').toUpperCase()}`
    if (!map[key]) map[key] = { total: 0, enabled: 0 }
    map[key].total += 1
    if (row.enabled) map[key].enabled += 1
  }
  return map
}


export default function StocksPage() {
  const tour = useGuidedTour()
  const tourQuoteBusy = useRef(false)
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const { t } = useTranslation('configuration')
  const confirmAction = useConfirm()
  const stockT = t as unknown as (key: string, options?: Record<string, unknown>) => string
  const agentName = (name: string, fallback?: string) => localizeAgentName(name, fallback, stockT)
  const [stocks, setStocks] = useState<Stock[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [agents, setAgents] = useState<AgentConfig[]>([])
  const [services, setServices] = useState<AIService[]>([])
  const [channels, setChannels] = useState<NotifyChannel[]>([])
  const [loading, setLoading] = useState(true)

  // Portfolio
  const [portfolio, setPortfolio] = useState<PortfolioSummary | null>(null)
  const [portfolioRaw, setPortfolioRaw] = useState<PortfolioSummary | null>(null)
  const [portfolioLoading, setPortfolioLoading] = useState(false)
  const [expandedAccounts, setExpandedAccounts] = useState<Set<number>>(new Set())
  // 持仓表格排序状态；点列头循环：首次 → 再点反向 → 第三次取消
  const [positionSort, setPositionSort] = useState<PositionSort>(
    () => loadSort(POSITION_SORT_STORAGE_KEY, POSITION_SORT_KEYS),
  )
  const [watchlistSort, setWatchlistSort] = useState<WatchlistSort>(
    () => loadSort(WATCHLIST_SORT_STORAGE_KEY, WATCHLIST_SORT_KEYS),
  )
  // 列头过滤状态：持仓表所有账户共用一套条件，关注列表单独一套
  const [positionFilters, setPositionFilters] = useState<ArchiveFilters>({})
  const [watchlistFilters, setWatchlistFilters] = useState<ArchiveFilters>({})

  useEffect(() => {
    saveSort(POSITION_SORT_STORAGE_KEY, positionSort)
  }, [positionSort])

  useEffect(() => {
    saveSort(WATCHLIST_SORT_STORAGE_KEY, watchlistSort)
  }, [watchlistSort])
  // 点击代码 → 查看该股票的历史交易（买入卖出连线）
  const [historyStock, setHistoryStock] = useState<{ symbol: string; name: string } | null>(null)

  const togglePositionSort = useCallback((key: PositionSortKey) => {
    setPositionSort(prev => nextPositionSort(prev, key))
  }, [])

  const toggleWatchlistSort = useCallback((key: WatchlistSortKey) => {
    setWatchlistSort(prev => nextWatchlistSort(prev, key))
  }, [])

  // Quotes for all stocks (used in stock list)
  const [quotes, setQuotes] = useState<Record<string, DisplayQuote>>({})
  const [quotesLoading, setQuotesLoading] = useState(false)
  // Keyed by `${market}:${symbol}` to avoid cross-market symbol collisions
  const [klineSummaries, setKlineSummaries] = useState<Record<string, KlineSummary>>({})

  // Auto-refresh (持久化到 localStorage)
  const [autoRefresh, setAutoRefresh] = useLocalStorage('panwatch_stocks_autoRefresh', false)
  const [refreshInterval, setRefreshInterval] = useLocalStorage('panwatch_stocks_refreshInterval', 30)
  const [lastRefreshTime, setLastRefreshTime] = useState<Date | null>(null)

  type ViewTab = 'positions' | 'watchlist'
  const [savedViewTab, setViewTab] = useLocalStorage<ViewTab>('panwatch_stocks_viewTab', 'positions')

  // 建议池建议（来自 /suggestions API）
  const [poolSuggestions, setPoolSuggestions] = useState<Record<string, PoolSuggestion>>({})
  const [priceAlertSummaryMap, setPriceAlertSummaryMap] = useState<Record<string, { total: number; enabled: number }>>({})

  // News Dialog
  const [newsDialogOpen, setNewsDialogOpen] = useState(false)
  const [newsDialogSymbol, setNewsDialogSymbol] = useState<string>('')  // 空=全部, 否则=指定股票
  const [news, setNews] = useState<NewsItem[]>([])
  const [newsLoading, setNewsLoading] = useState(false)

  // Kline Dialog
  const [klineDialogOpen, setKlineDialogOpen] = useState(false)
  const [klineDialogSymbol, setKlineDialogSymbol] = useState('')
  const [klineDialogMarket, setKlineDialogMarket] = useState('CN')
  const [klineDialogName, setKlineDialogName] = useState<string | undefined>(undefined)
  const [klineDialogHasPosition, setKlineDialogHasPosition] = useState<boolean>(false)
  const [klineDialogInitialSummary, setKlineDialogInitialSummary] = useState<KlineSummary | null>(null)
  // 右侧 K 线面板：代码/名称/技术徽章/AI 徽章四个入口共用同一个面板，切换只换内容不换位置
  const [klinePanelTarget, setKlinePanelTarget] = useState<{ symbol: string; market: string; name?: string; hasPosition?: boolean } | null>(null)
  // 并排布局开关。必须“打开时置位、弹窗关闭时复位”，不能在面板关闭时立刻翻转：
  // Radix Dialog 在打开状态下切换 modal 会连带把弹窗一起关掉。
  const [sideLayout, setSideLayout] = useState(false)
  const openKlinePanel = useCallback((symbol: string, market: string, name?: string, hasPosition?: boolean) => {
    if (!symbol) return
    setKlinePanelTarget({ symbol, market: market || 'CN', name, hasPosition: !!hasPosition })
    setSideLayout(true)
  }, [])
  const closeKlinePanel = useCallback(() => {
    setKlinePanelTarget(null)
  }, [])
  const [insightOpen, setInsightOpen] = useState(false)
  const [insightSymbol, setInsightSymbol] = useState('')
  const [insightMarket, setInsightMarket] = useState('CN')
  const [insightName, setInsightName] = useState<string | undefined>(undefined)
  const [insightHasPosition, setInsightHasPosition] = useState(false)

  // sideLayout 的存活期 = 「K 线面板开着 或 至少一个入口弹窗开着」。
  //
  // 必须把 klinePanelTarget 也算进去：之前只看三个弹窗状态，点另一个入口时旧弹窗刚关、
  // 面板还开着，sideLayout 却在同一次渲染里翻成 false。那个仍在 DOM 里的弹窗 modal 由
  // false→true，Radix 立刻给 body 设 pointer-events:none，导致 pointerdown 落在按钮上、
  // 但 pointerup/click 被重定向到 html —— 表现为「点一次只关旧弹窗，要点两次才开新的」。
  useEffect(() => {
    if (insightOpen || klineDialogOpen || historyStock || klinePanelTarget) return
    // 全部关闭后再延迟一拍复位，等 Radix 把关闭中的 Dialog 真正卸载
    const id = window.setTimeout(() => setSideLayout(false), 200)
    return () => window.clearTimeout(id)
  }, [insightOpen, klineDialogOpen, historyStock, klinePanelTarget])

  // Market status
  const [marketStatus, setMarketStatus] = useState<MarketStatus[]>([])
  const marketStatusRef = useRef<MarketStatus[]>([])
  const previousMarketStatusRef = useRef<MarketStatus[]>([])
  marketStatusRef.current = marketStatus
  // Guard to prevent overlapping K线刷新任务导致实际并发超限
  const klineRefreshInFlight = useRef<Promise<void> | null>(null)
  const initialLoadPromiseRef = useRef<Promise<void> | null>(null)
  const configLoadPromiseRef = useRef<Promise<void> | null>(null)
  const configLoadedRef = useRef(false)

  // Stock form
  const [showStockForm, setShowStockForm] = useState(false)
  const [stockForm, setStockForm] = useState<StockForm>(emptyStockForm)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMarket, setSearchMarket] = useState('')  // 搜索市场筛选
  const [searchResults, setSearchResults] = useState<SearchResult[]>([])
  const [showDropdown, setShowDropdown] = useState(false)
  const [searching, setSearching] = useState(false)
  const [refreshingStockList, setRefreshingStockList] = useState(false)

  // Manual trade entry
  const [showManualTrade, setShowManualTrade] = useState(false)
  const [manualTradeInitial, setManualTradeInitial] = useState<{ symbol: string; name: string; market: string } | null>(null)
  const openManualTrade = (initial: { symbol: string; name: string; market: string } | null = null) => {
    setManualTradeInitial(initial)
    setShowManualTrade(true)
  }

  // Account form
  const [accountDialogOpen, setAccountDialogOpen] = useState(false)
  const [accountForm, setAccountForm] = useState<AccountForm>(emptyAccountForm)
  const [editAccountId, setEditAccountId] = useState<number | null>(null)

  // Position form
  const [positionDialogOpen, setPositionDialogOpen] = useState(false)
  const [positionForm, setPositionForm] = useState<PositionForm>({ account_id: 0, stock_id: 0, cost_price: '', quantity: '', invested_amount: '', trading_style: '', stock_symbol: '', stock_name: '', stock_market: 'CN', stock_asset_type: 'stock' })
  const [editPositionId, setEditPositionId] = useState<number | null>(null)
  const [positionDialogAccountId, setPositionDialogAccountId] = useState<number | null>(null)
  const [positionSearchQuery, setPositionSearchQuery] = useState('')
  const [positionSearchMarket, setPositionSearchMarket] = useState('')  // 搜索市场筛选
  const [positionSearchResults, setPositionSearchResults] = useState<SearchResult[]>([])
  const [positionSearching, setPositionSearching] = useState(false)
  const [showPositionDropdown, setShowPositionDropdown] = useState(false)
  const positionSearchTimer = useRef<ReturnType<typeof setTimeout>>()
  const positionDropdownRef = useRef<HTMLDivElement>(null)

  // Agent dialog
  const [agentDialogStock, setAgentDialogStock] = useState<Stock | null>(null)

  // 深度分析(TradingAgents)弹窗
  const [deepAnalysisTarget, setDeepAnalysisTarget] = useState<{
    stockId: number
    symbol: string
    name: string
  } | null>(null)
  const openDeepAnalysis = useCallback((stockId: number, symbol: string, name: string) => {
    setDeepAnalysisTarget({ stockId, symbol, name })
  }, [])
  const [triggeringAgent, setTriggeringAgent] = useState<string | null>(null)
  const [schedulePreviewCache, setSchedulePreviewCache] = useState<Record<string, SchedulePreview | { error: string }>>({})
  const [schedulePreviewLoading, setSchedulePreviewLoading] = useState<Record<string, boolean>>({})
  // 运行中的单只股票 Agent（按股票标记具体 Agent 名称）
  const [runningAgents, setRunningAgents] = useState<Record<number, string | null>>({})
  const [agentResultDialog, setAgentResultDialog] = useState<{ title: string; content: string; should_alert: boolean; notified: boolean } | null>(null)

  // Stock list filter
  const [stockListFilter, setStockListFilter] = useState('')  // '' = 全部, 'CN' = A股, 'HK' = 港股, 'US' = 美股
  const viewTab = tour?.active && ['stock', 'quote', 'analysis'].includes(tour.step || '') ? 'watchlist' : savedViewTab
  useEffect(() => {
    if (!tour?.active || !['stock', 'quote', 'analysis'].includes(tour.step || '')) return
    setStockListFilter('')
  }, [tour?.active, tour?.step])
  const [watchlistOnlyAlerts, setWatchlistOnlyAlerts] = useLocalStorage<boolean>('panwatch_watchlist_only_alerts', false)
  const [watchTrades, setWatchTrades] = useState<WatchTrade[]>([])
  const [watchOpenPositions, setWatchOpenPositions] = useState<WatchOpenPosition[]>([])
  const [watchTransactions, setWatchTransactions] = useState<WatchTransaction[]>([])

  useEffect(() => {
    if (viewTab !== 'watchlist') return
    let cancelled = false
    Promise.all([
      fetchAPI<{ trades: WatchTrade[] }>('/live-trading/trades?limit=1000').catch(() => ({ trades: [] })),
      fetchAPI<{ positions: WatchOpenPosition[] }>('/live-trading/positions?status=open').catch(() => ({ positions: [] })),
      fetchAPI<{ transactions: WatchTransaction[] }>('/live-trading/transactions?limit=100000').catch(() => ({ transactions: [] })),
    ]).then(([tradeData, positionData, txData]) => {
      if (cancelled) return
      setWatchTrades(tradeData?.trades || [])
      setWatchOpenPositions(positionData?.positions || [])
      setWatchTransactions(txData?.transactions || [])
    })
    return () => { cancelled = true }
  }, [viewTab, stocks.length])

  // Remove watchlist modal
  const [removeWatchStock, setRemoveWatchStock] = useState<Stock | null>(null)
  const [removingWatchStock, setRemovingWatchStock] = useState(false)
  const [draggingWatchStockId, setDraggingWatchStockId] = useState<number | null>(null)
  const [draggingPositionId, setDraggingPositionId] = useState<number | null>(null)
  const [draggingPositionAccountId, setDraggingPositionAccountId] = useState<number | null>(null)
  const watchDragSnapshotRef = useRef<Stock[] | null>(null)
  const positionDragSnapshotRef = useRef<PortfolioSummary | null>(null)

  const { toast } = useToast()

  const moveById = <T extends { id: number }>(list: T[], fromId: number, toId: number): T[] => {
    const fromIdx = list.findIndex(x => x.id === fromId)
    const toIdx = list.findIndex(x => x.id === toId)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return list
    const next = [...list]
    const [moved] = next.splice(fromIdx, 1)
    next.splice(toIdx, 0, moved)
    return next
  }

  const persistWatchlistOrder = useCallback(async (ordered: Stock[]) => {
    const payload = ordered.map((s, idx) => ({ id: s.id, sort_order: idx + 1 }))
    await fetchAPI('/stocks/reorder', {
      method: 'PUT',
      body: JSON.stringify({ items: payload }),
    })
  }, [])

  const previewWatchlistReorder = useCallback((fromId: number, toId: number) => {
    if (fromId === toId) return
    setStocks(prev => {
      const ordered = [...prev].sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0) || a.id - b.id)
      const moved = moveById(ordered, fromId, toId)
      return moved.map((s, idx) => ({ ...s, sort_order: idx + 1 }))
    })
  }, [])

  const commitWatchlistReorder = useCallback(async () => {
    const current = stocks
    if (!current || current.length === 0) return
    try {
      await persistWatchlistOrder(current)
    } catch (e) {
      if (watchDragSnapshotRef.current) setStocks(watchDragSnapshotRef.current)
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.saveWatchOrderFailed'), 'error')
    }
  }, [persistWatchlistOrder, stocks, toast])

  const persistPositionOrder = useCallback(async (ordered: Position[]) => {
    const payload = ordered.map((p, idx) => ({ id: p.id, sort_order: idx + 1 }))
    await fetchAPI('/positions/reorder/batch', {
      method: 'PUT',
      body: JSON.stringify({ items: payload }),
    })
  }, [])

  const previewPositionReorder = useCallback((accountId: number, fromId: number, toId: number) => {
    if (fromId === toId) return
    setPortfolioRaw(prev => {
      if (!prev) return prev
      const accountsNext = prev.accounts.map(acc => {
        if (acc.id !== accountId) return acc
        const moved = moveById(acc.positions || [], fromId, toId).map((p, idx) => ({ ...p, sort_order: idx + 1 }))
        return { ...acc, positions: moved }
      })
      return { ...prev, accounts: accountsNext }
    })
  }, [])

  const commitPositionReorder = useCallback(async (accountId: number) => {
    const acc = portfolioRaw?.accounts?.find(a => a.id === accountId)
    const ordered = acc?.positions || []
    if (!ordered.length) return
    try {
      await persistPositionOrder(ordered)
    } catch (e) {
      if (positionDragSnapshotRef.current) setPortfolioRaw(positionDragSnapshotRef.current)
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.savePositionOrderFailed'), 'error')
    }
  }, [persistPositionOrder, portfolioRaw, toast])

  const searchTimer = useRef<ReturnType<typeof setTimeout>>()
  const dropdownRef = useRef<HTMLDivElement>(null)

  const buildQuoteItems = useCallback((): QuoteRequestItem[] => {
    return buildQuoteItemsFrom(stocks, portfolioRaw)
  }, [stocks, portfolioRaw])

  const requestQuotes = useCallback(async (items: QuoteRequestItem[], signal?: AbortSignal): Promise<QuoteResponse[]> => {
    if (items.length === 0) return []
    try {
      return await fetchAPI<QuoteResponse[]>('/quotes/batch', {
        method: 'POST',
        body: JSON.stringify({ items }),
        signal,
      })
    } catch (e) {
      console.warn('刷新行情失败:', e)
      return []
    }
  }, [])

  const requestSuggestions = useCallback(async (items: QuoteRequestItem[], signal?: AbortSignal): Promise<Record<string, PoolSuggestion>> => {
    if (items.length === 0) return {}
    try {
      const params = new URLSearchParams({
        include_expired: 'true',
        stock_keys: buildPortfolioStockKeys(items),
      })
      return await fetchAPI<Record<string, PoolSuggestion>>(`/suggestions?${params.toString()}`, { signal })
    } catch (e) {
      console.warn('加载建议池失败:', e)
      return {}
    }
  }, [])

  const requestPriceAlerts = useCallback(async (items: QuoteRequestItem[], signal?: AbortSignal): Promise<PriceAlertRuleSummary[]> => {
    if (items.length === 0) return []
    try {
      return await fetchAPI<PriceAlertRuleSummary[]>('/price-alerts', { signal })
    } catch (e) {
      console.warn('加载提醒摘要失败:', e)
      return []
    }
  }, [])

  const requestKlineSummaries = useCallback(async (items: QuoteRequestItem[], signal?: AbortSignal): Promise<Record<string, KlineSummary>> => {
    if (items.length === 0) return {}
    try {
      const data = await klinesApi.summaryBatch(items, signal)
      const map: Record<string, KlineSummary> = {}
      for (const item of data || []) {
        if (item && item.summary && !('error' in item.summary)) {
          map[`${item.market}:${item.symbol}`] = item.summary as unknown as KlineSummary
        }
      }
      return map
    } catch {
      // 批量请求失败时保留旧摘要，避免技术徽章整体闪断。
      return {}
    }
  }, [])

  const loadNewStockSummary = useCallback(async (item: QuoteRequestItem) => {
    const map = await requestKlineSummaries([item])
    setKlineSummaries(prev => ({ ...prev, ...map }))
  }, [requestKlineSummaries])

  const refreshMarketStatus = useCallback(async (signal?: AbortSignal): Promise<MarketStatus[]> => {
    try {
      const data = await fetchAPI<MarketStatus[]>('/stocks/markets/status', { signal })
      if (!signal?.aborted) setMarketStatus(data)
      return data
    } catch (error) {
      if (!signal?.aborted) console.warn('获取市场状态失败:', error)
      return []
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const refresh = () => { if (!document.hidden) void refreshMarketStatus(controller.signal) }
    const timer = window.setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [refreshMarketStatus])

  const refreshQuotes = useCallback(async (automatic = false, signal?: AbortSignal) => {
    const statuses = marketStatusRef.current
    const items = buildQuoteItems().filter(item => !automatic ||
      !statuses.some(status => status.code === item.market) ||
      statuses.some(status => status.code === item.market && status.is_trading))
    if (items.length === 0) return

    setQuotesLoading(true)
    try {
      const data = await requestQuotes(items, signal)
      if (!signal?.aborted && data.length > 0) {
        setQuotes(previous => ({ ...previous, ...toQuoteMap(data) }))
        setLastRefreshTime(new Date())
      }
    } finally {
      setQuotesLoading(false)
    }
  }, [buildQuoteItems, requestQuotes])

  useEffect(() => {
    if (!portfolioRaw) return
    setPortfolio(mergePortfolioQuotes(portfolioRaw, applyMarketStatuses(quotes, marketStatus)))
  }, [portfolioRaw, quotes, marketStatus])

  // 刷新 K 线摘要（批量接口）；并防止重入
  const refreshKlines = useCallback(async () => {
    if (klineRefreshInFlight.current) return klineRefreshInFlight.current
    const run = (async () => {
      const items = buildQuoteItems()
      if (items.length === 0) return
      const map = await requestKlineSummaries(items)
      // 增量合并：本轮单只失败时保留旧值，避免技术徽章闪断/消失
      setKlineSummaries(prev => ({ ...prev, ...map }))
    })()
    klineRefreshInFlight.current = run
    try { await run } finally { klineRefreshInFlight.current = null }
  }, [buildQuoteItems, requestKlineSummaries])

  // Fetch the closing snapshot once, then stop polling closed-market quotes.
  useEffect(() => {
    const previous = previousMarketStatusRef.current
    previousMarketStatusRef.current = marketStatus
    if (autoRefresh && marketStatus.some(market => market.status === 'after_hours' &&
      previous.some(old => old.code === market.code && old.is_trading))) void refreshQuotes()
  }, [marketStatus, autoRefresh, refreshQuotes])

  // 从建议池加载建议（包含历史建议和多来源建议）
  const loadPoolSuggestions = useCallback(async (itemsOverride?: QuoteRequestItem[]) => {
    const data = await requestSuggestions(itemsOverride || buildQuoteItems())
    setPoolSuggestions(data)
  }, [buildQuoteItems, requestSuggestions])

  const loadPriceAlertSummaries = useCallback(async () => {
    const rows = await requestPriceAlerts(buildQuoteItems())
    setPriceAlertSummaryMap(toPriceAlertSummaryMap(rows))
  }, [buildQuoteItems, requestPriceAlerts])

  const loadConfigAsync = useCallback((signal?: AbortSignal): Promise<void> => {
    if (configLoadedRef.current) return Promise.resolve()
    if (configLoadPromiseRef.current) return configLoadPromiseRef.current

    const run = (async () => {
      try {
        const [agentData, servicesData, channelsData] = await Promise.all([
          fetchAPI<AgentConfig[]>('/agents', { signal }),
          fetchAPI<AIService[]>('/providers/services', { signal }),
          fetchAPI<NotifyChannel[]>('/channels', { signal }),
        ])
        setAgents(agentData)
        setServices(servicesData)
        setChannels(channelsData)
        configLoadedRef.current = true
      } catch (e) {
        console.warn('加载配置数据失败:', e)
      }
    })()
    configLoadPromiseRef.current = run
    void run.finally(() => {
      configLoadPromiseRef.current = null
    })
    return run
  }, [])

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const stockData = await fetchAPI<Stock[]>('/stocks', { signal })
      setStocks(stockData)
    } catch (e) {
      if (!signal?.aborted) console.error(e)
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  const loadPortfolio = useCallback(async (stockRows?: Stock[]) => {
    try {
      // Mutation refresh is local metadata only; render using the quotes already on screen.
      const portfolioData = await fetchAPI<PortfolioSummary>('/portfolio/summary?include_quotes=false&refresh_exchange_rates=false')
      setPortfolioRaw(portfolioData)
      setAccounts(portfolioData.accounts.map(account => ({
        id: account.id,
        name: account.name,
        available_funds: account.available_funds,
        enabled: true,
      })))
      setExpandedAccounts(prev => new Set([...prev, ...portfolioData.accounts.map(account => account.id)]))
      setPortfolio(mergePortfolioQuotes(portfolioData, quotes))

      // New symbols may need a quote; cost/quantity/account edits need no market-data fetch.
      const missing = buildQuoteItemsFrom(stockRows ?? stocks, portfolioData).filter(item => !quotes[`${item.market}:${item.symbol}`])
      if (missing.length > 0) {
        void requestQuotes(missing).then(rows => {
          setQuotes(prev => ({ ...prev, ...toQuoteMap(rows) }))
        })
      }
    } catch (e) {
      console.error(e)
    }
  }, [requestQuotes, quotes, stocks])

  const reloadAfterManualTrade = useCallback(async () => {
    try {
      const rows = await fetchAPI<Stock[]>('/stocks')
      setStocks(rows)
      await loadPortfolio(rows)
    } catch (e) {
      console.error('录入后刷新持仓失败:', e)
    }
  }, [loadPortfolio])

  const loadInitialData = useCallback((signal: AbortSignal): Promise<void> => {
    if (initialLoadPromiseRef.current) return initialLoadPromiseRef.current
    setLoading(true)
    setPortfolioLoading(true)

    const run = (async () => {
      const coreData = await loadPortfolioPageCoreData({
        loadStocks: requestSignal => fetchAPI<Stock[]>('/stocks', { signal: requestSignal }),
        loadPortfolio: requestSignal => fetchAPI<PortfolioSummary>('/portfolio/summary?include_quotes=false&refresh_exchange_rates=false', { signal: requestSignal }),
      }, signal)

      if (signal.aborted) return

      // Publish local metadata immediately; market-data lanes update independently.
      const quoteMap: Record<string, QuoteResponse> = {}
      setStocks(coreData.stocks)
      setPortfolioRaw(coreData.portfolio)
      setQuotes(quoteMap)
      setKlineSummaries({})
      setPoolSuggestions({})
      setPriceAlertSummaryMap({})
      setPortfolio(mergePortfolioQuotes(coreData.portfolio, quoteMap))
      const nextAccounts = coreData.portfolio.accounts.map(account => ({
        id: account.id,
        name: account.name,
        available_funds: account.available_funds,
        enabled: true,
      }))
      setAccounts(nextAccounts)
      setExpandedAccounts(new Set(nextAccounts.map(account => account.id)))
      setLoading(false)
      setPortfolioLoading(false)

      void loadPortfolioPageQuoteData({
        buildQuoteItems: buildQuoteItemsFrom,
        loadQuotes: requestQuotes,
      }, coreData.stocks, coreData.portfolio, signal).then(data => {
        if (signal.aborted) return
        setQuotes(toQuoteMap(data.quotes))
        if (data.quotes.length > 0) setLastRefreshTime(new Date())
      }).catch(error => {
        if (!signal.aborted) console.warn('Portfolio quotes unavailable:', error)
      })

      // FX refresh also runs independently of the metadata shell and quotes.
      void fetchAPI<PortfolioSummary>('/portfolio/summary?include_quotes=false', { signal }).then(data => {
        if (!signal.aborted) setPortfolioRaw(previous => previous ? { ...previous, exchange_rates: data.exchange_rates } : previous)
      }).catch(error => {
        if (!signal.aborted) console.warn('Portfolio exchange rates unavailable:', error)
      })

      void loadPortfolioPageBackgroundData({
        loadMarketStatus: refreshMarketStatus,
        buildQuoteItems: buildQuoteItemsFrom,
        loadSuggestions: requestSuggestions,
        loadPriceAlerts: requestPriceAlerts,
        loadKlines: requestKlineSummaries,
      }, coreData.stocks, coreData.portfolio, signal, {
        klines: data => setKlineSummaries(prev => ({ ...prev, ...data })),
        suggestions: setPoolSuggestions,
        priceAlerts: data => setPriceAlertSummaryMap(toPriceAlertSummaryMap(data)),
      }).catch(error => {
        if (!signal.aborted) console.warn('加载持仓页后台数据失败:', error)
      })
    })().catch(error => {
      if (!signal.aborted) console.error('加载持仓页面数据失败:', error)
    }).finally(() => {
      if (!signal.aborted) { setLoading(false); setPortfolioLoading(false) }
      initialLoadPromiseRef.current = null
    })

    initialLoadPromiseRef.current = run
    return run
  }, [refreshMarketStatus, requestKlineSummaries, requestPriceAlerts, requestQuotes, requestSuggestions])

  // Load news for specific stock or all watchlist
  const loadNews = useCallback(async (stockName?: string) => {
    setNewsLoading(true)
    try {
      const params = new URLSearchParams({ hours: '168', limit: '50' })  // 7天
      if (stockName) {
        // 直接传递股票名称，比代码更稳定
        params.set('names', stockName)
      }
      const newsData = await fetchAPI<NewsItem[]>(`/news?${params}`)
      setNews(newsData)
    } catch (e) {
      console.error('加载新闻失败:', e)
    } finally {
      setNewsLoading(false)
    }
  }, [])

  const openKlineDialog = useCallback((symbol: string, market: string, name?: string, hasPosition?: boolean) => {
    setKlineDialogSymbol(symbol)
    setKlineDialogMarket(market || 'CN')
    setKlineDialogName(name)
    setKlineDialogHasPosition(!!hasPosition)
    const m = market || 'CN'
    setKlineDialogInitialSummary(klineSummaries[`${m}:${symbol}`] || null)
    setKlineDialogOpen(true)
  }, [klineSummaries])

  const handledAssistantTargetRef = useRef<string | null>(null)
  useEffect(() => {
    const target = parseAssistantPortfolioTarget(searchParams)
    if (!target) {
      handledAssistantTargetRef.current = null
      return
    }
    const key = `${target.market}:${target.symbol}`
    if (handledAssistantTargetRef.current === key) return
    handledAssistantTargetRef.current = key
    openKlineDialog(target.symbol, target.market)
    const next = new URLSearchParams(searchParams)
    next.delete('view')
    next.delete('symbol')
    next.delete('market')
    setSearchParams(next, { replace: true })
  }, [openKlineDialog, searchParams, setSearchParams])

  // Open news dialog - pass stock name for more stable search
  const openNewsDialog = useCallback((stockName?: string) => {
    setNewsDialogSymbol(stockName || '')  // 存储名称用于 UI 显示
    setNewsDialogOpen(true)
    loadNews(stockName)
  }, [loadNews])

  const openStockDetail = useCallback((stockSymbol: string, stockMarket: string, stockName?: string, hasPosition?: boolean) => {
    // 非模态弹窗不会被遮罩挡住，所以"点另一个入口"会直接落到按钮上。
    // 这里显式关掉其它入口弹窗，切换只走一次渲染，不依赖 Radix 的外部点击关闭时序。
    setHistoryStock(null)
    setKlineDialogOpen(false)
    setInsightSymbol(stockSymbol)
    setInsightMarket(stockMarket || 'CN')
    setInsightName(stockName)
    setInsightHasPosition(!!hasPosition)
    setInsightOpen(true)
  }, [])

  /** 打开历史交易弹窗（关注/持仓桌面/持仓移动三个入口共用），同时关掉其它入口弹窗。 */
  const openTradeHistory = useCallback((symbol: string, name: string) => {
    setInsightOpen(false)
    setKlineDialogOpen(false)
    setHistoryStock({ symbol, name })
  }, [])

  const formatPreviewTime = (iso: string): string => {
    try {
      const d = new Date(iso)
      if (isNaN(d.getTime())) return iso
      return d.toLocaleString(getCurrentLocale(), {
        timeZone: browserTimezone(),
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    } catch {
      return iso
    }
  }

  const effectiveSchedule = (agent: AgentConfig, stockAgent?: StockAgentInfo | null): string => {
    const local = (stockAgent?.schedule || '').trim()
    if (local) return local
    return (agent.schedule || '').trim()
  }

  // Refresh quotes only (decoupled from portfolio and scans)
  const handleRefresh = useCallback(async () => {
    if (tourQuoteBusy.current) return
    tourQuoteBusy.current = true
    try {
      await tour?.observeQuote()
      void refreshKlines()
    await Promise.all([
      refreshMarketStatus(),
      refreshQuotes(),
      loadPoolSuggestions(),
      loadPriceAlertSummaries(),
    ])
    } finally { tourQuoteBusy.current = false }
  }, [tour, loadPoolSuggestions, loadPriceAlertSummaries, refreshKlines, refreshMarketStatus, refreshQuotes])

  useEffect(() => {
    const controller = new AbortController()
    void loadInitialData(controller.signal)
    return () => {
      controller.abort()
      initialLoadPromiseRef.current = null
    }
  }, [loadInitialData])

  useEffect(() => {
    if (agentDialogStock) void loadConfigAsync()
  }, [agentDialogStock, loadConfigAsync])

  // Agent 配置弹窗：预览未来触发时间（用于自检工作日/周末语义）
  useEffect(() => {
    if (!agentDialogStock) return
    if (!agents || agents.length === 0) return

    const stockAgentMap = new Map((agentDialogStock.agents || []).map(a => [a.agent_name, a]))
    const schedules = new Map<string, { schedule: string; agent: string }>()
    for (const agent of agents) {
      if (agent.execution_mode === 'batch') continue
      const sa = stockAgentMap.get(agent.name)
      if (!sa) continue
      const eff = effectiveSchedule(agent, sa)
      if (eff) schedules.set(`${agent.name}|${agentDialogStock?.market}|${eff}`, { schedule: eff, agent: agent.name })
    }

    const toFetch = Array.from(schedules.keys()).filter(s => !schedulePreviewCache[s] && !schedulePreviewLoading[s])
    if (toFetch.length === 0) return

    let cancelled = false
    ;(async () => {
      // Mark loading
      setSchedulePreviewLoading(prev => {
        const next = { ...prev }
        for (const s of toFetch) next[s] = true
        return next
      })
      try {
        const pairs = await Promise.all(toFetch.map(async s => {
          try {
            const plan = schedules.get(s)!
            const p = await fetchAPI<SchedulePreview>(`/agents/schedule/preview?schedule=${encodeURIComponent(plan.schedule)}&agent_name=${encodeURIComponent(plan.agent)}&market=${agentDialogStock.market}&count=5`)
            return [s, p] as const
          } catch (e) {
            const msg = e instanceof Error ? e.message : stockT('stocksPage.messages.previewFailed')
            return [s, { error: msg }] as const
          }
        }))
        if (cancelled) return
        setSchedulePreviewCache(prev => ({ ...prev, ...Object.fromEntries(pairs) }))
      } finally {
        if (cancelled) return
        setSchedulePreviewLoading(prev => {
          const next = { ...prev }
          for (const s of toFetch) next[s] = false
          return next
        })
      }
    })()

    return () => { cancelled = true }
  }, [agentDialogStock, agents, schedulePreviewCache, schedulePreviewLoading])

  useQuoteRefresh(autoRefresh, refreshInterval, refreshQuotes)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowDropdown(false)
      }
      if (positionDropdownRef.current && !positionDropdownRef.current.contains(e.target as Node)) {
        setShowPositionDropdown(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // ========== Stock handlers ==========
  const doSearch = async (q: string, market: string = searchMarket) => {
    if (q.length < 1) { setSearchResults([]); setShowDropdown(false); return }
    setSearching(true)
    try {
      const marketParam = market ? `&market=${market}` : ''
      const results = await fetchAPI<SearchResult[]>(`/stocks/search?q=${encodeURIComponent(q)}${marketParam}`)
      setSearchResults(results)
      setShowDropdown(results.length > 0)
    } catch { setSearchResults([]) }
    finally { setSearching(false) }
  }

  const handleSearchInput = (value: string) => {
    setSearchQuery(value)
    clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => doSearch(value), 500)
  }

  const handleSearchMarketChange = (market: string) => {
    setSearchMarket(market)
    if (searchQuery) {
      doSearch(searchQuery, market)
    }
  }

  const refreshStockListCache = async () => {
    setRefreshingStockList(true)
    try {
      const result = await fetchAPI<{ count: number }>('/stocks/refresh-list', { method: 'POST' })
      toast(stockT('stocksPage.messages.refreshListDone', { count: result.count }), 'success')
      if (searchQuery) {
        doSearch(searchQuery)
      }
    } catch (e) {
      toast(stockT('stocksPage.messages.refreshFailed'), 'error')
    } finally {
      setRefreshingStockList(false)
    }
  }

  const selectStock = (item: SearchResult) => {
    setStockForm({ symbol: item.symbol, name: item.name, market: item.market, asset_type: item.asset_type || 'stock' })
    setSearchQuery(`${item.symbol} ${item.name}`)
    setShowDropdown(false)
  }

  const handleStockSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      const created = await stocksApi.create(stockForm)
      const item = { symbol: created.symbol, market: created.market }
      void requestQuotes([item]).then(rows => setQuotes(prev => ({ ...prev, ...toQuoteMap(rows) })))
      void loadNewStockSummary(item)
      setStockForm(emptyStockForm)
      setSearchQuery('')
      setShowStockForm(false)
      load()
      toast(stockT('stocksPage.messages.stockAdded'), 'success')
      await tour?.selectStock(created.id)
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.addStockFailed'), 'error')
    }
  }

  const hasAnyPositionForStockId = (id: number): boolean => {
    return (portfolio?.accounts || []).some(acc => (acc.positions || []).some(p => p.stock_id === id))
  }

  const removeFromWatchlist = async (stock: Stock) => {
    if (hasAnyPositionForStockId(stock.id)) {
      toast(stockT('stocksPage.messages.stockHasPosition'), 'error')
      return
    }

    setRemovingWatchStock(true)
    try {
      await stocksApi.remove(stock.id)
      toast(stockT('stocksPage.messages.stockDeleted'), 'success')
      setRemoveWatchStock(null)
      load()
      // 价格提醒/关联配置会随股票删除，刷新一次避免 UI 残留。
      loadPortfolio()
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.deleteFailed'), 'error')
    } finally {
      setRemovingWatchStock(false)
    }
  }

  // ========== Account handlers ==========
  const openAccountDialog = (account?: Account) => {
    if (account) {
      setAccountForm({ name: account.name, available_funds: account.available_funds.toString() })
      setEditAccountId(account.id)
    } else {
      setAccountForm(emptyAccountForm)
      setEditAccountId(null)
    }
    setAccountDialogOpen(true)
  }

  const handleAccountSubmit = async () => {
    try {
      const payload = {
        name: accountForm.name,
        available_funds: parseFloat(accountForm.available_funds) || 0,
      }
      if (editAccountId) {
        await fetchAPI(`/accounts/${editAccountId}`, { method: 'PUT', body: JSON.stringify(payload) })
      } else {
        await fetchAPI('/accounts', { method: 'POST', body: JSON.stringify(payload) })
      }
      setAccountDialogOpen(false)
      load()
      loadPortfolio()
      toast(editAccountId ? stockT('stocksPage.messages.accountUpdated') : stockT('stocksPage.messages.accountCreated'), 'success')
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.saveAccountFailed'), 'error')
    }
  }

  const handleDeleteAccount = async (id: number) => {
    if (!(await confirmAction(stockT('stocksPage.messages.deleteAccountConfirm'), { destructive: true }))) return
    try {
      await fetchAPI(`/accounts/${id}`, { method: 'DELETE' })
      load()
      loadPortfolio()
      toast(stockT('stocksPage.messages.accountDeleted'), 'success')
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.deleteAccountFailed'), 'error')
    }
  }

  // ========== Position handlers ==========
  const openPositionDialog = (accountId: number, position?: Position) => {
    setPositionDialogAccountId(accountId)
    setPositionSearchQuery('')
    setPositionSearchResults([])
    setShowPositionDropdown(false)
    if (position) {
      setPositionForm({
        account_id: accountId,
        stock_id: position.stock_id,
        cost_price: position.cost_price.toString(),
        quantity: position.quantity.toString(),
        invested_amount: position.invested_amount?.toString() || '',
        trading_style: position.trading_style || '',
        stock_symbol: position.symbol,
        stock_name: position.name,
        stock_market: position.market,
        stock_asset_type: position.asset_type || 'stock',
      })
      setEditPositionId(position.id)
    } else {
      setPositionForm({
        account_id: accountId,
        stock_id: 0,
        cost_price: '',
        quantity: '',
        invested_amount: '',
        trading_style: '',
        stock_symbol: '',
        stock_name: '',
        stock_market: 'CN',
        stock_asset_type: 'stock',
      })
      setEditPositionId(null)
    }
    setPositionDialogOpen(true)
  }

  const doPositionSearch = async (q: string, market: string = positionSearchMarket) => {
    if (q.length < 1) { setPositionSearchResults([]); setShowPositionDropdown(false); return }
    setPositionSearching(true)
    try {
      const marketParam = market ? `&market=${market}` : ''
      const results = await fetchAPI<SearchResult[]>(`/stocks/search?q=${encodeURIComponent(q)}${marketParam}`)
      setPositionSearchResults(results)
      setShowPositionDropdown(results.length > 0)
    } catch { setPositionSearchResults([]) }
    finally { setPositionSearching(false) }
  }

  const handlePositionSearchInput = (value: string) => {
    setPositionSearchQuery(value)
    clearTimeout(positionSearchTimer.current)
    positionSearchTimer.current = setTimeout(() => doPositionSearch(value), 500)
  }

  const handlePositionSearchMarketChange = (market: string) => {
    setPositionSearchMarket(market)
    if (positionSearchQuery) {
      doPositionSearch(positionSearchQuery, market)
    }
  }

  const selectPositionStock = (item: SearchResult) => {
    // 检查是否已有此股票
    const existing = stocks.find(s => s.symbol === item.symbol && s.market === item.market)
    setPositionForm({
      ...positionForm,
      stock_id: existing?.id || 0,
      stock_symbol: item.symbol,
      stock_name: item.name,
      stock_market: item.market,
      stock_asset_type: existing?.asset_type || item.asset_type || 'stock',
    })
    setPositionSearchQuery(`${item.symbol} ${item.name}`)
    setShowPositionDropdown(false)
  }

  const handlePositionSubmit = async () => {
    try {
      let stockId = positionForm.stock_id
      let createdStock: QuoteRequestItem | undefined

      // 如果是新增且股票不在自选中，先添加到自选
      if (!editPositionId && !stockId && positionForm.stock_symbol) {
        try {
          const newStock = await fetchAPI<Stock>('/stocks', {
            method: 'POST',
            body: JSON.stringify({
              symbol: positionForm.stock_symbol,
              name: positionForm.stock_name,
              market: positionForm.stock_market,
              asset_type: positionForm.stock_asset_type,
            })
          })
          stockId = newStock.id
          createdStock = { symbol: newStock.symbol, market: newStock.market }
          load() // 刷新股票列表
        } catch {
          // 股票可能已存在，尝试获取（兼容并发创建/历史数据）。
          try {
            const existingStocks = await fetchAPI<Stock[]>('/stocks')
            const existing = existingStocks.find(s => s.symbol === positionForm.stock_symbol && s.market === positionForm.stock_market)
            if (existing) {
              stockId = existing.id
            } else {
              toast(stockT('stocksPage.messages.addStockFailed'), 'error')
              return
            }
          } catch (e) {
            toast(e instanceof Error ? e.message : stockT('stocksPage.messages.addStockFailed'), 'error')
            return
          }
        }
      }

      const payload = {
        account_id: positionForm.account_id,
        stock_id: stockId,
        cost_price: parseFloat(positionForm.cost_price),
        quantity: parseInt(positionForm.quantity),
        invested_amount: positionForm.invested_amount ? parseFloat(positionForm.invested_amount) : null,
        trading_style: positionForm.trading_style,  // 空字符串表示清空
      }
      if (editPositionId) {
        await fetchAPI(`/positions/${editPositionId}`, { method: 'PUT', body: JSON.stringify(payload) })
      } else {
        await fetchAPI('/positions', { method: 'POST', body: JSON.stringify(payload) })
      }
      const existingStock = stocks.find(stock => stock.id === stockId)
      if (existingStock && (existingStock.asset_type || 'stock') !== positionForm.stock_asset_type) {
        const updatedStock = await fetchAPI<Stock>(`/stocks/${stockId}`, {
          method: 'PUT', body: JSON.stringify({ asset_type: positionForm.stock_asset_type }),
        })
        setStocks(previous => previous.map(stock => stock.id === stockId ? updatedStock : stock))
      }
      setPositionDialogOpen(false)
      if (createdStock) void loadNewStockSummary(createdStock)
      loadPortfolio()
      toast(editPositionId ? stockT('stocksPage.messages.positionUpdated') : stockT('stocksPage.messages.positionAdded'), 'success')
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.savePositionFailed'), 'error')
    }
  }

  const handleDeletePosition = async (id: number) => {
    if (!(await confirmAction(stockT('stocksPage.messages.deletePositionConfirm'), { destructive: true }))) return
    try {
      await fetchAPI(`/positions/${id}`, { method: 'DELETE' })
      loadPortfolio()
      toast(stockT('stocksPage.messages.positionDeleted'), 'success')
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.deletePositionFailed'), 'error')
    }
  }

  // ========== Agent handlers ==========
  const toggleAgent = async (stock: Stock, agentName: string) => {
    try {
      const current = stock.agents || []
      const isAssigned = current.some(a => a.agent_name === agentName)
      const newAgents = isAssigned
        ? current.filter(a => a.agent_name !== agentName)
        : [...current, { agent_name: agentName, schedule: '', ai_model_id: null, notify_channel_ids: [] }]
      await fetchAPI(`/stocks/${stock.id}/agents`, { method: 'PUT', body: JSON.stringify({ agents: newAgents }) })
      load()
      setAgentDialogStock(prev => prev ? { ...prev, agents: newAgents } : null)
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.agentBindingFailed'), 'error')
    }
  }

  const triggerStockAgent = async (stockId: number, agentName: string) => {
    setTriggeringAgent(agentName)
    setRunningAgents(prev => ({ ...prev, [stockId]: agentName }))
    // 触发后立即关闭配置弹窗，避免多层弹窗干扰
    setAgentDialogStock(null)
    try {
      // 手动触发时跳过节流，方便测试
      const resp = await fetchAPI<{ result: AgentResult; success?: boolean; message?: string }>(
        `/stocks/${stockId}/agents/${agentName}/trigger?bypass_throttle=true`,
        { method: 'POST' }
      )
      const result = resp?.result
      if (result) {
        // 仅提示，不再弹出结果弹窗，避免干扰
        if (result.success === false) {
          toast(result.message || result.content || stockT('stocksPage.messages.notExecuted'), 'info')
          return
        }
        const isSkipped = !!result.skipped || /已跳过执行|非交易时段/.test(result.content || '')
        if (isSkipped) {
          toast(result.content || stockT('stocksPage.messages.nonTradingSkipped'), 'info')
        } else {
          toast(result.should_alert ? stockT('stocksPage.messages.suggested') : stockT('stocksPage.messages.noNeedAttention'), result.should_alert ? 'success' : 'info')
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : stockT('stocksPage.messages.triggerFailed')
      if (/非交易时段|跳过执行/.test(msg)) {
        toast(msg, 'info')
      } else {
        toast(msg, 'error')
      }
    } finally {
      setTriggeringAgent(null)
      setRunningAgents(prev => ({ ...prev, [stockId]: null }))
    }
  }

  const updateStockAgentModel = async (stock: Stock, agentName: string, modelId: number | null) => {
    try {
      const newAgents = (stock.agents || []).map(a =>
        a.agent_name === agentName ? { ...a, ai_model_id: modelId } : a
      )
      await fetchAPI(`/stocks/${stock.id}/agents`, { method: 'PUT', body: JSON.stringify({ agents: newAgents }) })
      load()
      setAgentDialogStock(prev => prev ? { ...prev, agents: newAgents } : null)
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.agentModelFailed'), 'error')
    }
  }

  const toggleStockAgentChannel = async (stock: Stock, agentName: string, channelId: number) => {
    try {
      const newAgents = (stock.agents || []).map(a => {
        if (a.agent_name !== agentName) return a
        const current = a.notify_channel_ids || []
        const newIds = current.includes(channelId)
          ? current.filter(id => id !== channelId)
          : [...current, channelId]
        return { ...a, notify_channel_ids: newIds }
      })
      await fetchAPI(`/stocks/${stock.id}/agents`, { method: 'PUT', body: JSON.stringify({ agents: newAgents }) })
      load()
      setAgentDialogStock(prev => prev ? { ...prev, agents: newAgents } : null)
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.agentChannelFailed'), 'error')
    }
  }

  const updateStockAgentSchedule = async (stock: Stock, agentName: string, schedule: string) => {
    try {
      const newAgents = (stock.agents || []).map(a =>
        a.agent_name === agentName ? { ...a, schedule } : a
      )
      await fetchAPI(`/stocks/${stock.id}/agents`, { method: 'PUT', body: JSON.stringify({ agents: newAgents }) })
      load()
      setAgentDialogStock(prev => prev ? { ...prev, agents: newAgents } : null)
    } catch (e) {
      toast(e instanceof Error ? e.message : stockT('stocksPage.messages.agentScheduleFailed'), 'error')
    }
  }

  // ========== Helpers ==========
  const formatMoney = (value: number) => {
    if (Math.abs(value) >= 10000) {
      return `${(value / 10000).toFixed(2)}${stockT('stocksPage.largeUnit')}`
    }
    return value.toFixed(2)
  }

  const marketLabel = (m: string) => m === 'CN' ? stockT('stocksPage.markets.cn') : m === 'HK' ? stockT('stocksPage.markets.hk') : m === 'US' ? stockT('stocksPage.markets.us') : m
  const quoteHint = (quote: { daily_move_status?: string; quote_date?: string | null }) => {
    const status = quote.daily_move_status
    const label = status && status !== 'current' ? stockT(`stocksPage.quoteStatus.${status}`) : ''
    const date = quote.quote_date ? stockT('stocksPage.quoteStatus.asOf', { date: quote.quote_date }) : ''
    return [label, date].filter(Boolean).join(' · ')
  }

  // 市场徽章样式和短标签
  const marketBadge = (m: string) => {
    if (m === 'HK') return { style: 'bg-orange-500/10 text-orange-600', label: stockT('stocksPage.markets.hkShort') }
    if (m === 'US') return { style: 'bg-green-500/10 text-green-600', label: stockT('stocksPage.markets.usShort') }
    return { style: 'bg-blue-500/10 text-blue-600', label: 'A' }
  }

  // 保留原始精度显示价格（不强制截断小数位）
  const formatPrice = (value: number) => {
    // 最多显示4位小数，去除末尾的0
    const formatted = value.toFixed(4).replace(/\.?0+$/, '')
    return formatted
  }

  const formatQuotePrice = (value: number, assetType?: 'stock' | 'etf', market?: string) => value.toFixed(assetType === 'etf' && market !== 'US' ? 3 : 2)

  const tradeStyleLabel = (style?: string | null) => {
    if (style === 'short') return stockT('stocksPage.messages.shortStyle')
    if (style === 'long') return stockT('stocksPage.messages.longStyle')
    if (style === 'swing') return stockT('stocksPage.messages.swingStyle')
    return ''
  }

  const formatTradeDay = (value?: string | null) => (value ? value.slice(0, 10) : '')

  // 获取股票的行情信息
  const getStockQuote = (quoteKey: string) => {
    return quotes[quoteKey] || null
  }

  const getPriceAlertSummary = (symbol: string, market: string) => {
    const key = `${String(market || 'CN').toUpperCase()}:${String(symbol || '').toUpperCase()}`
    return priceAlertSummaryMap[key] || { total: 0, enabled: 0 }
  }

  // 获取股票的建议信息（优先使用建议池，包含来源和时间信息）
  const getSuggestionForStock = (symbol: string, market: string): { suggestion: SuggestionInfo | null; kline: KlineSummary | null } => {
    const key = `${market || 'CN'}:${symbol}`
    // 优先使用建议池的建议（包含来源和时间信息）
    const poolSug =
      poolSuggestions[key] ||
      (() => {
        const fallback = poolSuggestions[symbol]
        if (!fallback) return null
        const fm = String(fallback.stock_market || '').toUpperCase()
        return fm && fm !== String(market || 'CN').toUpperCase() ? null : fallback
      })()
    if (poolSug) {
      const preloadedKline = klineSummaries[key] || null
      return {
        suggestion: {
          ...poolSug,
          id: poolSug.id,
          action: poolSug.action,
          action_label: poolSug.action_label,
          signal: poolSug.signal,
          reason: poolSug.reason,
          should_alert: poolSug.should_alert ?? (['alert', 'avoid', 'sell', 'reduce'].includes(poolSug.action)),
          agent_name: poolSug.agent_name,
          agent_label: poolSug.agent_label,
          created_at: poolSug.created_at,
          is_expired: poolSug.is_expired,
          prompt_context: poolSug.prompt_context,
          ai_response: poolSug.ai_response,
          meta: poolSug.meta,
        },
        // 优先使用本页并发预取的 kline 摘要，确保徽章与弹窗一致且免加载
        kline: preloadedKline,
      }
    }

    const ks = klineSummaries[key]
    if (ks) return { suggestion: null, kline: ks }

    return { suggestion: null, kline: null }
  }

  // 雷达评分只依赖技术摘要；文案不影响分数，用空翻译器避免重复取 i18n
  const radarScores = useMemo(() => {
    const map = new Map<string, number>()
    for (const [key, kline] of Object.entries(klineSummaries)) {
      if (!kline) continue
      map.set(key, buildKlineSuggestion(kline as any, true, () => '').score)
    }
    return map
  }, [klineSummaries])

  const radarScoreOf = useCallback((position: Position): number | null => {
    return radarScores.get(`${position.market || 'CN'}:${position.symbol}`) ?? null
  }, [radarScores])

  /** 可排序表头：点击切换排序，右侧显示方向箭头 */
  const renderSortableTh = (
    key: PositionSortKey,
    label: string,
    align: 'left' | 'right' | 'center' = 'right',
    widthClass = '',
  ) => {
    const active = positionSort?.key === key
    const alignCls = align === 'left' ? 'text-left' : align === 'center' ? 'text-center' : 'text-right'
    return (
      <th className={`${alignCls} ${widthClass} px-4 py-2 text-[11px] font-semibold text-muted-foreground`}>
        <div className="inline-flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => togglePositionSort(key)}
            className={`inline-flex items-center gap-0.5 select-none transition-colors hover:text-foreground ${active ? 'text-foreground' : ''}`}
            aria-sort={active ? (positionSort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            title={stockT('stocksPage.messages.sortHint')}
          >
            <span>{label}</span>
            <span className={`text-[9px] leading-none ${active ? '' : 'opacity-30'}`}>
              {active ? (positionSort!.dir === 'asc' ? '▲' : '▼') : '⇅'}
            </span>
          </button>
          <ColumnFilterButton
            columnKey={key}
            label={label}
            kind={positionFilterKind(key)}
            filter={positionFilters[key]}
            onChange={next => setPositionFilter(key, next)}
            options={key === 'symbol' ? positionSymbolOptions : undefined}
            stats={positionFilterKind(key) === 'number' ? positionStats[key] ?? null : null}
            decimals={POSITION_DECIMALS[key] ?? 2}
          />
        </div>
      </th>
    )
  }

  const renderWatchlistTh = (
    key: WatchlistSortKey,
    label: string,
    align: 'left' | 'right' | 'center' = 'right',
    widthClass = '',
  ) => {
    const active = watchlistSort?.key === key
    const alignCls = align === 'left' ? 'text-left' : align === 'center' ? 'text-center' : 'text-right'
    return (
      <th className={`${alignCls} ${widthClass} px-4 py-2 text-[11px] font-semibold text-muted-foreground`}>
        <div className="inline-flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => toggleWatchlistSort(key)}
            className={`inline-flex items-center gap-0.5 select-none transition-colors hover:text-foreground ${active ? 'text-foreground' : ''}`}
            aria-sort={active ? (watchlistSort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            title={stockT('stocksPage.messages.sortHint')}
          >
            <span>{label}</span>
            <span className={`text-[9px] leading-none ${active ? '' : 'opacity-30'}`}>
              {active ? (watchlistSort!.dir === 'asc' ? '▲' : '▼') : '⇅'}
            </span>
          </button>
          <ColumnFilterButton
            columnKey={key}
            label={label}
            kind={watchlistFilterKind(key)}
            filter={watchlistFilters[key]}
            onChange={next => setWatchlistFilter(key, next)}
            options={
              key === 'symbol' ? watchlistSymbolOptions
                : key === 'holding' ? ['持仓', '未持仓']
                  : key === 'style' ? watchlistStyleOptions
                    : undefined
            }
            stats={watchlistFilterKind(key) === 'number' ? watchlistStats[key] ?? null : null}
            decimals={WATCHLIST_DECIMALS[key] ?? 2}
          />
        </div>
      </th>
    )
  }

  const unpricedAccountIds = new Set(
    (portfolio?.accounts || [])
      .filter(account =>
        account.quotes_complete === false ||
        account.positions.some(position => !hasQuotePrice(position.current_price)),
      )
      .map(account => account.id),
  )
  const portfolioTotalsReady = unpricedAccountIds.size === 0

  const positionRatio = useMemo(() => {
    if (!portfolio || !portfolioTotalsReady) return null
    const mv = portfolio.total.total_market_value || 0
    const assets = portfolio.total.total_assets || 0
    const pct = assets > 0 ? (mv / assets * 100) : 0
    return { mv, assets, pct }
  }, [portfolio, portfolioTotalsReady])

  const positionsCount = useMemo(() => {
    return (portfolio?.accounts || []).reduce((acc, a) => acc + (a.positions?.length || 0), 0)
  }, [portfolio])

  const watchlistCount = useMemo(() => {
    return stocks.length
  }, [stocks])

  const positionByStockKey = useMemo(() => {
    const map = new Map<string, Position>()
    for (const account of portfolio?.accounts || []) {
      for (const position of account.positions || []) {
        map.set(`${position.market || 'CN'}:${position.symbol}`, position)
      }
    }
    return map
  }, [portfolio])

  const openPositionByStockKey = useMemo(() => {
    const map = new Map<string, WatchOpenPosition>()
    for (const position of watchOpenPositions) {
      map.set(`${(position.stock_market || 'CN').toUpperCase()}:${position.stock_symbol}`, position)
    }
    return map
  }, [watchOpenPositions])

  const watchTradeStats = useMemo(() => {
    const map = new Map<string, WatchTradeStats>()
    for (const trade of watchTrades) {
      const key = `${(trade.stock_market || 'CN').toUpperCase()}:${trade.stock_symbol}`
      const cur = map.get(key) || { pnl: 0, openedAt: null, closedAt: null, style: null }
      cur.pnl += Number(trade.pnl) || 0
      if (trade.opened_at && (!cur.openedAt || trade.opened_at < cur.openedAt)) cur.openedAt = trade.opened_at
      if (trade.closed_at && (!cur.closedAt || trade.closed_at > cur.closedAt)) cur.closedAt = trade.closed_at
      if (trade.trade_style) cur.style = trade.trade_style
      map.set(key, cur)
    }
    return map
  }, [watchTrades])

  const watchTxStats = useMemo(() => {
    const map = new Map<string, WatchTxStats>()
    for (const tx of watchTransactions) {
      const key = `${(tx.stock_market || 'CN').toUpperCase()}:${tx.stock_symbol}`
      const cur = map.get(key) || { buy: 0, sell: 0, firstAt: null, lastAt: null }
      if (tx.direction === 'sell') cur.sell += 1
      else {
        cur.buy += 1
        if (tx.trade_date && (!cur.firstAt || tx.trade_date < cur.firstAt)) cur.firstAt = tx.trade_date
      }
      if (tx.trade_date && (!cur.lastAt || tx.trade_date > cur.lastAt)) cur.lastAt = tx.trade_date
      map.set(key, cur)
    }
    return map
  }, [watchTransactions])

  const watchlistSortValue = (stock: Stock, key: WatchlistSortKey): number | string | null => {
    const market = (stock.market || 'CN').toUpperCase()
    const quoteKey = `${stock.market}:${stock.symbol}`
    const quote = getStockQuote(quoteKey)
    const position = positionByStockKey.get(`${stock.market || 'CN'}:${stock.symbol}`)
    const livePosition = openPositionByStockKey.get(`${market}:${stock.symbol}`)
    const stats = watchTradeStats.get(`${market}:${stock.symbol}`)
    const txStats = watchTxStats.get(`${market}:${stock.symbol}`)
    const held = !!position || !!livePosition
    switch (key) {
      case 'symbol':
        return stock.symbol
      case 'radar': {
        const { kline } = getSuggestionForStock(stock.symbol, stock.market)
        return kline ? buildKlineSuggestion(kline as any, held, () => '').score : null
      }
      case 'holding':
        return held ? 1 : 0
      case 'current_price':
        return quote?.current_price ?? null
      case 'change_pct':
        return quote?.change_pct ?? null
      case 'build_time':
        return (txStats?.buy || 0) > 0 ? (txStats?.firstAt || stats?.openedAt || null) : null
      case 'close_time':
        return held || (txStats?.buy || 0) === 0 ? null : (txStats?.lastAt || stats?.closedAt || null)
      case 'cumulative_pnl': {
        const hasPnl = !!stats || position?.pnl != null
        return hasPnl ? (stats?.pnl || 0) + (position?.pnl || 0) : null
      }
      case 'trade_count':
        return (txStats?.buy || 0) + (txStats?.sell || 0)
      case 'style': {
        const style = tradeStyleLabel(livePosition?.trade_style || position?.trading_style || stats?.style)
        return style || null
      }
    }
  }

  const compareWatchlistStocks = (a: Stock, b: Stock) => {
    if (!watchlistSort) return 0
    const sign = watchlistSort.dir === 'asc' ? 1 : -1
    const av = watchlistSortValue(a, watchlistSort.key)
    const bv = watchlistSortValue(b, watchlistSort.key)
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'number' && typeof bv === 'number') return sign * (av - bv)
    return sign * String(av).localeCompare(String(bv))
  }

  // ---- 列头过滤：持仓明细 + 关注列表 ----

  const allPositions = useMemo(
    () => (portfolio?.accounts || []).flatMap(account => account.positions),
    [portfolio],
  )

  /** 持仓过滤取值：雷达分和人民币市值是派生列，其余直接取字段 */
  const positionValueOf = (pos: Position, key: string): unknown => {
    if (key === 'symbol') return pos.symbol
    if (key === 'radar') return radarScoreOf(pos)
    if (key === 'market_value') return pos.market_value_cny ?? pos.market_value
    return (pos as unknown as Record<string, unknown>)[key]
  }

  /** 关注列表过滤取值：与排序口径一致；持仓列转成中文，多选列表才可读 */
  const watchlistValueOf = (stock: Stock, key: string): unknown => {
    if (key === 'holding') {
      const market = (stock.market || 'CN').toUpperCase()
      const held = !!positionByStockKey.get(`${stock.market || 'CN'}:${stock.symbol}`)
        || !!openPositionByStockKey.get(`${market}:${stock.symbol}`)
      return held ? '持仓' : '未持仓'
    }
    return watchlistSortValue(stock, key as WatchlistSortKey)
  }

  const positionStats = useMemo(
    () => computeColumnStatsMap(allPositions, positionFilters, POSITION_NUMERIC_KEYS, positionValueOf),
    // positionValueOf 依赖 radarScoreOf，后者已随 radarScores 变化
    [allPositions, positionFilters, radarScoreOf],
  )

  const watchlistStats = useMemo(
    () => computeColumnStatsMap(stocks, watchlistFilters, WATCHLIST_NUMERIC_KEYS, watchlistValueOf),
    // watchlistValueOf 依赖行情与交易摘要，这些变化时重算
    [stocks, watchlistFilters, watchlistSortValue],
  )

  const positionSymbolOptions = useMemo(() => allPositions.map(p => p.symbol), [allPositions])
  const watchlistSymbolOptions = useMemo(() => stocks.map(s => s.symbol), [stocks])
  const watchlistStyleOptions = useMemo(
    () => stocks.map(s => String(watchlistSortValue(s, 'style') ?? '')).filter(Boolean),
    [stocks, watchlistSortValue],
  )

  const setPositionFilter = useCallback((key: string, next: ColumnFilter | undefined) => {
    setPositionFilters(prev => mergeColumnFilter(prev, key, next))
  }, [])
  const setWatchlistFilter = useCallback((key: string, next: ColumnFilter | undefined) => {
    setWatchlistFilters(prev => mergeColumnFilter(prev, key, next))
  }, [])

  /** 关注列表过滤后的行集合：市场切换、仅提醒、列头过滤三者取交集 */
  const visibleWatchlist = useMemo(
    () => filterRows(stocks, watchlistFilters, watchlistValueOf)
      .filter(s => !stockListFilter || s.market === stockListFilter)
      .filter(stock => {
        if (tour?.active || !watchlistOnlyAlerts) return true
        const { suggestion } = getSuggestionForStock(stock.symbol, stock.market)
        return !!suggestion?.should_alert
      }),
    [stocks, watchlistFilters, stockListFilter, watchlistOnlyAlerts, tour, getSuggestionForStock],
  )

  const filteredPositionsOf = (list: Position[]) =>
    filterRows(list, positionFilters, positionValueOf)

  const toggleAccountExpanded = (id: number) => {
    setExpandedAccounts(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // 骨架屏：初始加载时显示
  if (loading) {
    return (
      <div>
        {/* Header Skeleton */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <Skeleton className="h-6 w-16 mb-2" />
            <Skeleton className="h-4 w-32" />
          </div>
          <div className="hidden md:flex items-center gap-3">
            <Skeleton className="h-9 w-24" />
            <Skeleton className="h-9 w-24" />
            <Skeleton className="h-9 w-24" />
          </div>
        </div>
        {/* Summary Cards Skeleton */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="card p-4">
              <Skeleton className="h-4 w-16 mb-2" />
              <Skeleton className="h-6 w-24" />
            </div>
          ))}
        </div>
        {/* Account List Skeleton */}
        <div className="space-y-4">
          {[...Array(2)].map((_, i) => (
            <div key={i} className="card">
              <div className="px-4 py-3 border-b border-border/50">
                <Skeleton className="h-5 w-32" />
              </div>
              <div className="divide-y divide-border/50">
                {[...Array(3)].map((_, j) => (
                  <div key={j} className="px-4 py-3 flex items-center gap-4">
                    <Skeleton className="h-4 w-16" />
                    <Skeleton className="h-4 w-24" />
                    <Skeleton className="h-4 w-16 ml-auto" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div>
      <FirstAnalysis />
      {/* Header */}
      <div className="flex flex-col gap-2 md:gap-3 mb-5 md:mb-6">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-[18px] md:text-[22px] font-bold text-foreground tracking-tight shrink-0">{stockT('stocksPage.messages.portfolio')}</h1>
          {/* Desktop buttons + controls */}
          <div className="hidden md:flex items-center gap-3">
            {/* Controls */}
            <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-accent/30">
              <div className="flex items-center gap-1.5">
                <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} className="scale-90" />
                <span className="text-[11px] text-muted-foreground">{stockT('stocksPage.autoRefresh')}</span>
                {autoRefresh && (
                  <Select value={refreshInterval.toString()} onValueChange={v => setRefreshInterval(parseInt(v))}>
                    <SelectTrigger className="h-6 w-14 text-[10px] px-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="10">10s</SelectItem>
                      <SelectItem value="30">30s</SelectItem>
                      <SelectItem value="60">{stockT('stocksPage.messages.everyMinutes', { minutes: 1 })}</SelectItem>
                      <SelectItem value="120">{stockT('stocksPage.messages.everyMinutes', { minutes: 2 })}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </div>
              {lastRefreshTime && (
                <>
                  <div className="w-px h-4 bg-border" />
                  <span className="text-[10px] text-muted-foreground/60">
                    {lastRefreshTime.toLocaleTimeString(getCurrentLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                  </span>
                </>
              )}
            </div>
            {/* Buttons */}
            <Button data-tour="refresh-quotes" variant="secondary" onClick={handleRefresh} disabled={quotesLoading || tour?.busy}>
              <RefreshCw className={`w-4 h-4 ${quotesLoading ? 'animate-spin' : ''}`} />
              {stockT('stocksPage.messages.refreshed')}
            </Button>
            <Button variant="secondary" onClick={() => openAccountDialog()}>
              <Building2 className="w-4 h-4" /> {stockT('stocksPage.messages.addAccount')}
            </Button>
            <Button variant="secondary" onClick={() => openManualTrade()}>
              <Plus className="w-4 h-4" /> 记一笔
            </Button>
            <Button data-tour="add-stock" onClick={() => { setStockForm(emptyStockForm); setSearchQuery(''); setShowStockForm(true) }}>
              <Plus className="w-4 h-4" /> {stockT('stocksPage.messages.addStock')}
            </Button>
          </div>
          {/* Mobile buttons */}
          <div className="flex md:hidden items-center gap-1.5">
            <Button data-tour="refresh-quotes" aria-label={stockT('stocksPage.messages.refreshed')} variant="secondary" size="sm" className="h-8 w-8 p-0" onClick={handleRefresh} disabled={quotesLoading || tour?.busy}>
              <RefreshCw className={`w-4 h-4 ${quotesLoading ? 'animate-spin' : ''}`} />
            </Button>
            <Button variant="secondary" size="sm" className="h-8 w-8 p-0" onClick={() => openAccountDialog()}>
              <Building2 className="w-4 h-4" />
            </Button>
            <Button variant="secondary" aria-label="记一笔" size="sm" className="h-8 w-8 p-0" onClick={() => openManualTrade()}>
              <Plus className="w-4 h-4" />
            </Button>
            <Button data-tour="add-stock" aria-label={stockT('stocksPage.messages.addStock')} size="sm" className="h-8 w-8 p-0" onClick={() => { setStockForm(emptyStockForm); setSearchQuery(''); setShowStockForm(true) }}>
              <Plus className="w-4 h-4" />
            </Button>
          </div>
        </div>

        {/* 移动端 row 2：市场状态 + 自动刷新 + 时间戳合并到同一行,横向滚动避免换行；桌面端只展示市场 pills (auto-refresh 在桌面顶部已展示) */}
        <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none -mx-1 px-1 md:flex-wrap md:overflow-visible">
          {marketStatus.length > 0 && <MarketCalendarStatus markets={marketStatus} labelMarket={marketLabel} />}
          {/* 移动端紧凑型自动刷新控件 */}
          <div className="flex md:hidden shrink-0 items-center gap-1 px-2 py-0.5 rounded-full bg-accent/30 ml-1">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} className="scale-75" />
            {autoRefresh ? (
              <Select value={refreshInterval.toString()} onValueChange={v => setRefreshInterval(parseInt(v))}>
                <SelectTrigger className="h-5 w-12 text-[10px] px-1 border-0 bg-transparent">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="10">10s</SelectItem>
                  <SelectItem value="30">30s</SelectItem>
                  <SelectItem value="60">{stockT('stocksPage.messages.everyMinutes', { minutes: 1 })}</SelectItem>
                  <SelectItem value="120">{stockT('stocksPage.messages.everyMinutes', { minutes: 2 })}</SelectItem>
                </SelectContent>
              </Select>
            ) : (
              <span className="text-[10px] text-muted-foreground">{stockT('stocksPage.autoRefresh')}</span>
            )}
          </div>
          {lastRefreshTime && (
            <span className="md:hidden shrink-0 text-[10px] text-muted-foreground/60 font-mono ml-1">
              {lastRefreshTime.toLocaleTimeString(getCurrentLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
          )}
        </div>
      </div>

      {/* Portfolio Total Summary */}
      {portfolioLoading && !portfolio ? (
        // 首次加载时显示骨架屏
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="card p-4">
              <div className="flex items-center gap-2 mb-2">
                <Skeleton className="h-4 w-4 rounded" />
                <Skeleton className="h-3 w-12" />
              </div>
              <Skeleton className="h-6 w-20" />
            </div>
          ))}
        </div>
      ) : portfolio ? (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-6">
          <div className="card p-4">
            <div className="flex items-center gap-2 text-muted-foreground mb-1">
              <TrendingUp className="w-4 h-4" />
              <span className="text-[12px]">{stockT('stocksPage.messages.totalMarketValue')}</span>
            </div>
            <div className="text-[20px] font-bold text-foreground font-mono">
              {portfolioTotalsReady ? formatMoney(portfolio.total.total_market_value) : '--'}
            </div>
          </div>
          <div className="card p-4">
            <div className="flex items-center gap-2 text-muted-foreground mb-1">
              {portfolio.total.total_pnl >= 0 ? (
                <ArrowUpRight className={`w-4 h-4 ${marketSignTextClass(portfolioTotalsReady ? portfolio.total.total_pnl : null)}`} />
              ) : (
                <ArrowDownRight className={`w-4 h-4 ${marketSignTextClass(portfolioTotalsReady ? portfolio.total.total_pnl : null)}`} />
              )}
              <span className="text-[12px]">{stockT('stocksPage.messages.totalPnl')}</span>
            </div>
            <div className={`text-[20px] font-bold font-mono ${marketSignTextClass(portfolioTotalsReady ? portfolio.total.total_pnl : null)}`}>
              {portfolioTotalsReady ? `${portfolio.total.total_pnl >= 0 ? '+' : ''}${formatMoney(portfolio.total.total_pnl)}` : '--'}
              {portfolioTotalsReady && <span className="block text-[13px] md:inline md:ml-1.5">
                ({portfolio.total.total_pnl_pct >= 0 ? '+' : ''}{portfolio.total.total_pnl_pct.toFixed(2)}%)
              </span>}
            </div>
          </div>

          {(() => {
            const dayPnl = portfolio.total.total_daily_pnl
            const totalMv = portfolio.total.total_market_value
            const prevMv = totalMv - dayPnl
            const pct = prevMv > 0 ? (dayPnl / prevMv * 100) : 0
            const isUp = dayPnl >= 0
            return (
              <div className="card p-4">
                <div className="flex items-center gap-2 text-muted-foreground mb-1">
                  {isUp ? (
                    <ArrowUpRight className={`w-4 h-4 ${marketSignTextClass(portfolioTotalsReady ? dayPnl : null)}`} />
                  ) : (
                    <ArrowDownRight className={`w-4 h-4 ${marketSignTextClass(portfolioTotalsReady ? dayPnl : null)}`} />
                  )}
                  <span className="text-[12px]">{stockT('stocksPage.messages.todayPnl')}</span>
                </div>
                <div className={`text-[20px] font-bold font-mono ${marketSignTextClass(portfolioTotalsReady ? dayPnl : null)}`}>
                  {portfolioTotalsReady ? `${isUp ? '+' : ''}${formatMoney(dayPnl)}` : '--'}
                  {portfolioTotalsReady && <span className="block text-[13px] md:inline md:ml-1.5">({pct >= 0 ? '+' : ''}{pct.toFixed(2)}%)</span>}
                </div>
              </div>
            )
          })()}

          <div className="card p-4">
            <div className="flex items-center gap-2 text-muted-foreground mb-1">
              <Wallet className="w-4 h-4" />
              <span className="text-[12px]">{stockT('stocksPage.messages.availableFundsShort')}</span>
            </div>
            <div className="text-[20px] font-bold text-foreground font-mono">
              {formatMoney(portfolio.total.available_funds)}
            </div>
          </div>
          <div className="card p-4">
            <div className="flex items-center gap-2 text-muted-foreground mb-1">
              <PiggyBank className="w-4 h-4" />
              <span className="text-[12px]">{stockT('stocksPage.messages.totalAssets')}</span>
            </div>
            <div className="text-[20px] font-bold text-foreground font-mono">
              {portfolioTotalsReady ? formatMoney(portfolio.total.total_assets) : '--'}
            </div>
          </div>

          <div className="card p-4">
            <div className="flex items-center gap-2 text-muted-foreground mb-1">
              <Bell className="w-4 h-4" />
              <span className="text-[12px]">{stockT('stocksPage.messages.positionRatio')}</span>
            </div>
            <div className="text-[20px] font-bold text-foreground font-mono">
              {positionRatio ? `${positionRatio.pct.toFixed(1)}%` : '--'}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground line-clamp-1">
              {positionRatio ? stockT('stocksPage.messages.positionValueSummary', { value: formatMoney(positionRatio.mv), assets: formatMoney(positionRatio.assets) }) : stockT('stocksPage.messages.empty')}
            </div>
          </div>
        </div>
      ) : null}

      {/* Tabs: Positions / Watchlist */}
      <div className="mb-4">
        <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-accent/30">
          <button
            onClick={() => setViewTab('positions')}
            className={`px-3 py-1.5 rounded-md text-[12px] transition-colors ${
              viewTab === 'positions'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {stockT('stocksPage.messages.portfolio')} <span className="ml-1 font-mono text-[11px] opacity-70">{positionsCount}</span>
          </button>
          <button
            onClick={() => setViewTab('watchlist')}
            className={`px-3 py-1.5 rounded-md text-[12px] transition-colors ${
              viewTab === 'watchlist'
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {stockT('stocksPage.messages.watch')} <span className="ml-1 font-mono text-[11px] opacity-70">{watchlistCount}</span>
          </button>
        </div>
      </div>

      {/* Add Stock Dialog */}
      <Dialog open={showStockForm} onOpenChange={(open) => { setShowStockForm(open); if (!open) { setSearchQuery(''); setSearchMarket('') } }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{stockT('stocksPage.messages.addToWatchlistTitle')}</DialogTitle>
            <DialogDescription>{stockT('stocksPage.messages.addToWatchlistDescription')}</DialogDescription>
          </DialogHeader>
          <div data-tour-instructions />
          <form data-tour="stock-form" onSubmit={handleStockSubmit}>
            <div className="relative" ref={dropdownRef}>
              <div className="flex items-center gap-2 mb-2">
                <Label className="mb-0">{stockT('stocksPage.messages.searchStock')}</Label>
                <div className="flex items-center gap-1">
                  {[
                    { value: '', label: stockT('stocksPage.markets.all') },
                    { value: 'CN', label: stockT('stocksPage.markets.cn') },
                    { value: 'HK', label: stockT('stocksPage.markets.hk') },
                    { value: 'US', label: stockT('stocksPage.markets.us') },
                  ].map(opt => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => handleSearchMarketChange(opt.value)}
                      className={`text-[11px] px-2 py-0.5 rounded transition-colors ${
                        searchMarket === opt.value
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-accent/50 text-muted-foreground hover:bg-accent'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={refreshStockListCache}
                  disabled={refreshingStockList}
                  className="text-[10px] text-muted-foreground hover:text-foreground transition-colors ml-2"
                  title={stockT('stocksPage.messages.searchRefreshHint')}
                >
                  {refreshingStockList ? (
                    <span className="flex items-center gap-1">
                      <RefreshCw className="w-3 h-3 animate-spin" /> {stockT('stocksPage.messages.refreshing')}
                    </span>
                  ) : (
                    <span className="flex items-center gap-1">
                      <RefreshCw className="w-3 h-3" /> {stockT('stocksPage.messages.refreshList')}
                    </span>
                  )}
                </button>
              </div>
              <div className="relative">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground/50" />
                <Input
                  value={searchQuery}
                  onChange={e => handleSearchInput(e.target.value)}
                  onFocus={() => searchResults.length > 0 && setShowDropdown(true)}
                  placeholder={stockT('stocksPage.messages.searchPlaceholder', { example: searchMarket === 'HK' ? '00700 / 02800' : searchMarket === 'US' ? 'AAPL / SPY' : '600519 / 510300' })}
                  className="pl-10"
                  autoComplete="off"
                />
                {searching && <span className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />}
              </div>
              {showDropdown && (
                <div className="relative w-full mt-2 max-h-64 overflow-auto overscroll-contain scrollbar card shadow-lg">
                  {searchResults.map(item => (
                    <button
                      key={`${item.market}-${item.symbol}`}
                      type="button"
                      onClick={() => selectStock(item)}
                      className="w-full flex items-center gap-3 px-4 py-3 text-[13px] hover:bg-accent/50 text-left transition-colors"
                    >
                      <span className="font-mono text-muted-foreground text-[12px] w-14">{item.symbol}</span>
                      <span className="flex-1 font-medium text-foreground">{item.name}</span>
                      {item.asset_type === 'etf' && <Badge variant="secondary">{stockT('stocksPage.assetTypes.etf')}</Badge>}
                      <Badge variant="secondary">{marketLabel(item.market)}</Badge>
                    </button>
                  ))}
                </div>
              )}
              {stockForm.symbol && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <Badge><span className="font-mono">{stockForm.symbol}</span> {stockForm.name}</Badge>
                  <Badge variant="secondary">{marketLabel(stockForm.market)}</Badge>
                  <Select value={stockForm.asset_type} onValueChange={value => setStockForm({ ...stockForm, asset_type: value as 'stock' | 'etf' })}>
                    <SelectTrigger aria-label={stockT('stocksPage.assetTypes.label')} className="w-28 h-8"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="stock">{stockT('stocksPage.assetTypes.stock')}</SelectItem>
                      <SelectItem value="etf">{stockT('stocksPage.assetTypes.etf')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
            <div className="mt-6 flex items-center gap-3 justify-end">
              <Button type="button" variant="ghost" onClick={() => { setShowStockForm(false); setSearchQuery('') }}>{stockT('stocksPage.messages.cancel')}</Button>
              <Button type="submit" disabled={!stockForm.symbol}>{stockT('stocksPage.messages.confirmAdd')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Accounts & Positions */}
      {viewTab === 'positions' && (
        portfolio && portfolio.accounts.length === 0 ? (
          <div className="card flex flex-col items-center justify-center py-20">
            <div className="w-14 h-14 rounded-xl bg-primary/10 flex items-center justify-center mb-4">
              <Building2 className="w-6 h-6 text-primary" />
            </div>
            <p className="text-[15px] font-semibold text-foreground">{stockT('stocksPage.messages.noAccount')}</p>
            <p className="text-[13px] text-muted-foreground mt-1.5">{stockT('stocksPage.messages.createFirstAccount')}</p>
          </div>
        ) : (
          <div className="space-y-4">
            {portfolio?.accounts.map(account => (
              <div key={account.id} className="card overflow-hidden">
              {/* Account Header */}
              <div
                className="flex flex-col gap-2 p-3 md:min-h-[68px] md:flex-row md:items-center md:justify-between md:p-4 cursor-pointer hover:bg-accent/30 transition-colors"
                onClick={() => toggleAccountExpanded(account.id)}
              >
                <div className="flex items-center gap-2 md:gap-3">
                  {expandedAccounts.has(account.id) ? (
                    <ChevronDown className="w-4 h-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="w-4 h-4 text-muted-foreground" />
                  )}
                  <Building2 className="w-4 h-4 text-primary" />
                  <span className="text-[14px] md:text-[15px] font-semibold text-foreground">{account.name}</span>
                  <span className="text-[11px] md:text-[12px] text-muted-foreground">
                    {stockT('stocksPage.messages.positionCount', { count: account.positions.length })}
                  </span>
                </div>
                <div className="flex items-center justify-between md:justify-end gap-2 md:gap-6 pl-6 md:pl-0">
                  <div className="flex items-center gap-2.5 md:gap-6 min-w-0">
                    <div className="text-left md:text-right">
                      <div className="text-[10px] md:text-[11px] text-muted-foreground">{stockT('stocksPage.messages.marketValue')}</div>
                      <div className="text-[12px] md:text-[13px] font-mono font-medium whitespace-nowrap">{unpricedAccountIds.has(account.id) ? '--' : formatMoney(account.total_market_value)}</div>
                    </div>
                    <div className="text-left md:text-right">
                      <div className="text-[10px] md:text-[11px] text-muted-foreground">{stockT('stocksPage.messages.pnl')}</div>
                      <div className={`text-[12px] md:text-[13px] font-mono font-medium whitespace-nowrap ${marketSignTextClass(unpricedAccountIds.has(account.id) ? null : account.total_pnl)}`}>
                        {unpricedAccountIds.has(account.id) ? '--' : `${account.total_pnl >= 0 ? '+' : ''}${formatMoney(account.total_pnl)}`}
                        {!unpricedAccountIds.has(account.id) && <span className="text-[10px] md:text-[11px] ml-1 hidden md:inline">({account.total_pnl_pct >= 0 ? '+' : ''}{account.total_pnl_pct.toFixed(2)}%)</span>}
                      </div>
                    </div>
                    <div className="text-left md:text-right">
                      <div className="text-[10px] md:text-[11px] text-muted-foreground">{stockT('stocksPage.messages.today')}</div>
                      <div className={`text-[12px] md:text-[13px] font-mono font-medium whitespace-nowrap ${marketSignTextClass(unpricedAccountIds.has(account.id) ? null : account.total_daily_pnl)}`}>
                        {unpricedAccountIds.has(account.id) ? '--' : `${account.total_daily_pnl >= 0 ? '+' : ''}${formatMoney(account.total_daily_pnl)}`}
                      </div>
                    </div>
                    <div className="text-left md:text-right hidden sm:block">
                      <div className="text-[10px] md:text-[11px] text-muted-foreground">{stockT('stocksPage.messages.availableFundsShort')}</div>
                      <div className="text-[12px] md:text-[13px] font-mono whitespace-nowrap">{formatMoney(account.available_funds)}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-0 md:gap-1 shrink-0" onClick={e => e.stopPropagation()}>
                    <Button variant="ghost" size="icon" className="h-7 w-7 md:h-8 md:w-8" onClick={() => openPositionDialog(account.id)} aria-label={stockT('stocksPage.messages.addPosition')}>
                      <Plus className="w-3 md:w-3.5 h-3 md:h-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 md:h-8 md:w-8" title="资金变动记录" aria-label="资金变动记录" onClick={() => navigate(`/cash-flows?account_id=${account.id}`)}>
                      <Receipt className="w-3 md:w-3.5 h-3 md:h-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 md:h-8 md:w-8" aria-label={stockT('stocksPage.messages.editAccount')} onClick={() => openAccountDialog(accounts.find(a => a.id === account.id))}>
                      <Pencil className="w-3 md:w-3.5 h-3 md:h-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 md:h-8 md:w-8 hover:text-destructive" onClick={() => handleDeleteAccount(account.id)}>
                      <Trash2 className="w-3 md:w-3.5 h-3 md:h-3.5" />
                    </Button>
                  </div>
                </div>
              </div>

              {/* Positions */}
              {expandedAccounts.has(account.id) && (
                <div className="border-t border-border/30">
                  {account.positions.length === 0 ? (
                    <p className="text-[13px] text-muted-foreground text-center py-8">{stockT('stocksPage.messages.noPositions')}</p>
                  ) : (
                    <>
                      <div className="flex items-center justify-end px-4 pt-2">
                        <FilterSummary
                          shown={filteredPositionsOf(account.positions).length}
                          total={account.positions.length}
                          activeCount={countActiveFilters(positionFilters)}
                          onClear={() => setPositionFilters({})}
                        />
                      </div>
                      {/* Desktop Table */}
                      <div className="hidden md:block overflow-x-auto scrollbar">
                        <table className="w-full">
                          <thead>
                            <tr className="border-b border-border/30 bg-accent/20">
                              {renderSortableTh('symbol', stockT('stocksPage.messages.stock'), 'left', 'w-[1%] whitespace-nowrap')}
                              {renderSortableTh('radar', stockT('stocksPage.messages.radar'), 'left', 'w-[140px]')}
                              {renderSortableTh('current_price', stockT('stocksPage.messages.currentPrice'))}
                              {renderSortableTh('change_pct', stockT('stocksPage.messages.change'))}
                              {renderSortableTh('cost_price', stockT('stocksPage.messages.cost'))}
                              {renderSortableTh('quantity', stockT('stocksPage.messages.holding'))}
                              {renderSortableTh('market_value', stockT('stocksPage.messages.marketValue'))}
                              {renderSortableTh('pnl', stockT('stocksPage.messages.pnl'))}
                              {renderSortableTh('daily_pnl', stockT('stocksPage.messages.today'))}
                              <th className="text-center px-4 py-2 text-[11px] font-semibold text-muted-foreground">{stockT('stocksPage.messages.style')}</th>
                              <th className="text-left px-4 py-2 text-[11px] font-semibold text-muted-foreground">{stockT('stocksPage.messages.agent')}</th>
                              <th className="text-center px-4 py-2 text-[11px] font-semibold text-muted-foreground">{stockT('stocksPage.messages.actions')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sortPositions(filteredPositionsOf(account.positions), positionSort, radarScoreOf).map((pos, i) => {
                              const stock = stocks.find(s => s.id === pos.stock_id)
                              const badge = marketBadge(pos.market)
                              const isForeign = pos.market === 'HK' || pos.market === 'US'
                              const changeColor = marketSignTextClass(pos.change_pct)
                              const pnlColor = marketSignTextClass(pos.pnl)
                              return (
                                <tr
                                  key={pos.id}
                                  draggable={!positionSort && countActiveFilters(positionFilters) === 0}
                                  onDragStart={(e) => {
                                    positionDragSnapshotRef.current = portfolioRaw ? JSON.parse(JSON.stringify(portfolioRaw)) : null
                                    setDraggingPositionId(pos.id)
                                    setDraggingPositionAccountId(account.id)
                                    e.dataTransfer.effectAllowed = 'move'
                                  }}
                                  onDragOver={(e) => {
                                    e.preventDefault()
                                    e.dataTransfer.dropEffect = 'move'
                                    if (draggingPositionId != null && draggingPositionAccountId === account.id) {
                                      previewPositionReorder(account.id, draggingPositionId, pos.id)
                                    }
                                  }}
                                  onDrop={(e) => {
                                    e.preventDefault()
                                    if (draggingPositionId != null && draggingPositionAccountId === account.id) {
                                      commitPositionReorder(account.id)
                                    }
                                    setDraggingPositionId(null)
                                    setDraggingPositionAccountId(null)
                                    positionDragSnapshotRef.current = null
                                  }}
                                  onDragEnd={() => {
                                    setDraggingPositionId(null)
                                    setDraggingPositionAccountId(null)
                                    positionDragSnapshotRef.current = null
                                  }}
                                  className={`group hover:bg-accent/30 transition-colors ${i > 0 ? 'border-t border-border/20' : ''} ${draggingPositionId === pos.id ? 'opacity-60' : ''}`}
                                >
                                  <td className="whitespace-nowrap pl-4 pr-12 py-2.5">
                                    <span className={`text-[9px] px-1 py-0.5 rounded mr-1.5 ${badge.style}`}>{badge.label}</span>
                                    <button
                                      type="button"
                                      className="font-mono text-[12px] font-semibold text-foreground hover:text-primary hover:underline underline-offset-2"
                                      title={stockT('stocksPage.messages.tradeHistoryTitle')}
                                      onClick={() => { openTradeHistory(pos.symbol, pos.name); openKlinePanel(pos.symbol, pos.market, pos.name, true) }}
                                    >
                                      {pos.symbol}
                                    </button>
                                    <button
                                      className="ml-2.5 text-[12px] text-muted-foreground hover:text-primary"
                                      onClick={() => { openStockDetail(pos.symbol, pos.market, pos.name, true); openKlinePanel(pos.symbol, pos.market, pos.name, true) }}
                                    >
                                      {pos.name}
                                      {pos.asset_type === 'etf' && <Badge variant="secondary" className="ml-1">{stockT('stocksPage.assetTypes.etf')}</Badge>}
                                    </button>
                                  </td>
                                  <td className="px-4 py-2.5 align-middle">
                                    {(() => {
                                      const { suggestion, kline } = getSuggestionForStock(pos.symbol, pos.market)
                                      const score = radarScoreOf(pos)
                                      if (!suggestion && !kline && score == null) {
                                        return <span className="text-[10px] text-muted-foreground/50">-</span>
                                      }
                                      return (
                                        <div className="flex w-[104px] flex-col items-start gap-1">
                                          {(suggestion || kline) && (
                                            <SuggestionBadge
                                              suggestion={suggestion}
                                              stockName={pos.name}
                                              stockSymbol={pos.symbol}
                                              kline={kline}
                                              market={pos.market}
                                              hasPosition={true}
                                              compact
                                              sideBySide
                                              onRequestKline={() => openKlinePanel(pos.symbol, pos.market, pos.name, true)}
                                              onCloseClick={closeKlinePanel}
                                            />
                                          )}
                                          {score != null && (
                                            <span
                                              className={`text-[9px] font-mono ${marketSignTextClass(score)}`}
                                              title={stockT('stocksPage.messages.radarScoreHint')}
                                            >
                                              {stockT('stocksPage.messages.radarScore', { score: score > 0 ? `+${score}` : score })}
                                            </span>
                                          )}
                                        </div>
                                      )
                                    })()}
                                  </td>
                                  <td title={quoteHint(pos)} className={`px-4 py-2.5 text-right font-mono text-[12px] ${changeColor}`}>
                                    {hasQuotePrice(pos.current_price) ? <span>{formatQuotePrice(pos.current_price, pos.asset_type, pos.market)}{isForeign ? (pos.market === 'HK' ? ' HKD' : ' USD') : ''}</span> : '—'}
                                  </td>
                                  <td title={quoteHint(pos)} className={`px-4 py-2.5 text-right font-mono text-[12px] ${changeColor}`}>
                                    {pos.change_pct != null ? `${pos.change_pct >= 0 ? '+' : ''}${pos.change_pct.toFixed(2)}%` : '—'}
                                  </td>
                                  <td className="px-4 py-2.5 text-right font-mono text-[12px] text-muted-foreground">{formatPrice(pos.cost_price)}</td>
                                  <td className="px-4 py-2.5 text-right font-mono text-[12px] text-muted-foreground">{pos.quantity}</td>
                                  <td className="px-4 py-2.5 text-right font-mono text-[12px] text-muted-foreground">
                                    {pos.market_value != null ? (
                                      <div className="flex flex-col items-end">
                                        {isForeign ? (
                                          <>
                                            <span>{formatMoney(pos.market_value)} {pos.market === 'HK' ? 'HKD' : 'USD'}</span>
                                            {pos.market_value_cny && <span className="text-[10px] text-muted-foreground/60">≈{formatMoney(pos.market_value_cny)}</span>}
                                          </>
                                        ) : <span>{formatMoney(pos.market_value)}</span>}
                                      </div>
                                    ) : '—'}
                                  </td>
                                  <td className={`px-4 py-2.5 text-right font-mono text-[12px] ${pnlColor}`}>
                                    {pos.pnl != null ? (
                                      <div className="flex flex-col items-end">
                                        <span>{pos.pnl >= 0 ? '+' : ''}{formatMoney(pos.pnl)}</span>
                                        <span className="text-[10px] opacity-70">{pos.pnl_pct != null ? `${pos.pnl_pct >= 0 ? '+' : ''}${pos.pnl_pct.toFixed(2)}%` : ''}{isForeign && ' CNY'}</span>
                                      </div>
                                    ) : '—'}
                                  </td>
                                  <td className={`px-4 py-2.5 text-right font-mono text-[12px] ${marketSignTextClass(pos.daily_pnl)}`}>
                                    {pos.daily_pnl != null ? (
                                      <div className="flex flex-col items-end">
                                        <span>{pos.daily_pnl >= 0 ? '+' : ''}{formatMoney(pos.daily_pnl)}</span>
                                        <span className="text-[10px] opacity-70">{pos.daily_pnl_pct != null ? `${pos.daily_pnl_pct >= 0 ? '+' : ''}${pos.daily_pnl_pct.toFixed(2)}%` : ''}</span>
                                      </div>
                                    ) : '—'}
                                  </td>
                                  <td className="px-4 py-2.5 text-center">
                                    {pos.trading_style ? (
                                      <span className={`text-[10px] px-1.5 py-0.5 rounded ${pos.trading_style === 'short' ? 'bg-rose-500/10 text-rose-600' : pos.trading_style === 'long' ? 'bg-blue-500/10 text-blue-600' : 'bg-amber-500/10 text-amber-600'}`}>
                                        {pos.trading_style === 'short' ? stockT('stocksPage.messages.shortStyle') : pos.trading_style === 'long' ? stockT('stocksPage.messages.longStyle') : stockT('stocksPage.messages.swingStyle')}
                                      </span>
                                    ) : (
                                      <span className="text-[10px] text-muted-foreground/50">-</span>
                                    )}
                                  </td>
                                  <td className="px-4 py-2.5">
                                    {stock && (
                                      <button onClick={() => setAgentDialogStock(stock)} className="flex items-center gap-1.5 hover:opacity-70 transition-opacity">
                                        {stock.agents && stock.agents.length > 0 ? (
                                          <div className="flex items-center gap-1.5 flex-wrap">
                                            {stock.agents.map(sa => {
                                              const agent = agents.find(a => a.name === sa.agent_name)
                                              const isRunning = runningAgents[stock.id] === sa.agent_name
                                              return (
                                                <span key={sa.agent_name} className="inline-flex items-center gap-1">
                                                  <Badge variant="default" className="text-[10px]">{agentName(sa.agent_name, sa.display_name || agent?.display_name)}</Badge>
                                                  {isRunning && (
                                                    <span className="inline-flex items-center gap-1 text-[10px] text-amber-600">
                                                      <span className="w-3 h-3 border-2 border-current/30 border-t-current rounded-full animate-spin" />
                                                      {stockT('stocksPage.messages.executing')}
                                                    </span>
                                                  )}
                                                </span>
                                              )
                                            })}
                                          </div>
                                        ) : (
                                          <span className="text-[11px] text-muted-foreground/50 flex items-center gap-1"><Bot className="w-3 h-3" /> {stockT('stocksPage.messages.notConfigured')}</span>
                                        )}
                                      </button>
                                    )}
                                  </td>
                                  <td className="px-4 py-2.5 text-center">
                                    <div className="flex items-center justify-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                      {(() => { const { suggestion, kline } = getSuggestionForStock(pos.symbol, pos.market); return (!suggestion && !kline) ? (
                                        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openKlineDialog(pos.symbol, pos.market, pos.name, true)} title={stockT('stocksPage.messages.klineIndicator')}><BarChart3 className="w-3 h-3" /></Button>
                                      ) : null })()}
                                      <StockPriceAlertPanel
                                        mode="icon"
                                        stockId={pos.stock_id}
                                        symbol={pos.symbol}
                                        market={pos.market}
                                        stockName={pos.name}
                                        initialTotal={getPriceAlertSummary(pos.symbol, pos.market).total}
                                        initialEnabled={getPriceAlertSummary(pos.symbol, pos.market).enabled}
                                        onChanged={loadPriceAlertSummaries}
                                      />
                                      <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openNewsDialog(pos.name)} title={stockT('stocksPage.messages.relatedNews')}><Newspaper className="w-3 h-3" /></Button>
                                      <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-primary" title={stockT('stocksPage.messages.deepAnalysis')} onClick={() => openDeepAnalysis(pos.stock_id, pos.symbol, pos.name)}><Brain className="w-3 h-3" /></Button>
                                      <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-primary" title="记一笔" onClick={() => openManualTrade({ symbol: pos.symbol, name: pos.name, market: pos.market })}><Plus className="w-3 h-3" /></Button>
                                      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={stockT('stocksPage.messages.editPosition')} onClick={() => openPositionDialog(account.id, pos)}><Pencil className="w-3 h-3" /></Button>
                                      <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-destructive" onClick={() => handleDeletePosition(pos.id)}><Trash2 className="w-3 h-3" /></Button>
                                    </div>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>

                      {/* Mobile Cards */}
                      <div className="md:hidden divide-y divide-border/30">
                        {sortPositions(filteredPositionsOf(account.positions), positionSort, radarScoreOf).map(pos => {
                          const stock = stocks.find(s => s.id === pos.stock_id)
                          const badge = marketBadge(pos.market)
                          const changeColor = marketSignTextClass(pos.change_pct)
                          const pnlColor = marketSignTextClass(pos.pnl)
                          return (
                            <div
                              key={pos.id}
                              draggable={!positionSort && countActiveFilters(positionFilters) === 0}
                              onDragStart={(e) => {
                                positionDragSnapshotRef.current = portfolioRaw ? JSON.parse(JSON.stringify(portfolioRaw)) : null
                                setDraggingPositionId(pos.id)
                                setDraggingPositionAccountId(account.id)
                                e.dataTransfer.effectAllowed = 'move'
                              }}
                              onDragOver={(e) => {
                                e.preventDefault()
                                e.dataTransfer.dropEffect = 'move'
                                if (draggingPositionId != null && draggingPositionAccountId === account.id) {
                                  previewPositionReorder(account.id, draggingPositionId, pos.id)
                                }
                              }}
                              onDrop={(e) => {
                                e.preventDefault()
                                if (draggingPositionId != null && draggingPositionAccountId === account.id) {
                                  commitPositionReorder(account.id)
                                }
                                setDraggingPositionId(null)
                                setDraggingPositionAccountId(null)
                                positionDragSnapshotRef.current = null
                              }}
                              onDragEnd={() => {
                                setDraggingPositionId(null)
                                setDraggingPositionAccountId(null)
                                positionDragSnapshotRef.current = null
                              }}
                              className={`p-3 hover:bg-accent/30 transition-colors ${draggingPositionId === pos.id ? 'opacity-60' : ''}`}
                            >
                              {/* Row 1: Stock info + Current price */}
                              <div className="flex items-center justify-between gap-2 mb-2">
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <span className={`shrink-0 text-[9px] px-1 py-0.5 rounded ${badge.style}`}>{badge.label}</span>
                                  <button
                                    type="button"
                                    className="shrink-0 font-mono text-[12px] font-semibold text-foreground hover:text-primary hover:underline underline-offset-2"
                                    title={stockT('stocksPage.messages.tradeHistoryTitle')}
                                    onClick={() => { openTradeHistory(pos.symbol, pos.name); openKlinePanel(pos.symbol, pos.market, pos.name, true) }}
                                  >
                                    {pos.symbol}
                                  </button>
                                  <button
                                    className="text-[12px] text-muted-foreground hover:text-primary truncate"
                                    onClick={() => { openStockDetail(pos.symbol, pos.market, pos.name, true); openKlinePanel(pos.symbol, pos.market, pos.name, true) }}
                                  >
                                    {pos.name}
                                    {pos.asset_type === 'etf' && <Badge variant="secondary" className="ml-1">{stockT('stocksPage.assetTypes.etf')}</Badge>}
                                  </button>
                                  {pos.trading_style && (
                                    <span className={`shrink-0 text-[9px] px-1 py-0.5 rounded ${pos.trading_style === 'short' ? 'bg-rose-500/10 text-rose-600' : pos.trading_style === 'long' ? 'bg-blue-500/10 text-blue-600' : 'bg-amber-500/10 text-amber-600'}`}>
                                      {pos.trading_style === 'short' ? stockT('stocksPage.messages.shortStyleLabel') : pos.trading_style === 'long' ? stockT('stocksPage.messages.longStyleLabel') : stockT('stocksPage.messages.swingStyleLabel')}
                                    </span>
                                  )}
                                </div>
                                <div title={quoteHint(pos)} className={`font-mono text-[13px] font-medium whitespace-nowrap shrink-0 ${changeColor}`}>
                                  {hasQuotePrice(pos.current_price) ? formatQuotePrice(pos.current_price, pos.asset_type, pos.market) : '—'}
                                  <span className="text-[11px] ml-1">{pos.change_pct != null ? `${pos.change_pct >= 0 ? '+' : ''}${pos.change_pct.toFixed(2)}%` : '—'}</span>
                                </div>
                              </div>
                              {/* Row 2 (Suggestion badge, dedicated row to avoid wrapping mess) */}
                              {(() => {
                                const { suggestion, kline } = getSuggestionForStock(pos.symbol, pos.market)
                                return (suggestion || kline) ? (
                                  <div className="mb-2">
                                    <SuggestionBadge
                                      suggestion={suggestion}
                                      stockName={pos.name}
                                      stockSymbol={pos.symbol}
                                      kline={kline}
                                      market={pos.market}
                                      hasPosition={true}
                                      sideBySide
                                      onRequestKline={() => openKlinePanel(pos.symbol, pos.market, pos.name, true)}
                                              onCloseClick={closeKlinePanel}
                                    />
                                  </div>
                                ) : null
                              })()}
                              {/* Row 3: Stats grid (4 cols, whitespace-nowrap to prevent "万" wrapping) */}
                              <div className="grid grid-cols-4 gap-2 text-[11px]">
                                <div className="min-w-0">
                                  <div className="text-[10px] text-muted-foreground">{stockT('stocksPage.messages.cost')}</div>
                                  <div className="font-mono text-foreground truncate" title={String(pos.cost_price)}>{formatPrice(pos.cost_price)}</div>
                                </div>
                                <div className="min-w-0">
                                  <div className="text-[10px] text-muted-foreground">{stockT('stocksPage.messages.quantity')}</div>
                                  <div className="font-mono text-foreground truncate" title={String(pos.quantity)}>{pos.quantity}</div>
                                </div>
                                <div className="min-w-0">
                                  <div className="text-[10px] text-muted-foreground">{stockT('stocksPage.messages.pnl')}</div>
                                  <div className={`font-mono whitespace-nowrap ${pnlColor}`}>
                                    {pos.pnl != null ? `${pos.pnl >= 0 ? '+' : ''}${formatMoney(pos.pnl)}` : '—'}
                                  </div>
                                  {pos.pnl_pct != null && (
                                    <div className={`text-[10px] font-mono ${pnlColor} opacity-80`}>
                                      {pos.pnl_pct >= 0 ? '+' : ''}{pos.pnl_pct.toFixed(2)}%
                                    </div>
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <div className="text-[10px] text-muted-foreground">{stockT('stocksPage.messages.today')}</div>
                                  <div className={`font-mono whitespace-nowrap ${marketSignTextClass(pos.daily_pnl)}`}>
                                    {pos.daily_pnl != null ? `${pos.daily_pnl >= 0 ? '+' : ''}${formatMoney(pos.daily_pnl)}` : '—'}
                                  </div>
                                </div>
                              </div>
                              {/* Row 4: Actions */}
                              <div className="flex items-center justify-between mt-2 pt-2 border-t border-border/20">
                                <div>
                                  {stock && stock.agents && stock.agents.length > 0 ? (
                                    <button onClick={() => setAgentDialogStock(stock)} className="flex items-center gap-1">
                                      {stock.agents.slice(0, 2).map(sa => {
                                        const agent = agents.find(a => a.name === sa.agent_name)
                                        const isRunning = runningAgents[stock.id] === sa.agent_name
                                        return (
                                          <span key={sa.agent_name} className="inline-flex items-center gap-1">
                                          <Badge variant="secondary" className="text-[9px]">{agentName(sa.agent_name, sa.display_name || agent?.display_name)}</Badge>
                                            {isRunning && (
                                              <span className="inline-flex items-center gap-1 text-[10px] text-amber-600">
                                                <span className="w-3 h-3 border-2 border-current/30 border-t-current rounded-full animate-spin" />
                                                {stockT('stocksPage.messages.executing')}
                                              </span>
                                            )}
                                          </span>
                                        )
                                      })}
                                    </button>
                                  ) : (
                                    <button onClick={() => stock && setAgentDialogStock(stock)} className="text-[10px] text-muted-foreground/50 flex items-center gap-1">
                                      <Bot className="w-3 h-3" /> {stockT('stocksPage.messages.agent')}
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-1">
                                  {(() => { const { suggestion, kline } = getSuggestionForStock(pos.symbol, pos.market); return (!suggestion && !kline) ? (
                                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openKlineDialog(pos.symbol, pos.market, pos.name, true)} title={stockT('stocksPage.messages.klineIndicator')}><BarChart3 className="w-3 h-3" /></Button>
                                  ) : null })()}
                                  <StockPriceAlertPanel
                                    mode="icon"
                                    stockId={pos.stock_id}
                                    symbol={pos.symbol}
                                    market={pos.market}
                                    stockName={pos.name}
                                    initialTotal={getPriceAlertSummary(pos.symbol, pos.market).total}
                                    initialEnabled={getPriceAlertSummary(pos.symbol, pos.market).enabled}
                                    onChanged={loadPriceAlertSummaries}
                                  />
                                  <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openNewsDialog(pos.name)}><Newspaper className="w-3 h-3" /></Button>
                                  <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-primary" title={stockT('stocksPage.messages.deepAnalysis')} onClick={() => openDeepAnalysis(pos.stock_id, pos.symbol, pos.name)}><Brain className="w-3 h-3" /></Button>
                                  <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-primary" title="记一笔" onClick={() => openManualTrade({ symbol: pos.symbol, name: pos.name, market: pos.market })}><Plus className="w-3 h-3" /></Button>
                                  <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={stockT('stocksPage.messages.editPosition')} onClick={() => openPositionDialog(account.id, pos)}><Pencil className="w-3 h-3" /></Button>
                                  <Button variant="ghost" size="icon" className="h-7 w-7 hover:text-destructive" onClick={() => handleDeletePosition(pos.id)}><Trash2 className="w-3 h-3" /></Button>
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        )
      )}

      {/* Watchlist */}
      {viewTab === 'watchlist' && (
        <div data-tour="watchlist" className="card overflow-hidden">
          {/* 标题栏与持仓账户头同构：同一套 padding/min-h/gap，分隔线交给下面内容区的 border-t */}
          <div className="flex flex-col gap-2 p-3 md:min-h-[68px] md:flex-row md:items-center md:justify-between md:p-4">
            {/* 与账户头同一套 gap，并用等宽空位顶替账户头的折叠箭头，使图标和标题都落在同一列 */}
            <div className="flex items-center gap-2 md:gap-3">
              <span aria-hidden className="w-4 shrink-0" />
              <Star className="w-4 h-4 shrink-0 text-primary" />
              <h3 className="text-[14px] md:text-[15px] font-semibold text-foreground">{stockT('stocksPage.messages.watchlist')}</h3>
            </div>
            <div className="flex items-center gap-2">
              {/* 仅预警是筛选项，和右侧市场筛选同属标题栏控件，放一起少占一行表格上方的空间 */}
              <button
                onClick={() => setWatchlistOnlyAlerts(!watchlistOnlyAlerts)}
                className={`text-[11px] px-2 py-0.5 rounded border transition-colors ${
                  watchlistOnlyAlerts
                    ? 'bg-rose-500/10 border-rose-500/30 text-rose-600'
                    : 'bg-accent/30 border-border/50 text-muted-foreground hover:border-rose-500/30'
                }`}
                title={stockT('stocksPage.messages.onlyAlerts')}
              >
                {stockT('stocksPage.messages.onlyAlerts')}
              </button>
              <div className="flex items-center gap-1">
                {[
                  { value: '', label: stockT('stocksPage.markets.all'), count: stocks.length },
                  { value: 'CN', label: stockT('stocksPage.markets.cn'), count: stocks.filter(s => s.market === 'CN').length },
                  { value: 'HK', label: stockT('stocksPage.markets.hk'), count: stocks.filter(s => s.market === 'HK').length },
                  { value: 'US', label: stockT('stocksPage.markets.us'), count: stocks.filter(s => s.market === 'US').length },
                ].map(opt => (
                  <button
                    key={opt.value}
                    onClick={() => setStockListFilter(opt.value)}
                    className={`text-[11px] px-2 py-0.5 rounded transition-colors ${
                      stockListFilter === opt.value
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-accent/50 text-muted-foreground hover:bg-accent'
                    }`}
                  >
                    {opt.label} ({opt.count})
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 内容区结构与持仓账户完全一致：border-t 分隔、FilterSummary 固定 px-4 pt-2、
              表格通栏（左右留白交给单元格），这样两边的表头起始位置才对得上 */}
          <div className="border-t border-border/30">
          {stocks.length === 0 ? (
            <div className="py-12 text-center">
              <div className="text-[13px] text-muted-foreground">{stockT('stocksPage.messages.noWatchlist')}</div>
              <div className="mt-2 text-[11px] text-muted-foreground/70">{stockT('stocksPage.messages.startAddWatchlist')}</div>
            </div>
          ) : (
            <>
            {/* 这一行必须常驻（无筛选时 FilterSummary 自身返回 null），靠 pt-2 撑出与持仓一致的 8px 间距 */}
            <div className="flex items-center justify-end px-4 pt-2">
              <FilterSummary
                shown={visibleWatchlist.length}
                total={stocks.length}
                activeCount={countActiveFilters(watchlistFilters)}
                onClear={() => setWatchlistFilters({})}
              />
            </div>
            <div className="overflow-x-auto scrollbar">
              <table className="w-full min-w-[960px]">
                <thead>
                  <tr className="border-b border-border/30 bg-accent/20">
                    {renderWatchlistTh('symbol', stockT('stocksPage.messages.stock'), 'left', 'w-[1%] whitespace-nowrap')}
                    {renderWatchlistTh('radar', stockT('stocksPage.messages.radar'), 'left', 'w-[140px]')}
                    {renderWatchlistTh('holding', stockT('stocksPage.messages.holding'), 'center')}
                    {renderWatchlistTh('current_price', stockT('stocksPage.messages.currentPrice'), 'right')}
                    {renderWatchlistTh('change_pct', stockT('stocksPage.messages.change'), 'right')}
                    {renderWatchlistTh('build_time', stockT('stocksPage.messages.buildTime'), 'center')}
                    {renderWatchlistTh('close_time', stockT('stocksPage.messages.closeTime'), 'center')}
                    {renderWatchlistTh('cumulative_pnl', stockT('stocksPage.messages.cumulativePnl'), 'right')}
                    {renderWatchlistTh('trade_count', stockT('stocksPage.messages.tradeCount'), 'center')}
                    {renderWatchlistTh('style', stockT('stocksPage.messages.style'), 'center')}
                    <th className="w-[184px] px-3 py-2 text-center text-[11px] font-semibold text-muted-foreground">{stockT('stocksPage.messages.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleWatchlist.length === 0 && (
                    <tr>
                      <td colSpan={11} className="py-12 text-center text-[13px] text-muted-foreground">没有符合当前过滤条件的记录。</td>
                    </tr>
                  )}
                  {visibleWatchlist
                    .sort((a, b) => watchlistSort
                      ? compareWatchlistStocks(a, b)
                      : Number(a.sort_order || 0) - Number(b.sort_order || 0) || a.id - b.id)
                    .map(stock => {
                      const quoteKey = `${stock.market}:${stock.symbol}`
                      const quote = getStockQuote(quoteKey)
                      const changeColor = marketSignTextClass(quote?.change_pct)
                      const { suggestion, kline } = getSuggestionForStock(stock.symbol, stock.market)
                      const position = positionByStockKey.get(quoteKey)
                      const livePosition = openPositionByStockKey.get(`${(stock.market || 'CN').toUpperCase()}:${stock.symbol}`)
                      const stats = watchTradeStats.get(`${(stock.market || 'CN').toUpperCase()}:${stock.symbol}`)
                      const txStats = watchTxStats.get(`${(stock.market || 'CN').toUpperCase()}:${stock.symbol}`)
                      const held = !!position || !!livePosition
                      const style = livePosition?.trade_style || position?.trading_style || stats?.style || ''
                      const cumulativePnl = (stats?.pnl || 0) + (position?.pnl || 0)
                      const hasPnl = !!stats || position?.pnl != null
                      const radarScore = kline ? buildKlineSuggestion(kline as any, held, () => '').score : null
                      const hasBuy = (txStats?.buy || 0) > 0
                      const openedAt = hasBuy ? (txStats?.firstAt || stats?.openedAt || null) : null
                      const closedAt = held || !hasBuy ? null : (txStats?.lastAt || stats?.closedAt || null)
                      const buyCount = txStats?.buy ?? 0
                      const sellCount = txStats?.sell ?? 0
                      return (
                        <tr
                          key={stock.id}
                          data-tour-stock={stock.id}
                          role={tour?.active && tour.step === 'stock' ? 'button' : undefined}
                          tabIndex={tour?.active && tour.step === 'stock' ? 0 : undefined}
                          onKeyDown={e => { if (tour?.active && tour.step === 'stock' && ['Enter', ' '].includes(e.key)) { e.preventDefault(); void tour.selectStock(stock.id) } }}
                          draggable={stockListFilter === '' && !watchlistOnlyAlerts && !watchlistSort && countActiveFilters(watchlistFilters) === 0}
                          onDragStart={(e) => {
                            if (stockListFilter !== '' || watchlistOnlyAlerts || watchlistSort || countActiveFilters(watchlistFilters) > 0) return
                            watchDragSnapshotRef.current = stocks
                            setDraggingWatchStockId(stock.id)
                            e.dataTransfer.effectAllowed = 'move'
                          }}
                          onDragOver={(e) => {
                            if (stockListFilter !== '' || watchlistOnlyAlerts || watchlistSort || countActiveFilters(watchlistFilters) > 0) return
                            e.preventDefault()
                            e.dataTransfer.dropEffect = 'move'
                            if (draggingWatchStockId != null) previewWatchlistReorder(draggingWatchStockId, stock.id)
                          }}
                          onDrop={(e) => {
                            if (stockListFilter !== '' || watchlistOnlyAlerts || watchlistSort || countActiveFilters(watchlistFilters) > 0) return
                            e.preventDefault()
                            if (draggingWatchStockId != null) commitWatchlistReorder()
                            setDraggingWatchStockId(null)
                            watchDragSnapshotRef.current = null
                          }}
                          onDragEnd={() => {
                            setDraggingWatchStockId(null)
                            watchDragSnapshotRef.current = null
                          }}
                          className={`group border-t border-border/20 ${draggingWatchStockId === stock.id ? 'opacity-60' : ''}`}
                          onClick={() => {
                            // 整行点击不再弹配置监控，只在引导流程里用于选中股票
                            if (tour?.active && tour.step === 'stock') void tour.selectStock(stock.id)
                          }}
                        >
                          <td className="whitespace-nowrap pl-4 pr-12 py-2.5">
                            <span className={`mr-1.5 rounded px-1 py-0.5 text-[9px] ${marketBadge(stock.market).style}`}>{marketBadge(stock.market).label}</span>
                            <button
                              type="button"
                              className="font-mono text-[12px] font-semibold text-foreground hover:text-primary hover:underline underline-offset-2"
                              title={stockT('stocksPage.messages.tradeHistoryTitle')}
                              onClick={(e) => { e.stopPropagation(); openTradeHistory(stock.symbol, stock.name); openKlinePanel(stock.symbol, stock.market, stock.name, held) }}
                            >
                              {stock.symbol}
                            </button>
                            <button
                              type="button"
                              className="ml-2.5 text-[12px] text-muted-foreground hover:text-primary"
                              onClick={(e) => { e.stopPropagation(); openStockDetail(stock.symbol, stock.market, stock.name, false); openKlinePanel(stock.symbol, stock.market, stock.name, held) }}
                            >
                              {stock.name}
                              {stock.asset_type === 'etf' && <Badge variant="secondary" className="ml-1">{stockT('stocksPage.assetTypes.etf')}</Badge>}
                            </button>
                          </td>
                          <td className="px-4 py-2.5 align-middle">
                            {(suggestion || kline || radarScore != null) ? (
                              <div className="flex w-[104px] flex-col items-start gap-1">
                                {(suggestion || kline) && (
                                  <SuggestionBadge
                                    suggestion={suggestion}
                                    stockName={stock.name}
                                    stockSymbol={stock.symbol}
                                    kline={kline}
                                    market={stock.market}
                                    hasPosition={held}
                                    compact
                                    sideBySide
                                    onRequestKline={() => openKlinePanel(stock.symbol, stock.market, stock.name, held)}
                                    onCloseClick={closeKlinePanel}
                                  />
                                )}
                                {radarScore != null && (
                                  <span className={`text-[9px] font-mono ${marketSignTextClass(radarScore)}`} title={stockT('stocksPage.messages.radarScoreHint')}>
                                    {stockT('stocksPage.messages.radarScore', { score: radarScore > 0 ? `+${radarScore}` : radarScore })}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-[10px] text-muted-foreground/50">—</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-center">
                            {held ? <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600">{stockT('stocksPage.messages.holding')}</span> : null}
                          </td>
                          <td title={quoteHint(quote || {})} className={`px-4 py-2.5 text-right font-mono text-[12px] ${changeColor}`}>
                            {hasQuotePrice(quote?.current_price) ? formatQuotePrice(quote!.current_price!, stock.asset_type, stock.market) : '—'}
                          </td>
                          <td className={`px-4 py-2.5 text-right font-mono text-[12px] ${changeColor}`}>
                            {quote?.change_pct != null ? `${quote.change_pct >= 0 ? '+' : ''}${quote.change_pct.toFixed(2)}%` : '—'}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-center font-mono text-[12px] text-muted-foreground">{hasBuy ? (formatTradeDay(openedAt) || '-') : ''}</td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-center font-mono text-[12px] text-muted-foreground">{!hasBuy ? '' : (held || !closedAt ? '-' : formatTradeDay(closedAt))}</td>
                          <td className={`px-4 py-2.5 text-right font-mono text-[12px] ${marketSignTextClass(cumulativePnl)}`}>
                            {!hasBuy ? '' : hasPnl ? `${cumulativePnl >= 0 ? '+' : ''}${formatMoney(cumulativePnl)}` : '-'}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-center font-mono text-[12px] text-muted-foreground">
                            {hasBuy ? `${sellCount}/${buyCount}` : ''}
                          </td>
                          <td className="px-4 py-2.5 text-center">
                            {style ? (
                              <span className={`rounded px-1.5 py-0.5 text-[10px] ${style === 'short' ? 'bg-rose-500/10 text-rose-600' : style === 'long' ? 'bg-blue-500/10 text-blue-600' : 'bg-amber-500/10 text-amber-600'}`}>
                                {tradeStyleLabel(style)}
                              </span>
                            ) : <span className="text-[10px] text-muted-foreground/50">—</span>}
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="flex items-center justify-end gap-0.5" onClick={(e) => e.stopPropagation()}>
                              <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => openKlineDialog(stock.symbol, stock.market, stock.name, held)} title={stockT('stocksPage.messages.klineIndicator')}>
                                <BarChart3 className="h-3 w-3" />
                              </Button>
                              <StockPriceAlertPanel
                                mode="icon"
                                stockId={stock.id}
                                symbol={stock.symbol}
                                market={stock.market}
                                stockName={stock.name}
                                initialTotal={getPriceAlertSummary(stock.symbol, stock.market).total}
                                initialEnabled={getPriceAlertSummary(stock.symbol, stock.market).enabled}
                                onChanged={loadPriceAlertSummaries}
                              />
                              <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => openNewsDialog(stock.name)} title={stockT('stocksPage.messages.relatedNews')}>
                                <Newspaper className="h-3 w-3" />
                              </Button>
                              <Button variant="ghost" size="icon" className="h-6 w-6 hover:text-primary" title={stockT('stocksPage.messages.deepAnalysis')} onClick={() => openDeepAnalysis(stock.id, stock.symbol, stock.name)}>
                                <Brain className="h-3 w-3" />
                              </Button>
                              <Button variant="ghost" size="icon" className="h-6 w-6 hover:text-primary" title="记一笔" onClick={() => openManualTrade({ symbol: stock.symbol, name: stock.name, market: stock.market })}>
                                <Plus className="h-3 w-3" />
                              </Button>
                              <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => openStockDetail(stock.symbol, stock.market, stock.name, false)} title={stockT('stocksPage.messages.detail')}>
                                <ExternalLink className="h-3 w-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className={`h-6 w-6 ${held ? 'cursor-not-allowed opacity-30' : 'hover:text-destructive'}`}
                                disabled={held}
                                onClick={() => { if (!held) setRemoveWatchStock(stock) }}
                                title={held ? stockT('stocksPage.messages.deleteStockFirst') : stockT('stocksPage.messages.deleteStock')}
                              >
                                <X className="h-3 w-3" />
                              </Button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                </tbody>
              </table>
            </div>
            </>
          )}
          </div>
        </div>
      )}

      {/* Kline Dialog */}
      <KlineSummaryDialog
        open={klineDialogOpen}
        onOpenChange={o => setKlineDialogOpen(o)}
        symbol={klineDialogSymbol}
        market={klineDialogMarket}
        stockName={klineDialogName}
        hasPosition={klineDialogHasPosition}
        initialSummary={klineDialogInitialSummary as any}
        sideBySide={sideLayout}
        onCloseClick={closeKlinePanel}
      />

      {/* 右侧 K 线面板：与左侧弹窗并排 */}
      <StockKlinePanel
        open={!!klinePanelTarget}
        symbol={klinePanelTarget?.symbol || ''}
        market={klinePanelTarget?.market || 'CN'}
        stockName={klinePanelTarget?.name}
        onClose={closeKlinePanel}
      />

      <StockInsightModal
        open={insightOpen}
        onOpenChange={o => setInsightOpen(o)}
        symbol={insightSymbol}
        market={insightMarket}
        stockName={insightName}
        hasPosition={insightHasPosition}
        sideBySide={sideLayout}
        onRequestKline={() => openKlinePanel(insightSymbol, insightMarket, insightName, insightHasPosition)}
        onCloseClick={closeKlinePanel}
      />

      {/* TradingAgents 深度分析弹窗 */}
      {deepAnalysisTarget && (
        <DeepAnalysisModal
          open={!!deepAnalysisTarget}
          onOpenChange={(open) => { if (!open) setDeepAnalysisTarget(null) }}
          stockId={deepAnalysisTarget.stockId}
          stockSymbol={deepAnalysisTarget.symbol}
          stockName={deepAnalysisTarget.name}
        />
      )}

      {/* Remove Watchlist Dialog */}
      <Dialog open={!!removeWatchStock} onOpenChange={(open) => { if (!open) setRemoveWatchStock(null) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{stockT('stocksPage.messages.deleteStock')}</DialogTitle>
            <DialogDescription>{stockT('stocksPage.messages.deleteStockDescription')}</DialogDescription>
          </DialogHeader>
          {removeWatchStock && (
            <div className="space-y-4 mt-2">
              <div className="rounded-lg border border-border/40 bg-accent/20 p-3">
                <div className="text-[13px] font-semibold text-foreground">
                  {removeWatchStock.name}
                  <span className="ml-2 font-mono text-[12px] text-muted-foreground">{removeWatchStock.symbol}</span>
                </div>
                <div className="mt-1 text-[12px] text-muted-foreground">
                  {hasAnyPositionForStockId(removeWatchStock.id)
                    ? stockT('stocksPage.messages.deleteStockWithPosition')
                    : stockT('stocksPage.messages.deleteStockWithoutPosition')}
                </div>
              </div>

              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setRemoveWatchStock(null)} disabled={removingWatchStock}>{stockT('stocksPage.messages.cancel')}</Button>
                <Button
                  variant="destructive"
                  onClick={() => removeFromWatchlist(removeWatchStock)}
                  disabled={removingWatchStock || hasAnyPositionForStockId(removeWatchStock.id)}
                >
                  {hasAnyPositionForStockId(removeWatchStock.id) ? stockT('stocksPage.messages.deleteStockFirst') : (removingWatchStock ? stockT('stocksPage.messages.processing') : stockT('stocksPage.messages.deleteStock'))}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AccountDialog open={accountDialogOpen} onOpenChange={setAccountDialogOpen} editing={!!editAccountId}
        value={accountForm} onChange={setAccountForm} onSubmit={handleAccountSubmit} />

      <PositionDialog
        positionDialogOpen={positionDialogOpen}
        setPositionDialogOpen={setPositionDialogOpen}
        editPositionId={editPositionId}
        positionForm={positionForm}
        setPositionForm={setPositionForm}
        accounts={accounts}
        positionDialogAccountId={positionDialogAccountId}
        positionSearchQuery={positionSearchQuery}
        setPositionSearchQuery={setPositionSearchQuery}
        positionSearchResults={positionSearchResults}
        setPositionSearchResults={setPositionSearchResults}
        showPositionDropdown={showPositionDropdown}
        setShowPositionDropdown={setShowPositionDropdown}
        positionSearchMarket={positionSearchMarket}
        setPositionSearchMarket={setPositionSearchMarket}
        positionSearching={positionSearching}
        positionDropdownRef={positionDropdownRef}
        handlePositionSearchMarketChange={handlePositionSearchMarketChange}
        handlePositionSearchInput={handlePositionSearchInput}
        selectPositionStock={selectPositionStock}
        handlePositionSubmit={handlePositionSubmit}
        marketBadge={marketBadge}
      />

      {/* Agent Assignment Dialog */}
      <Dialog open={!!agentDialogStock} onOpenChange={open => !open && setAgentDialogStock(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{stockT('stocksPage.messages.configureAgent')}</DialogTitle>
            <DialogDescription>
              {agentDialogStock?.name} ({agentDialogStock?.symbol})
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 mt-2">
            {agents.length === 0 ? (
              <p className="text-[13px] text-muted-foreground py-4 text-center">{stockT('stocksPage.messages.noAvailableAgents')}</p>
            ) : (
              agents.map(agent => {
                const stockAgent = agentDialogStock?.agents?.find(a => a.agent_name === agent.name)
                const isAssigned = !!stockAgent
                const isBatchMode = agent.execution_mode === 'batch'
                return (
                  <div key={agent.name} className="rounded-xl bg-accent/30 hover:bg-accent/50 transition-colors overflow-hidden">
                    <div className="flex items-center justify-between p-3.5">
                      <div className="flex items-center gap-3">
                        <div className={`w-2 h-2 rounded-full ${agent.enabled ? 'bg-emerald-500' : 'bg-border'}`} />
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-[13px] font-medium text-foreground">{agentName(agent.name, agent.display_name)}</span>
                            <Badge variant="secondary" className="text-[9px]">
                              {isBatchMode ? stockT('stocksPage.messages.batch') : stockT('stocksPage.messages.single')}
                            </Badge>
                          </div>
                          <p className="text-[11px] text-muted-foreground mt-0.5">{localizeAgentDescription(agent.name, agent.description, stockT)}</p>
                        </div>
                      </div>
                      <Switch
                        checked={isAssigned}
                        onCheckedChange={() => agentDialogStock && toggleAgent(agentDialogStock, agent.name)}
                        disabled={!agent.enabled}
                      />
                    </div>
                    {isAssigned && isBatchMode && (
                      <div className="px-3.5 pb-3.5 pt-0">
                        <p className="text-[11px] text-muted-foreground">
                          {stockT('stocksPage.messages.agentConfigHint')}
                          <a href={withBase('/agents')} className="text-primary hover:underline">{stockT('stocksPage.messages.configureAgent')}</a>
                        </p>
                      </div>
                    )}
                    {isAssigned && !isBatchMode && (
                      <div className="px-3.5 pb-3.5 pt-0 space-y-2.5">
                        {/* Schedule/Interval Select */}
                        <div className="flex items-center gap-2">
                          <Clock className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
                          <Select
                            value={stockAgent?.schedule || '__default__'}
                            onValueChange={val => agentDialogStock && updateStockAgentSchedule(agentDialogStock, agent.name, val === '__default__' ? '' : val)}
                          >
                            <SelectTrigger className="h-7 text-[11px] w-auto min-w-[140px] px-2.5 bg-accent/50 border-border/50">
                              <SelectValue placeholder={stockT('stocksPage.messages.executionInterval')} />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="__default__">{stockT('stocksPage.messages.followGlobal')}</SelectItem>
                              <SelectItem value="*/1 9-15 * * 1-5">{stockT('stocksPage.messages.everyMinutes', { minutes: 1 })}</SelectItem>
                              <SelectItem value="*/3 9-15 * * 1-5">{stockT('stocksPage.messages.everyMinutes', { minutes: 3 })}</SelectItem>
                              <SelectItem value="*/5 9-15 * * 1-5">{stockT('stocksPage.messages.everyMinutes', { minutes: 5 })}</SelectItem>
                              <SelectItem value="*/10 9-15 * * 1-5">{stockT('stocksPage.messages.everyMinutes', { minutes: 10 })}</SelectItem>
                              <SelectItem value="*/15 9-15 * * 1-5">{stockT('stocksPage.messages.everyMinutes', { minutes: 15 })}</SelectItem>
                              <SelectItem value="*/30 9-15 * * 1-5">{stockT('stocksPage.messages.everyMinutes', { minutes: 30 })}</SelectItem>
                            </SelectContent>
                          </Select>
                          <span className="text-[10px] text-muted-foreground">{stockT('stocksPage.messages.tradingHours')}</span>
                        </div>

                        {/* Schedule Preview */}
                        {(() => {
                          const eff = effectiveSchedule(agent, stockAgent)
                          const isFollowingGlobal = !(stockAgent?.schedule || '').trim() && !!(agent.schedule || '').trim()
                          const previewKey = `${agent.name}|${agentDialogStock?.market}|${eff}`
                          const preview = eff ? schedulePreviewCache[previewKey] : null
                          const isLoading = eff ? !!schedulePreviewLoading[previewKey] : false
                          if (!eff) return null
                          return (
                            <div className="ml-[22px] rounded-lg border border-border/40 bg-background/30 px-2.5 py-2">
                              <div className="flex items-center justify-between">
                                <div className="text-[11px] text-muted-foreground">
                                  {stockT('stocksPage.messages.nextRunPreview')}{isFollowingGlobal ? <span className="ml-1 opacity-70">({stockT('stocksPage.messages.followGlobalShort')})</span> : null}
                                </div>
                                {isLoading && (
                                  <span className="w-3 h-3 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
                                )}
                              </div>
                              {'error' in (preview || {}) ? (
                                <div className="mt-1 text-[11px] text-muted-foreground">{(preview as any).error}</div>
                              ) : (preview as SchedulePreview | undefined)?.next_runs?.length ? (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                                  {(preview as SchedulePreview).next_runs.map((t, i) => (
                                    <span key={i} className="px-1.5 py-0.5 rounded border border-border/60 bg-accent/20 font-mono" title={t}>
                                      {formatPreviewTime(t)}
                                    </span>
                                  ))}
                                  {(preview as SchedulePreview).timezone ? (
                                    <span className="opacity-60">({browserTimezone()})</span>
                                  ) : null}
                                </div>
                              ) : (
                                <div className="mt-1 text-[11px] text-muted-foreground">—</div>
                              )}
                              <div className="mt-1 text-[10px] text-muted-foreground/70 font-mono">schedule: {eff}<br />{stockT('configuration:agentsPage.schedule.timezoneHint', { timezone: (preview as SchedulePreview | null)?.timezone || '…' })}</div>
                            </div>
                          )
                        })()}

                        {/* AI Model Select */}
                        <div className="flex items-center gap-2">
                          <Cpu className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
                          <Select
                            value={stockAgent?.ai_model_id?.toString() ?? '__default__'}
                            onValueChange={val => agentDialogStock && updateStockAgentModel(agentDialogStock, agent.name, val === '__default__' ? null : parseInt(val))}
                          >
                            <SelectTrigger className="h-7 text-[11px] w-auto min-w-[140px] px-2.5 bg-accent/50 border-border/50">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="__default__">{stockT('stocksPage.messages.systemDefault')}</SelectItem>
                              {services.map(svc => (
                                <SelectGroup key={svc.id}>
                                  <SelectLabel>{svc.name}</SelectLabel>
                                  {svc.models.map(m => (
                                    <SelectItem key={m.id} value={m.id.toString()}>
                                      {m.name}{m.name !== m.model ? ` (${m.model})` : ''}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {/* Notification Channels */}
                        {channels.length > 0 && (
                          <div className="flex items-center gap-2 flex-wrap">
                            <Bell className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
                            {channels.map(ch => {
                              const isSelected = (stockAgent?.notify_channel_ids || []).includes(ch.id)
                              return (
                                <button
                                  key={ch.id}
                                  onClick={() => agentDialogStock && toggleStockAgentChannel(agentDialogStock, agent.name, ch.id)}
                                  className={`text-[10px] px-2 py-0.5 rounded-md border transition-colors ${
                                    isSelected
                                      ? 'bg-primary/10 border-primary/30 text-primary font-medium'
                                      : 'bg-accent/30 border-border/50 text-muted-foreground hover:border-primary/30'
                                  }`}
                                >
                                  {ch.name}
                                </button>
                              )
                            })}
                            {(stockAgent?.notify_channel_ids || []).length === 0 && (
                              <span className="text-[10px] text-muted-foreground">{stockT('stocksPage.messages.systemDefault')}</span>
                            )}
                          </div>
                        )}
                        {/* Trigger Button */}
                        <div className="flex items-center gap-2 pt-1">
                          <Button
                            variant="secondary" size="sm" className="h-7 text-[11px] px-2.5"
                            disabled={triggeringAgent === agent.name}
                            onClick={() => agentDialogStock && triggerStockAgent(agentDialogStock.id, agent.name)}
                          >
                            {triggeringAgent === agent.name ? (
                              <span className="w-3 h-3 border-2 border-current/30 border-t-current rounded-full animate-spin" />
                            ) : (
                              <Play className="w-3 h-3" />
                            )}
                              {stockT('stocksPage.messages.deepAnalysis')}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Agent 分析结果弹窗 */}
      <Dialog open={!!agentResultDialog} onOpenChange={open => !open && setAgentResultDialog(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base">{agentResultDialog?.title}</DialogTitle>
            <DialogDescription className="flex items-center gap-2 pt-1">
              {agentResultDialog?.should_alert ? (
                <Badge variant="default" className="text-[10px]">{stockT('stocksPage.messages.suggestedWatch')}</Badge>
              ) : (
                <Badge variant="secondary" className="text-[10px]">{stockT('stocksPage.messages.noAttention')}</Badge>
              )}
              {agentResultDialog?.notified && (
                <Badge variant="outline" className="text-[10px]">{stockT('stocksPage.messages.notificationSent')}</Badge>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="mt-2 p-3 bg-accent/30 rounded-lg">
            <pre className="text-[13px] whitespace-pre-wrap font-sans leading-relaxed">
              {agentResultDialog?.content}
            </pre>
          </div>
          <div className="flex justify-end mt-2">
            <Button variant="outline" size="sm" onClick={() => setAgentResultDialog(null)}>
              {stockT('stocksPage.messages.cancel')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <NewsDialog open={newsDialogOpen} onOpenChange={setNewsDialogOpen} symbol={newsDialogSymbol}
        onSymbolChange={setNewsDialogSymbol} loading={newsLoading} news={news} stocks={stocks} onLoad={loadNews} />

      <StockTradeHistoryDialog
        open={!!historyStock}
        onOpenChange={o => { if (!o) setHistoryStock(null) }}
        symbol={historyStock?.symbol ?? null}
        name={historyStock?.name}
        onRebuilt={() => { void reloadAfterManualTrade() }}
        sideBySide={sideLayout}
        onCloseClick={closeKlinePanel}
      />

      <ManualTradeDialog
        open={showManualTrade}
        onOpenChange={setShowManualTrade}
        initialSymbol={manualTradeInitial?.symbol}
        initialName={manualTradeInitial?.name}
        initialMarket={manualTradeInitial?.market}
        onSaved={() => { void reloadAfterManualTrade() }}
      />

    </div>
  )
}
