import { useEffect, useState, useCallback, useRef, useMemo } from 'react'
import { TrendingUp, TrendingDown, Wallet, Activity, BarChart3, Bell, RefreshCw, Upload, Plus, X, AlertTriangle, Flag, Timer, Settings, Trash2, Eye, Award, Target, CheckCircle } from 'lucide-react'
import { fetchAPI } from '@panwatch/api/client'
import { useConfirm } from '@panwatch/base-ui/components/ui/confirm-dialog'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Input } from '@panwatch/base-ui/components/ui/input'
import { Label } from '@panwatch/base-ui/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@panwatch/base-ui/components/ui/dialog'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { StockTradeHistoryDialog } from '@/components/portfolio/StockTradeHistoryDialog'
import { ManualTradeDialog } from '@/components/portfolio/ManualTradeDialog'
import { loadSort, saveSort } from '@/lib/persisted-sort'
import { marketSignTextClass } from '@/lib/market-colors'

function fmtNum(v: number | null | undefined, digits = 2) {
  if (v == null || Number.isNaN(v)) return '-'
  return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}
function fmtPct(v: number | null | undefined) {
  if (v == null || Number.isNaN(v)) return '-'
  return `${Number(v).toFixed(2)}%`
}
// 涨跌配色统一走配置（红涨绿跌 / 绿涨红跌），不要硬编码
function Pnl({ value, suffix = '' }: { value: number; suffix?: string }) {
  return <span className={marketSignTextClass(value)}>{value > 0 ? '+' : ''}{fmtNum(value)}{suffix}</span>
}
function PnlPct({ value }: { value: number }) {
  return <span className={marketSignTextClass(value)}>{value > 0 ? '+' : ''}{fmtPct(value)}</span>
}

type Account = { id: number; name: string; broker: string; initial_capital: number; enabled: boolean; total_realized_pnl: number; total_trades: number; winning_trades: number; win_rate: number; max_drawdown_pct: number; peak_equity: number; cost_method?: string }
type Position = {
  id: number; account_id: number; account_name: string; stock_symbol: string; stock_market: string; stock_name: string; quantity: number; cost_price: number; avg_cost: number | null;
  current_price: number | null; highest_price: number | null; unrealized_pnl: number; trade_style: string; stop_loss: number | null; target_price: number | null;
  trailing_stop_pct: number | null; trailing_trigger_pct: number | null; max_holding_days: number | null; status: string; opened_at: string; closed_at: string; notes: string
}
type Trade = { id: number; account_id: number; account_name: string; stock_symbol: string; stock_name: string; quantity: number; entry_price: number; exit_price: number; fees: number; pnl: number; pnl_pct: number; holding_days: number; closed_at: string; exit_reason: string }
type Alert = { id: number; account_id: number; account_name: string; stock_symbol: string; alert_type: string; current_price: number; threshold: number; message: string; acknowledged: boolean; created_at: string }
type Metrics = { total_pnl: number; total_return: number; win_rate: number; total_trades: number; avg_pnl_pct: number; max_drawdown_pct: number; best_trade: number; worst_trade: number; equity_curve: { date: string; equity: number }[] }

/** 实操盘持仓可排序的列 */
type PositionSortKey =
  | 'stock_symbol' | 'stock_name' | 'stock_market' | 'quantity'
  | 'cost_price' | 'current_price' | 'market_value' | 'unrealized_pnl' | 'days'

type PositionSort = { key: PositionSortKey; dir: 'asc' | 'desc' } | null

/** 排序状态存 localStorage，刷新后沿用 */
const POSITION_SORT_STORAGE_KEY = 'panwatch_position_sort_live'
const POSITION_SORT_KEYS: readonly PositionSortKey[] = [
  'stock_symbol', 'stock_name', 'stock_market', 'quantity', 'cost_price',
  'current_price', 'market_value', 'unrealized_pnl', 'days',
]

