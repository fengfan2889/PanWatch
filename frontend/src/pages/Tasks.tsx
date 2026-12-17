import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Activity, ExternalLink, Play, RefreshCw, Timer } from 'lucide-react'
import { fetchAPI } from '@panwatch/api'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@panwatch/base-ui/components/ui/dialog'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { useTranslation } from 'react-i18next'
import { getCurrentLocale } from '@/i18n'

interface TaskItem {
  key: string
  name: string
  description?: string
  symbol?: string
  market?: string
  enabled?: boolean
  status?: string
  schedule?: string
  running?: boolean
  registered?: boolean
  last_run?: string | null
  next_run?: string | null
  created_at?: string | null
  runnable: boolean
  has_result?: boolean
  result_hint?: string
  history?: string | null
  note?: string
}

interface TaskGroup {
  kind: 'system' | 'agent' | 'price_alert' | 'assistant'
  label: string
  items: TaskItem[]
  link?: string | null
  link_label?: string
  error?: string
}

interface TasksResponse {
  generated_at: string
  groups: TaskGroup[]
}

interface RunResult {
  ok: boolean
  queued: boolean
  result?: Record<string, unknown>
  message?: string
}

function fmt(iso?: string | null): string {
  if (!iso) return '--'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return '--'
  return d.toLocaleString(getCurrentLocale(), { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export default function TasksPage() {
  const { t } = useTranslation('configuration')
  const taskT = (key: string, options?: Record<string, unknown>) =>
    (t as unknown as (translationKey: string, interpolation?: Record<string, unknown>) => string)(
      `taskCenter.${key}`, options,
    )
  const { toast } = useToast()
  const navigate = useNavigate()
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<TasksResponse | null>(null)
  const [runningKey, setRunningKey] = useState<string | null>(null)
  const [result, setResult] = useState<{ title: string; payload: RunResult } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetchAPI<TasksResponse>('/tasks')
      setData(res)
    } catch (e) {
      toast(e instanceof Error ? e.message : taskT('loadFailed'), 'error')
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => { void load() }, [load])

  const runTask = async (item: TaskItem) => {
    setRunningKey(item.key)
    try {
      const res = await fetchAPI<RunResult>(`/tasks/system/${encodeURIComponent(item.key)}/run`, { method: 'POST' })
      if (res?.queued) {
        toast(res.message || taskT('queued'), 'success')
      } else {
        setResult({ title: item.name, payload: res || {} })
        toast(taskT('runDone'), 'success')
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : taskT('runFailed'), 'error')
    } finally {
      setRunningKey(null)
    }
  }

  const openHistory = (item: TaskItem) => {
    if (item.history) navigate(item.history)
  }

  const statusBadge = (item: TaskItem) => {
    if (item.status) {
      return <Badge variant="secondary">{item.status}</Badge>
    }
    if (item.enabled === false) return <Badge variant="secondary">{taskT('disabled')}</Badge>
    if (item.running) return <Badge className="bg-emerald-500/15 text-emerald-500">{taskT('running')}</Badge>
    if (item.registered === false) return <Badge variant="secondary">{taskT('notRegistered')}</Badge>
    return <Badge variant="secondary">{taskT('idle')}</Badge>
  }

  return (
    <div>
      <div className="mb-4 md:mb-8 flex items-center justify-between gap-2">
        <div>
          <h1 className="text-[20px] md:text-[22px] font-bold text-foreground tracking-tight">{taskT('title')}</h1>
          <p className="text-[12px] md:text-[13px] text-muted-foreground mt-0.5 md:mt-1">{taskT('description')}</p>
        </div>
        <Button variant="secondary" size="sm" className="h-8" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          {taskT('refresh')}
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-20"><span className="w-5 h-5 border-2 border-primary/30 border-t-primary rounded-full animate-spin" /></div>
      ) : !data || data.groups.length === 0 ? (
        <div className="card p-8 text-center">
          <Timer className="w-6 h-6 mx-auto text-muted-foreground" />
          <div className="mt-2 text-[14px] text-foreground">{taskT('emptyTitle')}</div>
          <div className="mt-1 text-[12px] text-muted-foreground">{taskT('emptyDescription')}</div>
        </div>
      ) : (
        <div className="space-y-5">
          {data.groups.map(group => (
            <section key={group.kind} className="card p-4" aria-label={group.label}>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <Activity className="w-4 h-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold">{group.label}</h2>
                  <Badge variant="secondary">{group.items.length}</Badge>
                </div>
                {group.link && (
                  <Button variant="ghost" size="sm" className="h-7 text-[11px]" onClick={() => navigate(group.link!)}>
                    <ExternalLink className="w-3 h-3" />
                    {group.link_label || taskT('viewGroup')}
                  </Button>
                )}
              </div>
              {group.error && <p className="text-xs text-amber-600 dark:text-amber-400 mb-2">{taskT('groupError')}</p>}
              {group.items.length === 0 ? (
                <p className="text-xs text-muted-foreground py-3">{taskT('groupEmpty')}</p>
              ) : (
                <ul className="space-y-2 max-h-[420px] overflow-y-auto scrollbar">
                  {group.items.map(item => (
                    <li key={item.key} className="rounded border border-border/40 p-3 flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-medium">{item.name}</span>
                          {statusBadge(item)}
                          {(item.symbol || item.market) && <span className="text-[11px] px-1.5 py-0.5 rounded bg-accent/50 text-muted-foreground">{item.market}:{item.symbol}</span>}
                        </div>
                        {item.description && <p className="mt-1 text-[11px] text-muted-foreground">{item.description}</p>}
                        <p className="mt-1 text-[11px] text-muted-foreground/80">
                          {item.schedule && `${taskT('schedule')}: ${item.schedule} · `}
                          {taskT('lastRun')}: {fmt(item.last_run || item.created_at)} · {taskT('nextRun')}: {fmt(item.next_run)}
                        </p>
                        {item.note && <p className="mt-1 text-[11px] text-muted-foreground/70">{item.note}</p>}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {item.runnable && (
                          <Button size="sm" className="h-7 px-2 text-[11px]" onClick={() => void runTask(item)} disabled={runningKey === item.key}>
                            {runningKey === item.key ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            {taskT('run')}
                          </Button>
                        )}
                        {item.history && (
                          <Button variant="secondary" size="sm" className="h-7 px-2 text-[11px]" onClick={() => openHistory(item)}>
                            <Timer className="w-3 h-3" />
                            {taskT('history')}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}

      <Dialog open={result !== null} onOpenChange={open => { if (!open) setResult(null) }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{taskT('resultTitle', { name: result?.title || '' })}</DialogTitle>
            <DialogDescription>{taskT('resultDescription')}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto scrollbar rounded bg-accent/20 p-3 text-[11px] font-mono break-words">
            {JSON.stringify(result?.payload || {}, null, 2)}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
