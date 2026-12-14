import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Receipt, Trash2 } from 'lucide-react'
import { fetchAPI } from '@panwatch/api/client'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@panwatch/base-ui/components/ui/select'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { useConfirm } from '@panwatch/base-ui/components/ui/confirm-dialog'
import { TablePagination, DEFAULT_PAGE_SIZE } from '@/components/table-pagination'
import { cashFlowKey, matchCashFlows } from '@/lib/cash-flow-link'
import { marketSignTextClass } from '@/lib/market-colors'

interface CashFlowRow {
  id: number
  account_id: number
  account_name: string
  direction: 'in' | 'out'
  amount: number
  balance_before: number
  balance_after: number
  source: string
  note: string
  occurred_at: string
}

interface CashFlowPage {
  total: number
  limit: number
  offset: number
  flows: CashFlowRow[]
}

interface AccountRow {
  id: number
  name: string
}

const CF_RAIL_W = 500
const CF_DOT_X = 488

const sourceLabel = (source: string) => {
  switch (source) {
    case 'opening':
      return '期初'
    case 'edit':
      return '账户编辑'
    case 'import':
      return '模板导入'
    case 'adjust':
      return '手工校正'
    default:
      return source || '--'
  }
}

const fmtAmount = (value: number | null | undefined) =>
  value == null ? '--' : value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export default function CashFlows() {
  const navigate = useNavigate()
  const { toast } = useToast()
  const confirmAction = useConfirm()
  const [searchParams, setSearchParams] = useSearchParams()
  const accountId = searchParams.get('account_id') || 'all'
  const [direction, setDirection] = useState('all')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  const [rows, setRows] = useState<CashFlowRow[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [accounts, setAccounts] = useState<AccountRow[]>([])
  const [reloadToken, setReloadToken] = useState(0)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [cfLines, setCfLines] = useState<{ d: string; inKey: string; outKey: string; orphan?: boolean }[]>([])
  const [cfRailHeight, setCfRailHeight] = useState(0)
  const cfRailRef = useRef<HTMLDivElement | null>(null)
  const cfRowRefs = useRef(new Map<string, HTMLTableRowElement>())

  useEffect(() => {
    fetchAPI<AccountRow[]>('/accounts')
      .then(setAccounts)
      .catch(() => {})
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const params = new URLSearchParams({
      limit: String(pageSize),
      offset: String(page * pageSize),
    })
    if (accountId !== 'all') params.set('account_id', accountId)
    if (direction !== 'all') params.set('direction', direction)
    fetchAPI<CashFlowPage>(`/accounts/cash-flows?${params.toString()}`)
      .then(data => {
        if (cancelled) return
        // 删空了非首页时回退一页，避免停留在空白页。
        if (data.flows.length === 0 && page > 0) {
          setPage(page - 1)
          return
        }
        setRows(data.flows)
        setTotal(data.total)
      })
      .catch(e => {
        if (!cancelled) toast(e instanceof Error ? e.message : '加载资金变动记录失败', 'error')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [accountId, direction, page, pageSize, reloadToken, toast])

  const changeAccount = (value: string) => {
    setPage(0)
    setSearchParams(value === 'all' ? {} : { account_id: value })
  }

  const changeDirection = (value: string) => {
    setPage(0)
    setDirection(value)
  }

  const hasFilter = accountId !== 'all' || direction !== 'all'

  // 只有当前页已加载全部流水时才配对；只看一页会漏掉跨页的转入，算出错误的差额和连线。
  const showFlowAnalysis = !loading && total > 0 && rows.length === total
  const flowMatch = useMemo(
    () => (showFlowAnalysis ? matchCashFlows(rows, 'lifo') : null),
    [rows, showFlowAnalysis],
  )

  useLayoutEffect(() => {
    if (!flowMatch) {
      setCfLines([])
      setCfRailHeight(0)
      return
    }
    const container = cfRailRef.current
    if (!container) return

    const measure = () => {
      const baseTop = container.getBoundingClientRect().top
      const yOf = new Map<string, { top: number; h: number }>()
      cfRowRefs.current.forEach((el, key) => {
        const rect = el.getBoundingClientRect()
        yOf.set(key, { top: rect.top - baseTop, h: rect.height })
      })

      const spans = flowMatch.links
        .map(link => {
          const a = yOf.get(link.inKey)
          const b = yOf.get(link.outKey)
          if (!a || !b) return null
          const ay = a.top + a.h / 2
          const by = b.top + b.h / 2
          return { y1: Math.min(ay, by), y2: Math.max(ay, by), inKey: link.inKey, outKey: link.outKey }
        })
        .filter((sp): sp is { y1: number; y2: number; inKey: string; outKey: string } => sp !== null)

      // 被其它线整段包住的走内侧，避免多条线重叠成一团
      const withDepth = spans.map(sp => ({
        ...sp,
        depth: spans.filter(other => other !== sp
          && other.y1 <= sp.y1 && other.y2 >= sp.y2
          && !(other.y1 === sp.y1 && other.y2 === sp.y2)).length,
      }))

      const byDepth = new Map<number, typeof withDepth>()
      for (const item of withDepth) {
        const arr = byDepth.get(item.depth) || []
        arr.push(item)
        byDepth.set(item.depth, arr)
      }
      const next: { d: string; inKey: string; outKey: string; orphan?: boolean }[] = []
      for (const [depth, group] of [...byDepth].sort((a, b) => a[0] - b[0])) {
        group.sort((a, b) => a.y1 - b.y1)
        const laneEnds: number[] = []
        for (const sp of group) {
          let lane = laneEnds.findIndex(end => end < sp.y1)
          if (lane === -1) {
            lane = laneEnds.length
            laneEnds.push(sp.y2)
          } else {
            laneEnds[lane] = sp.y2
          }
          // 深度不封顶：每个嵌套层都有独立水平通道，避免超过 5 条线后叠在同一 x。
          const x = Math.min(12 + depth * 14 + lane * 9, CF_DOT_X - 2)
          next.push({
            d: `M ${CF_DOT_X} ${sp.y1} H ${x} V ${sp.y2} H ${CF_DOT_X}`,
            inKey: sp.inKey,
            outKey: sp.outKey,
          })
        }
      }
      // 缺口转出画向下的悬空线：不连任何转入，走最外层通道，按纵向位置分配独立 lane，避免互相重叠。
      const railHeight = container.scrollHeight
      const orphanYs = flowMatch.orphanOutKeys
        .map(key => {
          const r = yOf.get(key)
          return r ? { key, y: r.top + r.h / 2 } : null
        })
        .filter((v): v is { key: string; y: number } => v !== null)
        .sort((a, b) => a.y - b.y)
      const orphanEnds: number[] = []
      for (const orphan of orphanYs) {
        let lane = orphanEnds.findIndex(end => end < orphan.y)
        if (lane === -1) {
          lane = orphanEnds.length
          orphanEnds.push(railHeight)
        }
        const x = Math.max(4, 10 - lane * 5)
        const endY = Math.min(railHeight, orphan.y + 40)
        next.push({
          d: `M ${CF_DOT_X} ${orphan.y} H ${x} V ${endY}`,
          inKey: `orphan-${orphan.key}`,
          outKey: orphan.key,
          orphan: true,
        })
      }
      setCfLines(next)
      setCfRailHeight(railHeight)
    }

    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure)
      ro.observe(container)
      return () => ro.disconnect()
    }
  }, [flowMatch, rows])

  const handleDelete = async (row: CashFlowRow) => {
    const confirmed = await confirmAction(
      `删除 ${row.occurred_at} ${row.account_name} 的${row.direction === 'in' ? '转入' : '转出'}流水（${fmtAmount(row.amount)} 元）？\n此操作不可恢复，账户可用资金保持不变；删除后流水与余额可能对不上，可另行记一笔校正流水。`,
      { destructive: true, confirmLabel: '删除' },
    )
    if (!confirmed) return
    setDeletingId(row.id)
    try {
      await fetchAPI(`/accounts/cash-flows/${row.id}`, { method: 'DELETE' })
      toast('已删除流水，账户可用资金未变', 'success')
      setReloadToken(token => token + 1)
    } catch (e) {
      toast(e instanceof Error ? e.message : '删除失败', 'error')
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Receipt className="h-5 w-5 text-primary" />
          <h1 className="text-lg font-bold">资金变动记录</h1>
          <span className="text-sm text-muted-foreground">— 银行转入/转出流水，共 {total} 条</span>
        </div>
        <Button variant="outline" size="sm" onClick={() => navigate('/portfolio')}>返回持仓</Button>
      </div>

      <div className="card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="text-base font-semibold">资金流水</div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={accountId} onValueChange={changeAccount}>
              <SelectTrigger className="h-8 w-40 text-sm" aria-label="按账户筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部账户</SelectItem>
                {accounts.map(account => (
                  <SelectItem key={account.id} value={String(account.id)}>{account.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={direction} onValueChange={changeDirection}>
              <SelectTrigger className="h-8 w-28 text-sm" aria-label="按方向筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部方向</SelectItem>
                <SelectItem value="in">转入</SelectItem>
                <SelectItem value="out">转出</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {loading ? (
          <div className="py-16 text-center text-muted-foreground">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="py-16 text-center text-muted-foreground">
            {hasFilter ? '没有符合筛选条件的资金变动记录。' : '暂无资金变动记录。编辑账户余额后会自动生成流水。'}
          </div>
        ) : (
          <div ref={cfRailRef} className="relative overflow-x-auto scrollbar">
            {flowMatch && (
              <svg
                className="pointer-events-none absolute left-0 top-0 z-10 text-primary"
                width={CF_RAIL_W}
                height={cfRailHeight}
                aria-hidden="true"
              >
                {cfLines.map(line => (
                  <path
                    key={`${line.inKey}-${line.outKey}`}
                    d={line.d}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.2}
                    className={line.orphan ? 'opacity-40' : undefined}
                    strokeDasharray={line.orphan ? '3 3' : undefined}
                    data-testid={line.orphan ? 'cf-orphan-line' : 'cf-pair-line'}
                  />
                ))}
              </svg>
            )}
            <table className="w-full text-[12px]" style={{ marginLeft: flowMatch ? CF_RAIL_W : 0 }}>
              <thead>
                <tr className="border-b border-border/30 bg-accent/20 text-left text-[11px] font-semibold text-muted-foreground">
                  <th className="whitespace-nowrap px-4 py-2">时间</th>
                  <th className="whitespace-nowrap px-4 py-2">账户</th>
                  <th className="whitespace-nowrap px-4 py-2">方向</th>
                  <th className="whitespace-nowrap px-4 py-2 text-right">金额</th>
                  {flowMatch && <th className="whitespace-nowrap px-4 py-2 text-right">差额（累计）</th>}
                  <th className="whitespace-nowrap px-4 py-2 text-right">变动前</th>
                  <th className="whitespace-nowrap px-4 py-2 text-right">变动后</th>
                  <th className="whitespace-nowrap px-4 py-2">来源</th>
                  <th className="whitespace-nowrap px-4 py-2">备注</th>
                  <th className="whitespace-nowrap px-4 py-2">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr
                    key={row.id}
                    ref={flowMatch ? el => {
                      if (el) cfRowRefs.current.set(cashFlowKey(row.id), el)
                    } : undefined}
                    className="border-b border-border/50 hover:bg-accent/30"
                  >
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono">{row.occurred_at}</td>
                    <td className="whitespace-nowrap px-4 py-2.5">{row.account_name}</td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <Badge className={row.direction === 'in' ? 'bg-market-up/10 text-market-up' : 'bg-market-down/10 text-market-down'}>
                        {row.direction === 'in' ? '转入' : '转出'}
                      </Badge>
                    </td>
                    <td className={`whitespace-nowrap px-4 py-2.5 text-right font-mono ${marketSignTextClass(row.direction === 'in' ? row.amount : -row.amount)}`}>
                      {row.direction === 'in' ? '+' : '-'}{fmtAmount(row.amount)}
                    </td>
                    {flowMatch && (
                      <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono">
                        {fmtAmount(flowMatch.runningByKey.get(cashFlowKey(row.id)) ?? 0)}
                      </td>
                    )}
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono text-muted-foreground">{fmtAmount(row.balance_before)}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono">{fmtAmount(row.balance_after)}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-xs text-muted-foreground">{sourceLabel(row.source)}</td>
                    <td className="max-w-[16rem] truncate px-4 py-2.5 text-xs text-muted-foreground" title={row.note || undefined}>
                      {row.note || '—'}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive hover:text-destructive"
                        title="删除该流水（账户可用资金不变）"
                        aria-label={`删除 ${row.occurred_at} ${row.account_name} 的资金流水`}
                        disabled={deletingId !== null}
                        onClick={() => void handleDelete(row)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <TablePagination
          page={page}
          pageSize={pageSize}
          total={total}
          disabled={loading || deletingId !== null}
          onPageChange={setPage}
          onPageSizeChange={size => {
            setPageSize(size)
            setPage(0)
          }}
        />
      </div>
    </div>
  )
}