/** 按指定列排序；空值（没有行情的现价/市值）无论升降序都排最后 */
const sortPositions = (list: Position[], sort: PositionSort): Position[] => {
  if (!sort) return list
  const sign = sort.dir === 'asc' ? 1 : -1
  return [...list].sort((a, b) => {
    if (sort.key === 'stock_symbol' || sort.key === 'stock_name' || sort.key === 'stock_market') {
      return sign * String(a[sort.key] || '').localeCompare(String(b[sort.key] || ''))
    }
    const pick = (p: Position): number | null => {
      if (sort.key === 'market_value') return (p.current_price || p.cost_price) * p.quantity
      if (sort.key === 'days') return Math.max(0, Math.floor((Date.now() - new Date(p.opened_at).getTime()) / 86400000))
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

const alertLabels: Record<string, { label: string; icon: any; color: string }> = {
  stop_loss:      { label: '硬止损',   icon: AlertTriangle, color: 'bg-rose-500/10 text-rose-600' },
  target_price:   { label: '止盈',     icon: Target,        color: 'bg-emerald-500/10 text-emerald-600' },
  trailing_stop:  { label: '移动止损', icon: TrendingDown,  color: 'bg-amber-500/10 text-amber-600' },
  time_stop:      { label: '时间止损', icon: Timer,         color: 'bg-violet-500/10 text-violet-600' },
}

export default function LiveTradingPage() {
  const { toast } = useToast()
  const confirmAction = useConfirm()

  const [accounts, setAccounts] = useState<Account[]>([])
  const [activeAccount, setActiveAccount] = useState<number | null>(null)
  const [positions, setPositions] = useState<Position[]>([])
  const [trades, setTrades] = useState<Trade[]>([])
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [metrics, setMetrics] = useState<Metrics | null>(null)
  const [loading, setLoading] = useState(true)
  const [scanning, setScanning] = useState(false)
  const [refreshVersion, setRefreshVersion] = useState(0)
  // 成本结转方式：fifo=先进先出 / lifo=后进先出
  const [costMethod, setCostMethod] = useState<'fifo' | 'lifo'>('fifo')
  const [recalculating, setRecalculating] = useState(false)
  // 持仓表格排序；点列头循环：首次 → 反向 → 取消
  const [positionSort, setPositionSort] = useState<PositionSort>(
    () => loadSort(POSITION_SORT_STORAGE_KEY, POSITION_SORT_KEYS),
  )

  useEffect(() => {
    saveSort(POSITION_SORT_STORAGE_KEY, positionSort)
  }, [positionSort])

  const togglePositionSort = useCallback((key: PositionSortKey) => {
    setPositionSort(prev => {
      if (!prev || prev.key !== key) return { key, dir: key === 'stock_symbol' || key === 'stock_name' ? 'asc' : 'desc' }
      if (prev.dir === 'asc') return { key, dir: 'desc' }
      return null
    })
  }, [])

  const sortIcon = (key: PositionSortKey) => {
    const active = positionSort?.key === key
    return <span className={`ml-0.5 text-[9px] leading-none ${active ? '' : 'opacity-30'}`}>{active ? (positionSort!.dir === 'asc' ? '▲' : '▼') : '⇅'}</span>
  }

  const [tab, setTab] = useState<'positions' | 'trades' | 'alerts' | 'accounts'>('positions')
  const [showImport, setShowImport] = useState(false)
  const [showAddPos, setShowAddPos] = useState(false)
  const [showTradeEntry, setShowTradeEntry] = useState(false)
  const [showAddAcct, setShowAddAcct] = useState(false)
  const [showEditRules, setShowEditRules] = useState<Position | null>(null)
  const [showEditAcct, setShowEditAcct] = useState<Account | null>(null)
  // 点击代码列 → 查看该股票的历史交易（买入卖出连线）
  const [historyStock, setHistoryStock] = useState<{ symbol: string; name: string } | null>(null)

  const [importFile, setImportFile] = useState<File | null>(null)
  const [importDryRun, setImportDryRun] = useState<any>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [newAcctName, setNewAcctName] = useState('')
  const [newAcctBroker, setNewAcctBroker] = useState('')
  const [newAcctCapital, setNewAcctCapital] = useState('')

  const [newPosSymbol, setNewPosSymbol] = useState('')
  const [newPosMarket, setNewPosMarket] = useState('CN')
  const [newPosName, setNewPosName] = useState('')
  const [newPosQty, setNewPosQty] = useState('')
  const [newPosCost, setNewPosCost] = useState('')
  const [newPosStyle, setNewPosStyle] = useState('')

  const activePositions = useMemo(() => (Array.isArray(positions) ? positions : []).filter(p => p.status === 'open'), [positions])
  const accountFilter = useMemo(() => activeAccount ? `account_id=${activeAccount}` : '', [activeAccount])

  const refreshAll = useCallback(() => setRefreshVersion(v => v + 1), [])

  const loadData = useCallback(async () => {
    let cancelled = false
    setLoading(true)
    try {
      const qs = accountFilter ? `?${accountFilter}` : ''
      const [acctsRaw, possRaw, trdsRaw, altsRaw, mts] = await Promise.all([
        fetchAPI<any>('/live-trading/accounts').catch(() => null),
        fetchAPI<any>(`/live-trading/positions${qs || '?status=open'}`).catch(() => null),
        fetchAPI<any>(`/live-trading/trades${qs}`).catch(() => null),
        fetchAPI<any>(`/live-trading/alerts${qs}`).catch(() => null),
        activeAccount ? fetchAPI<any>(`/live-trading/metrics/summary?account_id=${activeAccount}`).catch(() => null) : Promise.resolve(null),
      ])
      if (cancelled) return
      const accts = acctsRaw?.accounts || []
      setAccounts(accts)
      if (accts.length && !activeAccount) setActiveAccount(accts[0].id)
      const cur = accts.find((a: Account) => a.id === (activeAccount ?? accts[0]?.id))
      if (cur?.cost_method) setCostMethod(cur.cost_method === 'lifo' ? 'lifo' : 'fifo')
      setPositions(possRaw?.positions || [])
      setTrades(trdsRaw?.trades || [])
      setAlerts(altsRaw?.alerts || [])
      setMetrics(mts)
    } finally {
      if (!cancelled) setLoading(false)
    }
    return () => { cancelled = true }
  }, [accountFilter, activeAccount])

  useEffect(() => { void loadData() }, [loadData, refreshVersion])

  const handleCostMethod = async (m: 'fifo' | 'lifo') => {
    if (!activeAccount || m === costMethod || recalculating) return
    setRecalculating(true)
    try {
      await fetchAPI(`/live-trading/recalculate?account_id=${activeAccount}&method=${m}`, { method: 'POST' })
      setCostMethod(m)
      toast(m === 'fifo' ? '已按先进先出重算' : '已按后进先出重算', 'success')
      refreshAll()
    } catch (e: any) {
      toast(e?.message || '重算失败', 'error')
    } finally {
      setRecalculating(false)
    }
  }

  const handleScan = async () => {
    setScanning(true)
    try {
      const res = await fetchAPI<any>('/live-trading/scan', { method: 'POST' })
      toast(`扫描完成: 检查了 ${res?.checked ?? 0} 个持仓，触发 ${res?.alerts_triggered ?? 0} 条提醒`, 'success')
      refreshAll()
    } catch (e: any) {
      toast(e?.message || '扫描失败', 'error')
    } finally {
      setScanning(false)
    }
  }

  const handleAckAlert = async (id: number) => {
    try {
      await fetchAPI(`/live-trading/alerts/${id}/acknowledge`, { method: 'POST' })
      refreshAll()
    } catch {}
  }
  const handleAckAll = async () => {
    if (!activeAccount) { toast('请先选择账户', 'error'); return }
    try {
      await fetchAPI(`/live-trading/alerts/acknowledge-all?account_id=${activeAccount}`, { method: 'POST' })
      refreshAll()
    } catch {}
  }

  const handleClosePos = async (p: Position) => {
    if (!(await confirmAction(`确定手动平仓 ${p.stock_symbol} ${p.stock_name || ''}？`, { destructive: true }))) return
    try {
      await fetchAPI(`/live-trading/positions/${p.id}/close`, { method: 'PUT' })
      toast('已平仓', 'success')
      refreshAll()
    } catch (e: any) { toast(e?.message || '操作失败', 'error') }
  }

  const handleDeletePos = async (p: Position) => {
    if (!(await confirmAction(`删除持仓 ${p.stock_symbol}？`, { destructive: true }))) return
    try {
      await fetchAPI(`/live-trading/positions/${p.id}`, { method: 'DELETE' })
      refreshAll()
    } catch {}
  }

  const handleUpdateRules = async () => {
    if (!showEditRules) return
    try {
      await fetchAPI(`/live-trading/positions/${showEditRules.id}`, { method: 'PUT', body: JSON.stringify(showEditRules) })
      setShowEditRules(null)
      toast('监控规则已更新', 'success')
      refreshAll()
    } catch (e: any) { toast(e?.message || '更新失败', 'error') }
  }

  const handleAddPos = async () => {
    if (!activeAccount) { toast('请先选择或创建账户', 'error'); return }
    if (!newPosSymbol || !newPosQty || !newPosCost) { toast('请填写完整信息', 'error'); return }
    try {
      await fetchAPI('/live-trading/positions', {
        method: 'POST',
        body: JSON.stringify({
          account_id: activeAccount,
          stock_symbol: newPosSymbol.toUpperCase(),
          stock_market: newPosMarket,
          stock_name: newPosName || '',
          quantity: Number(newPosQty),
          cost_price: Number(newPosCost),
          trade_style: newPosStyle || 'long',
        }),
      })
      toast('持仓已添加', 'success')
      setShowAddPos(false)
      setNewPosSymbol(''); setNewPosQty(''); setNewPosCost(''); setNewPosName(''); setNewPosStyle('')
      refreshAll()
    } catch (e: any) { toast(e?.message || '添加失败', 'error') }
  }

  const handleAddAcct = async () => {
    if (!newAcctName) { toast('请填写账户名', 'error'); return }
    try {
      const res = await fetchAPI<{ id: number; name: string }>('/live-trading/accounts', {
        method: 'POST',
        body: JSON.stringify({ name: newAcctName, broker: newAcctBroker || '', initial_capital: Number(newAcctCapital || 0) }),
      })
      setShowAddAcct(false)
      setNewAcctName(''); setNewAcctBroker(''); setNewAcctCapital('')
      toast('账户已创建', 'success')
      setActiveAccount(res?.id || null)
      refreshAll()
    } catch (e: any) { toast(e?.message || '创建失败', 'error') }
  }

  const handleSaveEditAcct = async () => {
    if (!showEditAcct) return
    try {
      await fetchAPI(`/live-trading/accounts/${showEditAcct.id}`, { method: 'PUT', body: JSON.stringify(showEditAcct) })
      setShowEditAcct(null)
      toast('账户已更新', 'success')
      refreshAll()
    } catch (e: any) { toast(e?.message || '更新失败', 'error') }
  }

  const handleDeleteAcct = async (a: Account) => {
    if (!(await confirmAction(`删除账户 ${a.name}？其下所有持仓和交易记录将一起删除。`, { destructive: true }))) return
    try {
      await fetchAPI(`/live-trading/accounts/${a.id}`, { method: 'DELETE' })
      if (activeAccount === a.id) setActiveAccount(null)
      refreshAll()
    } catch {}
  }

  const handleImportFile = async (f: File) => {
    if (!activeAccount) { toast('请先选择账户', 'error'); return }
    const fd = new FormData()
    fd.append('file', f)
    try {
      const res = await fetchAPI<{ valid_rows: number; total_rows: number }>('/live-trading/import/dry-run?account_id=' + activeAccount, { method: 'POST', body: fd })
      setImportDryRun(res)
      toast(`预览完成：${res.valid_rows}/${res.total_rows} 行有效`, 'success')
    } catch (e: any) { toast(e?.message || '解析失败', 'error') }
  }

  const executeImport = async () => {
    if (!importFile || !activeAccount) return
    const fd = new FormData()
    fd.append('file', importFile)
    fd.append('account_id', String(activeAccount))
    fd.append('mode', 'insert')
    try {
      const res = await fetchAPI<{ positions_created?: number; trades_created?: number }>('/live-trading/import/execute', { method: 'POST', body: fd })
      toast(`导入完成：新建持仓 ${res.positions_created ?? 0}，生成已平仓交易 ${res.trades_created ?? 0}`, 'success')
      setShowImport(false); setImportFile(null); setImportDryRun(null)
      refreshAll()
    } catch (e: any) { toast(e?.message || '导入失败', 'error') }
  }

  const unackAlerts = alerts.filter(a => !a.acknowledged)

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center text-muted-foreground">加载中...</div>
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Wallet className="h-5 w-5 text-primary" />
          <h1 className="text-lg font-bold">实操盘</h1>
          <span className="text-muted-foreground text-sm">— 真实交易记录导入与持仓监控</span>
        </div>
        <div className="flex items-center gap-2">
          {accounts.length === 0 ? (
            <Button size="sm" onClick={() => setShowAddAcct(true)}><Plus className="h-4 w-4 mr-1" />新建账户</Button>
          ) : (
            <select
              className="h-8 rounded-md border border-border bg-background px-2 text-sm"
              value={activeAccount || ''}
              onChange={e => setActiveAccount(e.target.value ? Number(e.target.value) : null)}
            >
              {accounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.broker ? ` · ${a.broker}` : ''}</option>)}
              <option value="">全部账户</option>
            </select>
          )}
          <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}><Upload className="h-4 w-4 mr-1" />导入流水</Button>
          <input ref={fileInputRef} type="file" accept=".csv,.xlsx,.xls,.json" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) { setImportFile(f); handleImportFile(f) } }} />
          <Button variant="outline" size="sm" onClick={handleScan} disabled={scanning}><RefreshCw className={`h-4 w-4 mr-1 ${scanning ? 'animate-spin' : ''}`} />{scanning ? '扫描中' : '手动扫描'}</Button>
          <Button variant="outline" size="sm" onClick={refreshAll}><RefreshCw className="h-4 w-4" /></Button>
        </div>
      </div>

      {metrics && (
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
          <div className="card p-3">
            <div className="flex items-center gap-2 text-muted-foreground text-xs mb-1"><Wallet className="h-3.5 w-3.5" />已实现盈亏</div>
            <div className="text-lg font-bold"><Pnl value={metrics.total_pnl} /></div>
          </div>
          <div className="card p-3">
            <div className="flex items-center gap-2 text-muted-foreground text-xs mb-1"><TrendingUp className="h-3.5 w-3.5" />总收益率</div>
            <div className="text-lg font-bold"><PnlPct value={metrics.total_return} /></div>
          </div>
          <div className="card p-3">
            <div className="flex items-center gap-2 text-muted-foreground text-xs mb-1"><Award className="h-3.5 w-3.5" />胜率</div>
            <div className="text-lg font-bold">{fmtPct(metrics.win_rate)}</div>
          </div>
          <div className="card p-3">
            <div className="flex items-center gap-2 text-muted-foreground text-xs mb-1"><BarChart3 className="h-3.5 w-3.5" />交易笔数</div>
            <div className="text-lg font-bold">{metrics.total_trades}</div>
          </div>
          <div className="card p-3">
            <div className="flex items-center gap-2 text-muted-foreground text-xs mb-1"><Activity className="h-3.5 w-3.5" />平均盈亏%</div>
            <div className="text-lg font-bold"><PnlPct value={metrics.avg_pnl_pct} /></div>
          </div>
          <div className="card p-3">
            <div className="flex items-center gap-2 text-muted-foreground text-xs mb-1"><AlertTriangle className="h-3.5 w-3.5" />最大回撤</div>
            <div className="text-lg font-bold text-market-down">{fmtPct(metrics.max_drawdown_pct)}</div>
          </div>
        </div>
      )}

      {unackAlerts.length > 0 && (
        <div className="card border-amber-500/50 bg-amber-500/5">
          <div className="flex items-center justify-between py-2 px-4">
            <div className="text-sm flex items-center gap-2 font-semibold text-amber-600"><Bell className="h-4 w-4" />{unackAlerts.length} 条未确认的监控提醒</div>
            <Button size="sm" variant="outline" onClick={handleAckAll}><CheckCircle className="h-3.5 w-3.5 mr-1" />全部确认</Button>
          </div>
          <div className="px-4 pb-3 flex flex-wrap gap-2">
            {unackAlerts.slice(0, 8).map(a => {
              const info = alertLabels[a.alert_type] || { label: a.alert_type, icon: AlertTriangle, color: 'bg-primary/10 text-primary' }
              const Icon = info.icon
              return (
                <button key={a.id} className={`${info.color} border px-3 py-1 rounded-md text-xs flex items-center gap-1.5 hover:opacity-80`} onClick={() => handleAckAlert(a.id)}>
                  <Icon className="h-3 w-3" />{a.stock_symbol} · {info.label} · 点击确认
                </button>
              )
            })}
            {unackAlerts.length > 8 && <span className="text-xs text-muted-foreground self-center">还有 {unackAlerts.length - 8} 条...</span>}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 border-b border-border pb-1 flex-wrap">
        <div className="flex gap-1">
          {([
            ['positions', <Eye className="h-4 w-4 mr-1" />, `持仓 (${activePositions.length})`],
            ['trades', <BarChart3 className="h-4 w-4 mr-1" />, `已平仓 (${trades.length})`],
            ['alerts', <Bell className="h-4 w-4 mr-1" />, `提醒 (${alerts.length})`],
            ['accounts', <Wallet className="h-4 w-4 mr-1" />, `账户 (${accounts.length})`],
          ] as const).map(([key, icon, label]) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              className={`px-3 py-1.5 rounded-md text-sm flex items-center transition-colors ${tab === key ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'}`}
            >
              {icon}{label}
            </button>
          ))}
        </div>

        {/* 成本结转方式：切换后按原始流水重算已实现盈亏 */}
        <div className="flex items-center gap-1.5 pb-1">
          <span className="text-[11px] text-muted-foreground">成本结转</span>
          <div className="flex overflow-hidden rounded-md border border-border">
            {(['fifo', 'lifo'] as const).map(m => (
              <button
                key={m}
                disabled={recalculating || !activeAccount}
                onClick={() => handleCostMethod(m)}
                title={m === 'fifo' ? '卖出时先结转最早的买入批次' : '卖出时先结转最新的买入批次'}
                className={`px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50 ${costMethod === m ? 'bg-primary text-primary-foreground' : 'hover:bg-accent'}`}
              >
                {recalculating && costMethod === m ? '重算中…' : (m === 'fifo' ? '先进先出' : '后进先出')}
              </button>
            ))}
          </div>
        </div>
      </div>

      {tab === 'positions' && (
        <div className="card p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="text-base font-semibold">当前持仓</div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setShowImport(true)}><Upload className="h-4 w-4 mr-1" />导入流水</Button>
              <Button variant="outline" size="sm" onClick={() => setShowTradeEntry(true)}><Plus className="h-4 w-4 mr-1" />记一笔</Button>
              <Button variant="outline" size="sm" onClick={() => setShowAddPos(true)}><Plus className="h-4 w-4 mr-1" />手动添加</Button>
            </div>
          </div>
          {activePositions.length === 0 ? (
            <div className="py-16 text-center text-muted-foreground">暂无持仓。可通过导入券商流水或手动添加。</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border text-xs text-muted-foreground">
                  <th className="text-left py-2 pr-3">
                    <button type="button" onClick={() => togglePositionSort('stock_symbol')} className="inline-flex items-center transition-colors hover:text-foreground">代码{sortIcon('stock_symbol')}</button>
                  </th>
                  <th className="text-left py-2 pr-3">
                    <button type="button" onClick={() => togglePositionSort('stock_name')} className="inline-flex items-center transition-colors hover:text-foreground">名称{sortIcon('stock_name')}</button>
                  </th>
                  <th className="text-left py-2 pr-3">
                    <button type="button" onClick={() => togglePositionSort('stock_market')} className="inline-flex items-center transition-colors hover:text-foreground">市场{sortIcon('stock_market')}</button>
                  </th>
                  <th className="text-right py-2 px-2">
                    <button type="button" onClick={() => togglePositionSort('quantity')} className="inline-flex items-center transition-colors hover:text-foreground">数量{sortIcon('quantity')}</button>
                  </th>
                  <th className="text-right py-2 px-2">
                    <button type="button" onClick={() => togglePositionSort('cost_price')} className="inline-flex items-center transition-colors hover:text-foreground">成本价{sortIcon('cost_price')}</button>
                  </th>
                  <th className="text-right py-2 px-2">
                    <button type="button" onClick={() => togglePositionSort('current_price')} className="inline-flex items-center transition-colors hover:text-foreground">现价{sortIcon('current_price')}</button>
                  </th>
                  <th className="text-right py-2 px-2">
                    <button type="button" onClick={() => togglePositionSort('market_value')} className="inline-flex items-center transition-colors hover:text-foreground">市值{sortIcon('market_value')}</button>
                  </th>
                  <th className="text-right py-2 px-2">
                    <button type="button" onClick={() => togglePositionSort('unrealized_pnl')} className="inline-flex items-center transition-colors hover:text-foreground">浮动盈亏{sortIcon('unrealized_pnl')}</button>
                  </th>
                  <th className="text-left py-2 px-2">监控规则</th>
                  <th className="text-right py-2 pl-3">
                    <button type="button" onClick={() => togglePositionSort('days')} className="inline-flex items-center transition-colors hover:text-foreground">持有天数{sortIcon('days')}</button>
                  </th>
                  <th className="text-right py-2 pl-3">操作</th>
                </tr></thead>
                <tbody>
                  {sortPositions(activePositions, positionSort).map(p => {
                    const mktValue = (p.current_price || p.cost_price) * p.quantity
                    const days = Math.max(0, Math.floor((Date.now() - new Date(p.opened_at).getTime()) / 86400000))
                    return (
                      <tr key={p.id} className="border-b border-border/50">
                        <td className="py-2 pr-3 font-medium">
                          <button
                            type="button"
                            className="hover:text-primary hover:underline underline-offset-2"
                            onClick={() => setHistoryStock({ symbol: p.stock_symbol, name: p.stock_name })}
                          >
                            {p.stock_symbol}
                          </button>
                        </td>
                        <td className="py-2 pr-3">{p.stock_name || '—'}</td>
                        <td className="py-2 pr-3">{p.stock_market}</td>
                        <td className="py-2 px-2 text-right">{p.quantity}</td>
                        <td className="py-2 px-2 text-right">{fmtNum(p.avg_cost || p.cost_price)}</td>
                        <td className="py-2 px-2 text-right">{fmtNum(p.current_price)}</td>
                        <td className="py-2 px-2 text-right">{fmtNum(mktValue)}</td>
                        <td className="py-2 px-2 text-right"><Pnl value={p.unrealized_pnl} /></td>
                        <td className="py-2 px-2">
                          <div className="flex flex-wrap gap-1">
                            {p.stop_loss && <Badge variant="outline" className="text-[10px] px-1.5 py-0.5">止损 {p.stop_loss}</Badge>}
                            {p.target_price && <Badge variant="outline" className="text-[10px] px-1.5 py-0.5">止盈 {p.target_price}</Badge>}
                            {p.trailing_stop_pct && p.trailing_trigger_pct && <Badge variant="outline" className="text-[10px] px-1.5 py-0.5">追踪 {p.trailing_trigger_pct}%→{p.trailing_stop_pct}%</Badge>}
                            {p.max_holding_days && <Badge variant="outline" className="text-[10px] px-1.5 py-0.5">最长 {p.max_holding_days}天</Badge>}
                            {!p.stop_loss && !p.target_price && !p.trailing_stop_pct && !p.max_holding_days && <span className="text-[10px] text-muted-foreground">未设置</span>}
                          </div>
                        </td>
                        <td className="py-2 pl-3 text-right">{days}</td>
                        <td className="py-2 pl-3 text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => setShowEditRules(p)}><Settings className="h-3.5 w-3.5" /></Button>
                            <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => handleClosePos(p)}><Flag className="h-3.5 w-3.5 text-emerald-500" /></Button>
                            <Button variant="ghost" size="sm" className="h-7 px-2 text-destructive" onClick={() => handleDeletePos(p)}><Trash2 className="h-3.5 w-3.5" /></Button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'trades' && (
        <div className="card p-4">
          <div className="mb-3 text-base font-semibold">已平仓交易 (FIFO 配对生成)</div>
          {trades.length === 0 ? (
            <div className="py-16 text-center text-muted-foreground">暂无已平仓交易记录。</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border text-xs text-muted-foreground">
                  <th className="text-left py-2 pr-3">代码</th>
                  <th className="text-left py-2 pr-3">名称</th>
                  <th className="text-right py-2 px-2">数量</th>
                  <th className="text-right py-2 px-2">买入价</th>
                  <th className="text-right py-2 px-2">卖出价</th>
                  <th className="text-right py-2 px-2">手续费</th>
                  <th className="text-right py-2 px-2">盈亏</th>
                  <th className="text-right py-2 px-2">收益率</th>
                  <th className="text-right py-2 px-2">持有天</th>
                  <th className="text-left py-2 pl-3">平仓时间</th>
                  <th className="text-left py-2 pl-3">原因</th>
                </tr></thead>
                <tbody>
                  {trades.map(t => (
                    <tr key={t.id} className="border-b border-border/50">
                      <td className="py-2 pr-3 font-medium">
                        <button
                          type="button"
                          className="hover:text-primary hover:underline underline-offset-2"
                          onClick={() => setHistoryStock({ symbol: t.stock_symbol, name: t.stock_name })}
                        >
                          {t.stock_symbol}
                        </button>
                      </td>
                      <td className="py-2 pr-3">{t.stock_name || '—'}</td>
                      <td className="py-2 px-2 text-right">{t.quantity}</td>
                      <td className="py-2 px-2 text-right">{fmtNum(t.entry_price)}</td>
                      <td className="py-2 px-2 text-right">{fmtNum(t.exit_price)}</td>
                      <td className="py-2 px-2 text-right">{fmtNum(t.fees)}</td>
                      <td className="py-2 px-2 text-right"><Pnl value={t.pnl} /></td>
                      <td className="py-2 px-2 text-right"><PnlPct value={t.pnl_pct} /></td>
                      <td className="py-2 px-2 text-right">{t.holding_days}</td>
                      <td className="py-2 pl-3 text-muted-foreground text-xs">{t.closed_at}</td>
                      <td className="py-2 pl-3"><Badge variant="outline" className="text-[10px]">{t.exit_reason}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'alerts' && (
        <div className="card p-4">
          <div className="mb-3 text-base font-semibold flex items-center gap-2">
            监控提醒历史
            {unackAlerts.length > 0 && <Button size="sm" variant="outline" onClick={handleAckAll}>全部确认</Button>}
          </div>
          {alerts.length === 0 ? (
            <div className="py-16 text-center text-muted-foreground">暂无提醒记录。</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border text-xs text-muted-foreground">
                  <th className="text-left py-2 pr-3">时间</th>
                  <th className="text-left py-2 pr-3">代码</th>
                  <th className="text-left py-2 pr-3">类型</th>
                  <th className="text-right py-2 px-2">现价</th>
                  <th className="text-right py-2 px-2">阈值</th>
                  <th className="text-left py-2 px-2">消息</th>
                  <th className="text-left py-2 pl-3">状态</th>
                  <th className="text-right py-2 pl-3">操作</th>
                </tr></thead>
                <tbody>
                  {alerts.map(a => {
                    const info = alertLabels[a.alert_type] || { label: a.alert_type, icon: AlertTriangle, color: 'bg-primary/10 text-primary' }
                    const Icon = info.icon
                    return (
                      <tr key={a.id} className={`border-b border-border/50 ${a.acknowledged ? 'opacity-60' : ''}`}>
                        <td className="py-2 pr-3 text-muted-foreground text-xs">{a.created_at}</td>
                        <td className="py-2 pr-3 font-medium">{a.stock_symbol}</td>
                        <td className="py-2 pr-3"><Badge className={info.color + ' border'}><Icon className="h-3 w-3 mr-1" />{info.label}</Badge></td>
                        <td className="py-2 px-2 text-right">{fmtNum(a.current_price)}</td>
                        <td className="py-2 px-2 text-right">{fmtNum(a.threshold)}</td>
                        <td className="py-2 px-2 max-w-[300px] truncate" title={a.message}>{a.message}</td>
                        <td className="py-2 pl-3">
                          {a.acknowledged
                            ? <Badge variant="secondary">已确认</Badge>
                            : <Badge variant="destructive">待确认</Badge>}
                        </td>
                        <td className="py-2 pl-3 text-right">
                          {!a.acknowledged && <Button size="sm" variant="ghost" className="h-7" onClick={() => handleAckAlert(a.id)}><CheckCircle className="h-3.5 w-3.5" /></Button>}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'accounts' && (
        <div className="card p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="text-base font-semibold">账户列表</div>
            <Button variant="outline" size="sm" onClick={() => setShowAddAcct(true)}><Plus className="h-4 w-4 mr-1" />新建账户</Button>
          </div>
          {accounts.length === 0 ? (
            <div className="py-16 text-center text-muted-foreground">暂无账户，点击右上角"新建账户"开始。</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border text-xs text-muted-foreground">
                  <th className="text-left py-2 pr-3">账户名</th>
                  <th className="text-left py-2 pr-3">券商</th>
                  <th className="text-right py-2 px-2">初始资金</th>
                  <th className="text-right py-2 px-2">已实现盈亏</th>
                  <th className="text-right py-2 px-2">交易笔数</th>
                  <th className="text-right py-2 px-2">胜率</th>
                  <th className="text-right py-2 px-2">最大回撤</th>
                  <th className="text-right py-2 pl-3">操作</th>
                </tr></thead>
                <tbody>
                  {accounts.map(a => (
                    <tr key={a.id} className="border-b border-border/50">
                      <td className="py-2 pr-3 font-medium">{a.name}</td>
                      <td className="py-2 pr-3">{a.broker || '-'}</td>
                      <td className="py-2 px-2 text-right">{fmtNum(a.initial_capital)}</td>
                      <td className="py-2 px-2 text-right"><Pnl value={a.total_realized_pnl} /></td>
                      <td className="py-2 px-2 text-right">{a.total_trades}</td>
                      <td className="py-2 px-2 text-right">{fmtPct(a.win_rate)}</td>
                      <td className="py-2 px-2 text-right">{fmtPct(-a.max_drawdown_pct)}</td>
                      <td className="py-2 pl-3 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => { setShowEditAcct(a) }}><Settings className="h-3.5 w-3.5" /></Button>
                          <Button variant="ghost" size="sm" className="h-7 px-2 text-destructive" onClick={() => handleDeleteAcct(a)}><Trash2 className="h-3.5 w-3.5" /></Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ==== Import Dialog ==== */}
      <Dialog open={showImport} onOpenChange={setShowImport}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>导入券商交易流水</DialogTitle>
            <DialogDescription>支持 CSV / Excel / JSON。系统自动识别列名并 FIFO 配对生成已平仓交易。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="rounded-md border border-border/70 bg-muted/30 p-3 text-xs leading-relaxed">
              <div className="font-semibold text-foreground mb-1.5">📋 导入格式说明</div>
              <div className="mb-2"><span className="text-rose-500 font-medium">必填列：</span>股票代码、买卖方向、成交价格、成交数量、交易日期/时间</div>
              <div className="mb-2"><span className="text-muted-foreground">可选列：</span>股票名称、成交金额、手续费</div>
              <div className="mb-2">
                <span className="text-foreground font-medium">列名自动识别：</span>
                <table className="w-full mt-1 text-[11px]">
                  <thead><tr className="text-muted-foreground"><th className="text-left py-0.5">标准字段</th><th className="text-left py-0.5">支持的别名</th></tr></thead>
                  <tbody>
                    <tr><td className="py-0.5 pr-2 font-mono">symbol</td><td className="py-0.5 text-muted-foreground">symbol, 证券代码, code, 股票代码</td></tr>
                    <tr><td className="py-0.5 pr-2 font-mono">direction</td><td className="py-0.5 text-muted-foreground">direction, side, 买卖方向, 交易方向, action</td></tr>
                    <tr><td className="py-0.5 pr-2 font-mono">price</td><td className="py-0.5 text-muted-foreground">price, 成交价, 成交价格</td></tr>
                    <tr><td className="py-0.5 pr-2 font-mono">quantity</td><td className="py-0.5 text-muted-foreground">quantity, qty, 成交数量</td></tr>
                    <tr><td className="py-0.5 pr-2 font-mono">trade_time</td><td className="py-0.5 text-muted-foreground">time, date, 成交时间, 交易日期, 日期</td></tr>
                    <tr><td className="py-0.5 pr-2 font-mono">fees</td><td className="py-0.5 text-muted-foreground">fees, fee, 手续费</td></tr>
                  </tbody>
                </table>
              </div>
              <div className="mb-1.5"><span className="text-foreground font-medium">买卖方向值：</span>买 / 买入 / BUY / Buy / B / 卖 / 卖出 / SELL / Sell / S（不区分大小写）</div>
              <div className="mb-1.5"><span className="text-foreground font-medium">自动识别券商：</span>华泰证券、富途（其他券商选通用格式即可）</div>
              <div className="text-muted-foreground">💡 导入前可先 dry-run 预览，不会写入任何数据</div>
            </div>
          </div>
          {!importFile ? (
            <div className="py-6 text-center">
              <Upload className="h-10 w-10 mx-auto text-muted-foreground mb-3" />
              <div className="text-sm text-muted-foreground mb-3">选择文件后自动预览</div>
              <input ref={fileInputRef} type="file" accept=".csv,.xlsx,.xls,.json" onChange={e => { const f = e.target.files?.[0]; if (f) { setImportFile(f); handleImportFile(f) } }} />
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between text-sm">
                <span className="truncate max-w-[300px]">{importFile.name}</span>
                <Button size="sm" variant="ghost" onClick={() => { setImportFile(null); setImportDryRun(null) }}><X className="h-3.5 w-3.5" /></Button>
              </div>
              {importDryRun && (
                <div className="card p-3 space-y-2 text-sm">
                  <div>总行数: <span className="font-semibold">{importDryRun.total_rows}</span></div>
                  <div>有效行: <span className="font-semibold text-emerald-500">{importDryRun.valid_rows}</span></div>
                  {importDryRun.unmatched_rows > 0 && <div className="text-amber-500">未匹配行: {importDryRun.unmatched_rows} (将创建新持仓)</div>}
                  {importDryRun.column_mapping && (
                    <div className="text-xs text-muted-foreground pt-2 border-t border-border">
                      自动识别列: {Object.entries(importDryRun.column_mapping).map(([k, v]) => `${k}→${v}`).join(', ')}
                    </div>
                  )}
                  {importDryRun.errors?.length > 0 && (
                    <div className="text-xs text-rose-500 pt-2 border-t border-border">
                      警告: {importDryRun.errors.slice(0, 3).join('; ')}
                    </div>
                  )}
                </div>
              )}
              {activeAccount ? (
                <div className="text-xs text-muted-foreground">导入到账户: <span className="font-semibold text-foreground">{accounts.find(a => a.id === activeAccount)?.name}</span></div>
              ) : (
                <Badge variant="destructive">请先选择一个账户</Badge>
              )}
              <div className="flex justify-end gap-2 mt-4">
                <Button variant="outline" onClick={() => { setShowImport(false); setImportFile(null); setImportDryRun(null) }}>取消</Button>
                <Button disabled={!importDryRun || importDryRun.valid_rows === 0 || !activeAccount} onClick={executeImport}>执行导入</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ==== Add Position Dialog ==== */}
      <Dialog open={showAddPos} onOpenChange={setShowAddPos}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>手动添加持仓</DialogTitle>
            <DialogDescription>直接创建一条持仓记录，可后续设置监控规则。</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <div className="space-y-1.5 col-span-2">
              <Label>股票代码</Label>
              <Input value={newPosSymbol} onChange={e => setNewPosSymbol(e.target.value)} placeholder="如 AAPL / 600519" />
            </div>
            <div className="space-y-1.5">
              <Label>市场</Label>
              <select className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm" value={newPosMarket} onChange={e => setNewPosMarket(e.target.value)}>
                <option value="CN">A 股</option>
                <option value="HK">港股</option>
                <option value="US">美股</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label>股票名称 (可选)</Label>
              <Input value={newPosName} onChange={e => setNewPosName(e.target.value)} placeholder="如 贵州茅台" />
            </div>
            <div className="space-y-1.5">
              <Label>数量</Label>
              <Input type="number" value={newPosQty} onChange={e => setNewPosQty(e.target.value)} placeholder="100" />
            </div>
            <div className="space-y-1.5">
              <Label>成本价</Label>
              <Input type="number" step="0.01" value={newPosCost} onChange={e => setNewPosCost(e.target.value)} placeholder="1680.00" />
            </div>
            <div className="space-y-1.5 col-span-2">
              <Label>交易风格 (可选)</Label>
              <select className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm" value={newPosStyle} onChange={e => setNewPosStyle(e.target.value)}>
                <option value="">不指定</option>
                <option value="long">趋势</option>
                <option value="swing">波段</option>
                <option value="day">日内</option>
                <option value="value">价值</option>
              </select>
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="outline" onClick={() => setShowAddPos(false)}>取消</Button>
            <Button onClick={handleAddPos} disabled={!activeAccount}>添加</Button>
          </div>
        </DialogContent>
      </Dialog>

      <ManualTradeDialog
        open={showTradeEntry}
        onOpenChange={setShowTradeEntry}
        initialAccountId={activeAccount}
        onSaved={() => refreshAll()}
      />

      {/* ==== Add Account Dialog ==== */}
      <Dialog open={showAddAcct} onOpenChange={setShowAddAcct}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建账户</DialogTitle>
            <DialogDescription>创建一个独立账户。各账户的持仓、交易、提醒完全隔离。</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <div className="space-y-1.5 col-span-2">
              <Label>账户名称 *</Label>
              <Input value={newAcctName} onChange={e => setNewAcctName(e.target.value)} placeholder="如 华泰证券 A 股" />
            </div>
            <div className="space-y-1.5">
              <Label>券商 (可选)</Label>
              <Input value={newAcctBroker} onChange={e => setNewAcctBroker(e.target.value)} placeholder="如 华泰证券" />
            </div>
            <div className="space-y-1.5">
              <Label>初始资金</Label>
              <Input type="number" value={newAcctCapital} onChange={e => setNewAcctCapital(e.target.value)} placeholder="如 1000000" />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="outline" onClick={() => setShowAddAcct(false)}>取消</Button>
            <Button onClick={handleAddAcct}>创建</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* ==== Edit Rules Dialog ==== */}
      <Dialog open={!!showEditRules} onOpenChange={v => !v && setShowEditRules(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑监控规则 {showEditRules?.stock_symbol}</DialogTitle>
            <DialogDescription>设置后，调度器每 60 秒扫描一次，命中只发 Telegram 提醒，不会自动平仓。</DialogDescription>
          </DialogHeader>
          {showEditRules && (
            <div className="grid grid-cols-2 gap-3 pt-2">
              <div className="space-y-1.5">
                <Label>硬止损价</Label>
                <Input type="number" step="0.01" value={showEditRules.stop_loss ?? ''} onChange={e => setShowEditRules({ ...showEditRules, stop_loss: e.target.value ? Number(e.target.value) : null })} placeholder="如 1600" />
              </div>
              <div className="space-y-1.5">
                <Label>止盈价</Label>
                <Input type="number" step="0.01" value={showEditRules.target_price ?? ''} onChange={e => setShowEditRules({ ...showEditRules, target_price: e.target.value ? Number(e.target.value) : null })} placeholder="如 1800" />
              </div>
              <div className="space-y-1.5">
                <Label>移动止损触发 (%)</Label>
                <Input type="number" step="0.1" value={showEditRules.trailing_trigger_pct ?? ''} onChange={e => setShowEditRules({ ...showEditRules, trailing_trigger_pct: e.target.value ? Number(e.target.value) : null })} placeholder="从高点回撤多少开始追踪" />
              </div>
              <div className="space-y-1.5">
                <Label>移动止损回撤 (%)</Label>
                <Input type="number" step="0.1" value={showEditRules.trailing_stop_pct ?? ''} onChange={e => setShowEditRules({ ...showEditRules, trailing_stop_pct: e.target.value ? Number(e.target.value) : null })} placeholder="追踪中再回撤多少止损" />
              </div>
              <div className="space-y-1.5 col-span-2">
                <Label>时间止损 (天)</Label>
                <Input type="number" value={showEditRules.max_holding_days ?? ''} onChange={e => setShowEditRules({ ...showEditRules, max_holding_days: e.target.value ? Number(e.target.value) : null })} placeholder="持仓超过多少天后提醒" />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="outline" onClick={() => setShowEditRules(null)}>取消</Button>
            <Button onClick={handleUpdateRules}>保存</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* ==== Edit Account Dialog ==== */}
      <Dialog open={!!showEditAcct} onOpenChange={v => !v && setShowEditAcct(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑账户</DialogTitle>
          </DialogHeader>
          {showEditAcct && (
            <div className="grid grid-cols-2 gap-3 pt-2">
              <div className="space-y-1.5 col-span-2">
                <Label>账户名称</Label>
                <Input value={showEditAcct.name} onChange={e => setShowEditAcct({ ...showEditAcct, name: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label>券商</Label>
                <Input value={showEditAcct.broker || ''} onChange={e => setShowEditAcct({ ...showEditAcct, broker: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label>初始资金</Label>
                <Input type="number" value={showEditAcct.initial_capital} onChange={e => setShowEditAcct({ ...showEditAcct, initial_capital: Number(e.target.value) })} />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="outline" onClick={() => setShowEditAcct(null)}>取消</Button>
            <Button onClick={handleSaveEditAcct}>保存</Button>
          </div>
        </DialogContent>
      </Dialog>

      <StockTradeHistoryDialog
        open={!!historyStock}
        onOpenChange={o => { if (!o) setHistoryStock(null) }}
        symbol={historyStock?.symbol ?? null}
        name={historyStock?.name}
      />
    </div>
  )
}