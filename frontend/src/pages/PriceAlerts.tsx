import { useConfirm } from '@panwatch/base-ui/components/ui/confirm-dialog'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Plus, RefreshCw, Play, Trash2, BarChart3, BellRing, TrendingUp } from 'lucide-react'
import { fetchAPI, stocksApi, type NotifyChannel } from '@panwatch/api'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@panwatch/base-ui/components/ui/dialog'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { useTranslation } from 'react-i18next'
import PriceAlertFormDialog, { type AlertConditionItem, type PriceAlertFormState, type PriceAlertSubmitPayload } from '@panwatch/biz-ui/components/price-alert-form-dialog'
import { useGuidedTour } from '@/components/onboarding/GuidedTour'
import { getCurrentLocale } from '@/i18n'

interface Delivery {
  id: number
  event_id: string
  channel_id: number | null
  status: string
  attempts: number
  max_attempts: number
  next_attempt_at: string | null
  delivered_at: string | null
  error_code: string
}
interface MonitoringHealth {
  total_rules: number
  truncated: boolean
  scan: { status: string; last_completed_at: string | null; next_scan_at: string | null }
  delivery_counts: Record<string, number>
  items: { rule_id: number; status: string; last_checked_at: string | null; last_success_at: string | null; next_scan_at: string | null; consecutive_failures: number; quota: { used: number; limit: number; unlimited: boolean }; deliveries: Record<string, number> }[]
}

type RuleOp = 'and' | 'or'

interface StockItem {
  id: number
  symbol: string
  name: string
  market: string
}

interface AlertRule {
  id: number
  stock_id: number
  stock_symbol: string
  stock_name: string
  market: string
  name: string
  enabled: boolean
  condition_group: {
    op: RuleOp
    items: AlertConditionItem[]
  }
  sr_kind: '' | 'support' | 'resistance'
  sr_band_pct: number
  sr_last_value: number | null
  sr_last_sync_at: string | null
  market_hours_mode: 'always' | 'trading_only'
  cooldown_minutes: number
  max_triggers_per_day: number
  repeat_mode: 'once' | 'repeat'
  expire_at: string | null
  notify_channel_ids: number[]
  last_trigger_at: string | null
  trigger_count_today: number
  trigger_date: string
}

interface AlertHit {
  id: number
  trigger_time: string
  trigger_snapshot: Record<string, any>
  notify_success: boolean
  notify_error: string
  deliveries: Delivery[]
}

interface SrSyncLog {
  id: number
  stock_id: number
  rule_id: number | null
  sr_kind: 'support' | 'resistance'
  status: string
  old_value: number | null
  new_value: number | null
  old_lower: number | null
  old_upper: number | null
  new_lower: number | null
  new_upper: number | null
  change_pct: number | null
  source: string
  message: string
  synced_at: string
}

const DEFAULT_FORM: PriceAlertFormState = {
  stock_id: 0,
  name: '',
  op: 'and',
  items: [{ type: 'price', op: '>=', value: 0 }],
  market_hours_mode: 'trading_only',
  cooldown_minutes: 30,
  max_triggers_per_day: 3,
  repeat_mode: 'repeat',
  expire_at: '',
  notify_channel_ids: [],
}

function fmt(iso?: string | null): string {
  if (!iso) return '--'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '--'
  return d.toLocaleString(getCurrentLocale(), { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function conditionText(item: AlertConditionItem, translate: (key: string) => string): string {
  const TYPE_LABEL: Record<string, string> = {
    price: translate('conditions.price'), change_pct: translate('conditions.change_pct'), turnover: translate('conditions.turnover'), volume: translate('conditions.volume'), volume_ratio: translate('conditions.volume_ratio'),
  }
  if (item.op === 'between' && Array.isArray(item.value)) {
    return `${TYPE_LABEL[item.type] || item.type} ∈ [${item.value[0]}, ${item.value[1]}]`
  }
  return `${TYPE_LABEL[item.type] || item.type} ${item.op} ${Array.isArray(item.value) ? item.value.join('~') : item.value}`
}

export default function PriceAlertsPage() {
  const tour = useGuidedTour()
  const { t } = useTranslation('configuration')
  const confirmAction = useConfirm()
  const alertT = (key: string, options?: Record<string, unknown>) =>
    (t as unknown as (translationKey: string, interpolation?: Record<string, unknown>) => string)(
      `priceAlerts.${key}`,
      options,
    )
  const { toast } = useToast()
  const location = useLocation()
  const [loading, setLoading] = useState(true)
  const [rules, setRules] = useState<AlertRule[]>([])
  const [stocks, setStocks] = useState<StockItem[]>([])
  const [channels, setChannels] = useState<NotifyChannel[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [form, setForm] = useState<PriceAlertFormState>(DEFAULT_FORM)
  const [hitsOpen, setHitsOpen] = useState(false)
  const [hitRule, setHitRule] = useState<AlertRule | null>(null)
  const [hits, setHits] = useState<AlertHit[]>([])
  const [health, setHealth] = useState<MonitoringHealth | null>(null)
  const [retryingId, setRetryingId] = useState<number | null>(null)
  const [scanRunning, setScanRunning] = useState(false)
  const [srLogsOpen, setSrLogsOpen] = useState(false)
  const [srLogs, setSrLogs] = useState<SrSyncLog[]>([])
  const [srSyncing, setSrSyncing] = useState(false)
  const handledSearchRef = useRef<string | null>(null)
  const handledSrLogRef = useRef<string | null>(null)

  const stockOptions = useMemo(() => stocks, [stocks])
  const srRuleCount = useMemo(() => rules.filter(r => Boolean(r.sr_kind)).length, [rules])
  const srLastSyncAt = useMemo(() => {
    const times = rules
      .map(r => r.sr_last_sync_at)
      .filter((value): value is string => Boolean(value))
      .sort()
    return times.length ? times[times.length - 1] : null
  }, [rules])

  const load = async () => {
    setLoading(true)
    try {
      const [ruleData, stockData, channelData, healthData] = await Promise.all([
        fetchAPI<AlertRule[]>('/price-alerts'),
        stocksApi.list(),
        fetchAPI<NotifyChannel[]>('/channels'),
        fetchAPI<MonitoringHealth>('/price-alerts/health'),
      ])
      setHealth(healthData)
      setRules(ruleData || [])
      setStocks(stockData || [])
      setChannels(channelData || [])
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.loadFailed'), 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  useEffect(() => {
    const search = location.search || ''
    if (handledSrLogRef.current === search) return
    handledSrLogRef.current = search
    const params = new URLSearchParams(search)
    if (params.get('srLog') === '1') {
      setSrLogsOpen(true)
      void openSrLogs()
    }
    // openSrLogs 每次渲染都会重建；这里只按 URL 变化触发，避免重复拉取日志。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search])

  useEffect(() => {
    if (loading) return
    const search = location.search || ''
    if (handledSearchRef.current === search) return
    handledSearchRef.current = search

    const params = new URLSearchParams(search)
    const qStockId = Number(params.get('stock_id') || 0)
    const qSymbol = String(params.get('symbol') || '').trim().toUpperCase()
    const qMarket = String(params.get('market') || '').trim().toUpperCase() || 'CN'
    const qName = String(params.get('name') || '').trim()
    const hasStockPrefill = qStockId > 0 || Boolean(qSymbol) || Boolean(qName)

    // 侧边栏菜单会切回不带参数的 /alerts；此时若新建弹窗还开着，应自动收起，
    // 否则用户会误以为“价格提醒”菜单就是新建规则弹窗。
    if (!hasStockPrefill) {
      setFormOpen(false)
      setEditingId(null)
      return
    }

    const openWithStock = async () => {
      let target = stocks.find(s => qStockId > 0 ? s.id === qStockId : (s.symbol === qSymbol && s.market === qMarket))
      if (!target && qSymbol) {
        try {
          target = await stocksApi.create({ symbol: qSymbol, market: qMarket, name: qName || qSymbol })
          if (target) setStocks(prev => prev.some(s => s.id === target!.id) ? prev : [target!, ...prev])
        } catch {
          // ignore and fallback to manual select
        }
      }
      setEditingId(null)
      setForm({
        ...DEFAULT_FORM,
        stock_id: target?.id || stockOptions[0]?.id || 0,
        name: target ? `${target.name} ${alertT('title')}` : (qName ? `${qName} ${alertT('title')}` : ''),
      })
      setFormOpen(true)
    }
    void openWithStock()
    // alertT/openWithStock 随渲染重建；只按数据和 URL 变化触发，避免重复打开弹窗。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, location.search, stockOptions, stocks])

  const retryDelivery = async (delivery: Delivery) => {
    // Keep one modal active while asking. Sibling modal layers can otherwise
    // send Escape to the history dialog instead of the confirmation.
    setHitsOpen(false)
    const confirmed = await confirmAction(alertT('health.retryConfirm'))
    setHitsOpen(true)
    if (!confirmed) return
    setRetryingId(delivery.id)
    try {
      await fetchAPI(`/price-alerts/deliveries/${delivery.id}/retry`, { method: 'POST' })
      if (hitRule) await openHits(hitRule)
      await load()
      toast(alertT('health.retryQueued'), 'success')
    } catch (error) {
      toast(error instanceof Error ? error.message : alertT('health.retryFailed'), 'error')
    } finally {
      setRetryingId(null)
    }
  }

  const openCreate = () => {
    setEditingId(null)
    setForm({
      ...DEFAULT_FORM,
      stock_id: (tour?.active ? tour.status?.selected_stock?.id : null) || stockOptions[0]?.id || 0,
    })
    setFormOpen(true)
  }

  const openEdit = (r: AlertRule) => {
    setEditingId(r.id)
    setForm({
      stock_id: r.stock_id,
      name: r.name || '',
      op: (r.condition_group?.op || 'and') as RuleOp,
      items: (r.condition_group?.items || [{ type: 'price', op: '>=', value: 0 }]) as AlertConditionItem[],
      market_hours_mode: (r.market_hours_mode || 'trading_only') as any,
      cooldown_minutes: r.cooldown_minutes ?? 30,
      max_triggers_per_day: r.max_triggers_per_day ?? 3,
      repeat_mode: (r.repeat_mode || 'repeat') as any,
      expire_at: r.expire_at || '',
      notify_channel_ids: r.notify_channel_ids || [],
    })
    setFormOpen(true)
  }

  const submitForm = async (payload: PriceAlertSubmitPayload) => {
    if (!payload.stock_id) {
      toast(alertT('messages.selectStock'), 'error')
      return
    }
    if (!payload.condition_group?.items?.length) {
      toast(alertT('messages.addCondition'), 'error')
      return
    }
    setSaving(true)
    try {
      if (editingId) {
        await fetchAPI(`/price-alerts/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) })
      } else {
        await fetchAPI('/price-alerts', { method: 'POST', body: JSON.stringify(payload) })
      }
      setFormOpen(false)
      await load()
      toast(alertT('messages.saved'), 'success')
      void tour?.refresh()
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.saveFailed'), 'error')
    } finally {
      setSaving(false)
    }
  }

  const toggleRule = async (r: AlertRule) => {
    try {
      await fetchAPI(`/price-alerts/${r.id}/toggle`, { method: 'POST', body: JSON.stringify({ enabled: !r.enabled }) })
      await load()
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.toggleFailed'), 'error')
    }
  }

  const removeRule = async (r: AlertRule) => {
    if (!(await confirmAction(alertT('messages.deleteConfirm', { name: r.name || r.stock_name }), { destructive: true }))) return
    try {
      await fetchAPI(`/price-alerts/${r.id}`, { method: 'DELETE' })
      await load()
      toast(alertT('messages.deleted'), 'success')
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.deleteFailed'), 'error')
    }
  }

  const runScan = async () => {
    setScanRunning(true)
    try {
      const res = await fetchAPI<any>('/price-alerts/scan', { method: 'POST' })
      toast(alertT('messages.scanDone', { triggered: res?.triggered || 0, skipped: res?.skipped || 0 }), 'success')
      await load()
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.scanFailed'), 'error')
    } finally {
      setScanRunning(false)
    }
  }

  const openSrLogs = async () => {
    try {
      const data = await fetchAPI<SrSyncLog[]>('/price-alerts/sr/logs?limit=200')
      setSrLogs(data || [])
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.loadFailed'), 'error')
    }
  }

  const runSrSync = async () => {
    setSrSyncing(true)
    try {
      const res = await fetchAPI<{ created: number; updated: number; unchanged: number; errors: number; notifications: number }>('/price-alerts/sr/sync', { method: 'POST' })
      toast(alertT('messages.srSyncDone', { created: res?.created || 0, updated: res?.updated || 0, errors: res?.errors || 0 }), 'success')
      await load()
      await openSrLogs()
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.srSyncFailed'), 'error')
    } finally {
      setSrSyncing(false)
    }
  }

  const testRule = async (r: AlertRule) => {
    try {
      const res = await fetchAPI<any>(`/price-alerts/${r.id}/test`, { method: 'POST' })
      const st = (res?.items || [])[0]?.status || 'unknown'
      toast(alertT('messages.testDone', {
        status: alertT(`testStatuses.${st}`, { defaultValue: st }),
      }), 'info')
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.testFailed'), 'error')
    }
  }

  const openHits = async (r: AlertRule) => {
    setHitRule(r)
    setHitsOpen(true)
    try {
      const data = await fetchAPI<AlertHit[]>(`/price-alerts/${r.id}/hits?limit=50`)
      setHits(data || [])
    } catch (e) {
      toast(e instanceof Error ? e.message : alertT('messages.hitsFailed'), 'error')
      setHits([])
    }
  }

  return (
    <div>
      <div className="mb-4 md:mb-8">
        <h1 className="text-[20px] md:text-[22px] font-bold text-foreground tracking-tight">{alertT('title')}</h1>
        <p className="text-[12px] md:text-[13px] text-muted-foreground mt-0.5 md:mt-1">{alertT('description')}</p>
      </div>

      <section id="auto-sr" className="card p-4 mb-4 border-primary/20 bg-primary/5" aria-label={alertT('srPanel.title')}>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <TrendingUp className="w-4 h-4" />
              </span>
              <h2 className="text-sm font-semibold">{alertT('srPanel.title')}</h2>
              <span className="text-[11px] px-2 py-0.5 rounded bg-primary/10 text-primary">{alertT('srPanel.autoSchedule')}</span>
            </div>
            <p className="mt-2 text-[12px] text-muted-foreground">{alertT('srPanel.description')}</p>
            <p className="mt-1 text-[11px] text-muted-foreground/80">
              {alertT('srPanel.ruleCount', { count: srRuleCount })} · {alertT('srPanel.lastSync', { time: fmt(srLastSyncAt) })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button variant="secondary" size="sm" className="h-9" onClick={() => { setSrLogsOpen(true); void openSrLogs() }}>
              <BarChart3 className="w-4 h-4" />
              {alertT('srPanel.viewLogs')}
            </Button>
            <Button size="sm" className="h-9" onClick={runSrSync} disabled={srSyncing}>
              {srSyncing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              {alertT('srPanel.syncNow')}
            </Button>
          </div>
        </div>
      </section>

      <div className="card p-4 mb-4 flex items-center justify-between gap-2">
        <div className="text-[12px] text-muted-foreground">{alertT('ruleCount', { count: rules.length })}</div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" className="h-8" onClick={runScan} disabled={scanRunning}>
            {scanRunning ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {alertT('scan')}
          </Button>
          <Button data-tour="add-alert" size="sm" className="h-8" onClick={openCreate}>
            <Plus className="w-3.5 h-3.5" />
            {alertT('create')}
          </Button>
        </div>
      </div>

      <section className="card p-4 mb-4 space-y-2" aria-label={alertT('health.title')}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{alertT('health.title')}</h2>
          <Button variant="secondary" size="sm" onClick={load} disabled={loading}>{alertT('health.refresh')}</Button>
        </div>
        {health ? <>
          <p className="text-xs text-muted-foreground">{alertT(`health.statuses.${health.scan.status}`)} · {alertT('health.lastScan', { time: fmt(health.scan.last_completed_at) })} · {alertT('health.nextScan', { time: fmt(health.scan.next_scan_at) })}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label={alertT('health.deliveryTitle')}>
            {['pending', 'sending', 'retry', 'failed', 'blocked', 'delivered'].map(status => <span key={status}>{alertT(`health.deliveryStates.${status}`)}: {health.delivery_counts[status] || 0}</span>)}
          </div>
          {health.truncated && <p className="text-xs text-muted-foreground">{alertT('health.truncated')}</p>}
        </> : <p className="text-xs text-muted-foreground">{alertT('health.unavailable')}</p>}
        <p className="text-xs text-muted-foreground">{alertT('health.boundary')}</p>
      </section>

      {loading ? (
        <div className="flex items-center justify-center py-20"><span className="w-5 h-5 border-2 border-primary/30 border-t-primary rounded-full animate-spin" /></div>
      ) : rules.length === 0 ? (
        <div className="card p-8 text-center">
          <BellRing className="w-6 h-6 mx-auto text-muted-foreground" />
          <div className="mt-2 text-[14px] text-foreground">{alertT('emptyTitle')}</div>
          <div className="mt-1 text-[12px] text-muted-foreground">{alertT('emptyDescription')}</div>
        </div>
      ) : (
        <div className="space-y-3">
          {rules.map(r => (
            <div key={r.id} className="card p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[14px] font-semibold">{r.name || `${r.stock_name} ${alertT('title')}`}</span>
                    <span className="text-[11px] px-2 py-0.5 rounded bg-accent/50 text-muted-foreground">{r.market}:{r.stock_symbol}</span>
                    {r.sr_kind && <span className="text-[11px] px-2 py-0.5 rounded bg-primary/15 text-primary">{alertT(r.sr_kind === 'support' ? 'srSupport' : 'srResistance')} · {r.sr_kind === 'support' ? '<' : '>'} {r.sr_last_value != null ? r.sr_last_value.toFixed(2) : '--'}</span>}
                    <span className={`text-[11px] px-2 py-0.5 rounded ${r.enabled ? 'bg-emerald-500/15 text-emerald-500' : 'bg-muted text-muted-foreground'}`}>{r.enabled ? alertT('enabled') : alertT('paused')}</span>
                  </div>
                  <div className="mt-2 text-[12px] text-muted-foreground">
                    {(r.condition_group?.items || []).map(item => conditionText(item, key => alertT(key))).join(r.condition_group?.op === 'or' ? ` ${alertT('conditions.or')} ` : ` ${alertT('conditions.and')} `)}
                  </div>
                  <div className="mt-1 text-[11px] text-muted-foreground/80">
                    {alertT('cooldown', { minutes: r.cooldown_minutes })} · {alertT('dailyLimit', { count: r.max_triggers_per_day })} · {alertT('lastTrigger', { time: fmt(r.last_trigger_at) })}
                  </div>
                  {health?.items.filter(item => item.rule_id === r.id).map(item => <div key={item.rule_id} className="mt-2 text-xs space-y-1 break-words">
                    <p className={item.consecutive_failures > 0 || item.status === 'daily_limit' || item.status === 'monitoring_delayed' ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}>{alertT(`health.statuses.${item.status}`)} · {alertT('health.failures', { count: item.consecutive_failures })}</p>
                    <p className="text-muted-foreground">{alertT('health.lastCheck', { time: fmt(item.last_checked_at) })} · {alertT('health.lastSuccess', { time: fmt(item.last_success_at) })}</p>
                    <p className="text-muted-foreground">{alertT('health.quota', { used: item.quota.used, limit: item.quota.unlimited ? alertT('health.unlimited') : item.quota.limit })}</p>
                    <p className="text-muted-foreground">{['pending', 'retry', 'failed', 'blocked'].map(status => `${alertT(`health.deliveryStates.${status}`)}: ${item.deliveries[status] || 0}`).join(' · ')}</p>
                  </div>)}
                </div>
                {/* Desktop: buttons on the right */}
                <div className="hidden md:flex items-center gap-1.5 shrink-0">
                  <Button variant="secondary" size="sm" className="h-8 px-2.5" onClick={() => testRule(r)}>{alertT('test')}</Button>
                  <Button variant="secondary" size="sm" className="h-8 px-2.5" onClick={() => openHits(r)} aria-label={alertT('hits.title')}><BarChart3 className="w-3.5 h-3.5" /></Button>
                  <Button variant="secondary" size="sm" className="h-8 px-2.5" onClick={() => openEdit(r)}>{alertT('edit')}</Button>
                  <Button variant={r.enabled ? 'destructive' : 'default'} size="sm" className="h-8 px-2.5" onClick={() => toggleRule(r)}>{r.enabled ? alertT('disable') : alertT('enable')}</Button>
                  <Button variant="secondary" size="sm" className="h-8 px-2.5" onClick={() => removeRule(r)}><Trash2 className="w-3.5 h-3.5" /></Button>
                </div>
              </div>
              {/* Mobile: buttons at bottom */}
              <div className="flex md:hidden items-center gap-1.5 mt-3 pt-3 border-t border-border/30">
                <Button variant="secondary" size="sm" className="h-7 px-2 text-[11px]" onClick={() => testRule(r)}>{alertT('test')}</Button>
                <Button variant="secondary" size="sm" className="h-7 px-2 text-[11px]" onClick={() => openHits(r)} aria-label={alertT('hits.title')}><BarChart3 className="w-3 h-3" /></Button>
                <Button variant="secondary" size="sm" className="h-7 px-2 text-[11px]" onClick={() => openEdit(r)}>{alertT('edit')}</Button>
                <div className="flex-1" />
                <Button variant={r.enabled ? 'destructive' : 'default'} size="sm" className="h-7 px-2 text-[11px]" onClick={() => toggleRule(r)}>{r.enabled ? alertT('disable') : alertT('enable')}</Button>
                <Button variant="secondary" size="sm" className="h-7 px-2 text-[11px]" onClick={() => removeRule(r)}><Trash2 className="w-3 h-3" /></Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <PriceAlertFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={editingId ? alertT('editor.editTitle') : alertT('editor.createTitle')}
        description={alertT('editor.description')}
        stocks={stockOptions}
        channels={channels}
        initial={form}
        submitting={saving}
        submitLabel={alertT('editor.submit')}
        onSubmit={submitForm}
      />

      <Dialog open={hitsOpen} onOpenChange={setHitsOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{alertT('hits.title')}</DialogTitle>
            <DialogDescription>{hitRule?.name || '--'}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto scrollbar space-y-2">
            {hits.length === 0 ? (
              <div className="text-[12px] text-muted-foreground text-center py-6">{alertT('hits.empty')}</div>
            ) : hits.map(h => (
              <div key={h.id} className="rounded border border-border/40 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[12px] text-muted-foreground">{fmt(h.trigger_time)}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {h.deliveries?.length ? alertT('health.deliveryTitle') : (h.notify_success ? alertT('hits.notifySuccess') : alertT('health.legacyUnknown'))}
                  </div>
                </div>
                {(h.deliveries || []).map(delivery => <div key={delivery.id} className="mt-2 rounded bg-accent/20 p-2 text-xs space-y-1 break-words">
                  <p>{alertT('health.channel', { id: delivery.channel_id ?? '--' })} · {alertT(`health.deliveryStates.${delivery.status}`)} · {alertT('health.attempts', { count: delivery.attempts, max: delivery.max_attempts })}</p>
                  <p className="font-mono">{delivery.event_id}</p>
                  {delivery.error_code && <p className="text-amber-600 dark:text-amber-400">{alertT(`health.errors.${delivery.error_code}`)}</p>}
                  {delivery.next_attempt_at && <p>{alertT('health.nextRetry', { time: fmt(delivery.next_attempt_at) })}</p>}
                  {delivery.delivered_at && <p>{alertT('health.acceptedAt', { time: fmt(delivery.delivered_at) })}</p>}
                  {['retry', 'failed', 'blocked'].includes(delivery.status) && delivery.channel_id !== null && <Button variant="secondary" size="sm" disabled={retryingId !== null} onClick={() => retryDelivery(delivery)}>{alertT('health.retry')}</Button>}
                </div>)}
                <div className="mt-2 text-[11px] bg-accent/20 rounded p-2 font-mono overflow-x-auto scrollbar">
                  {JSON.stringify(h.trigger_snapshot || {}, null, 2)}
                </div>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={srLogsOpen} onOpenChange={setSrLogsOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>{alertT('srLogsTitle')}</DialogTitle>
            <DialogDescription>{alertT('srLogsDescription')}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto scrollbar space-y-2">
            {srLogs.length === 0 ? (
              <div className="text-[12px] text-muted-foreground text-center py-6">{alertT('srLogsEmpty')}</div>
            ) : srLogs.map(log => (
              <div key={log.id} className="rounded border border-border/40 p-3 text-xs space-y-1 break-words">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">#{log.stock_id} · {alertT(log.sr_kind === 'support' ? 'srSupport' : 'srResistance')}</span>
                  <span className="px-1.5 py-0.5 rounded bg-accent/50 text-muted-foreground">{alertT(`srStatuses.${log.status}`)}</span>
                  <span className="text-muted-foreground">{fmt(log.synced_at)} · {log.source}</span>
                </div>
                {(log.old_value != null || log.new_value != null) && (
                  <p className="text-muted-foreground">
                    {alertT('srValueChange', { old: log.old_value != null ? log.old_value.toFixed(2) : '--', new: log.new_value != null ? log.new_value.toFixed(2) : '--' })}
                    {log.change_pct != null && ` · ${log.change_pct.toFixed(2)}%`}
                  </p>
                )}
                {(log.new_lower != null && log.new_upper != null) && (
                  <p className="text-muted-foreground font-mono">[{log.new_lower}, {log.new_upper}]</p>
                )}
                {log.message && <p className="text-muted-foreground">{log.message}</p>}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
