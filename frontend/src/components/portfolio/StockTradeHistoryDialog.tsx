import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchAPI } from '@panwatch/api/client'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@panwatch/base-ui/components/ui/dialog'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { marketSignTextClass } from '@/lib/market-colors'

/** 已平仓交易（FIFO/LIFO 配对结果），用于兜底和顶部汇总 */
type Trade = {
  id: number
  stock_symbol: string
  stock_name: string
  quantity: number
  entry_price: number
  exit_price: number
  fees: number
  pnl: number
  pnl_pct: number
  holding_days: number
  opened_at: string
  closed_at: string
}

/** 当前仍持有的仓位（汇总口径） */
type OpenPosition = {
  stock_symbol: string
  stock_name: string
  quantity: number
  cost_price: number
  avg_cost: number | null
  current_price: number | null
  opened_at: string
}

/** 一笔原始成交（买入或卖出） */
type Tx = {
  key: string
  seq: number             // 同日顺序：原始流水用 id，兜底数据用序号
  date: string
  direction: 'buy' | 'sell'
  price: number
  qty: number
  amount: number          // 券商流水的实际收付金额：买入含费用、卖出已扣费用
  fees: number
}

/** 流水表里的一行 */
type FlowRow = Tx & {
  pnl?: number
  pnlPct?: number
  open: boolean        // 买入且还没被卖出消耗 = 当前持仓的一部分
}

/** 买卖配对关系，用来连线 */
type Link = { buyKey: string; sellKey: string; pnl: number }

type FlowLine = { d: string; color: string; buyKey: string; sellKey: string }

type Kline = { date: string; close: number }

type DilutedCost = {
  diluted_cost: number | null
  remaining_qty: number
  buy_total: number
  sell_total: number
  cash_dividend: number
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  symbol: string | null
  name?: string
}

const fmt = (v: number | null | undefined, digits = 2) =>
  v == null || Number.isNaN(v)
    ? '-'
    : Number(v).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })

const dayOf = (s: string | null | undefined) => (s ? s.slice(0, 10) : '-')

const OPEN_TOP_REF = 'open-top'   // 置顶那份持仓区块的 ref 前缀
const RAIL_W = 26                 // 左侧连线轨道宽度
const DOT_X = 15                  // 圆点横坐标

const MARK_BUY = '#e11d48'        // 买：红
const MARK_SELL = '#2563eb'       // 卖：蓝

/**
 * 用原始流水做 FIFO / LIFO 配对。
 *
 * 和 backend 的 matching.py 保持同一套规则：
 *   - 一笔卖出可能吃掉多个买入批次，按消耗量加权平均算买入成本
 *   - 买入手续费按消耗比例摊进这笔交易
 *   - 剩下的买入批次就是当前持仓
 */
const matchFlow = (txs: Tx[], method: 'fifo' | 'lifo') => {
  // 同日多笔按流水顺序，和后端 rebuild() 的 trade_date + id 排序一致
  const sorted = [...txs].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    return a.seq - b.seq
  })
  const lots: { key: string; qty: number; remaining: number; price: number; fees: number }[] = []
  const rows: FlowRow[] = []
  const links: Link[] = []

  for (const t of sorted) {
    if (t.qty <= 0) continue

    if (t.direction === 'buy') {
      lots.push({ key: t.key, qty: t.qty, remaining: t.qty, price: t.price, fees: t.fees })
      rows.push({ ...t, open: false })
      continue
    }

    let need = t.qty
    let entryValue = 0
    let entryQty = 0
    let entryFees = 0
    const consumed: string[] = []

    while (need > 0 && lots.length) {
      const idx = method === 'fifo' ? 0 : lots.length - 1
      const lot = lots[idx]
      const take = Math.min(need, lot.remaining)
      if (take <= 0) { lots.splice(idx, 1); continue }
      consumed.push(lot.key)
      entryValue += lot.price * take
      entryQty += take
      if (lot.qty) entryFees += lot.fees * (take / lot.qty)
      lot.remaining -= take
      need -= take
      if (lot.remaining <= 0) lots.splice(idx, 1)
    }

    if (entryQty === 0) {
      rows.push({ ...t, open: false })
      continue
    }

    const avgEntry = entryValue / entryQty
    const exitFees = t.qty ? t.fees * (entryQty / t.qty) : 0
    const totalFees = entryFees + exitFees
    // 后端每笔交易按 4 位小数落库，前端同口径取整，避免汇总出现分位差
    const pnl = Math.round(((t.price - avgEntry) * entryQty - totalFees) * 10000) / 10000
    const costBase = entryValue + totalFees

    rows.push({ ...t, pnl, pnlPct: costBase ? (pnl / costBase) * 100 : 0, open: false })
    for (const bk of consumed) links.push({ buyKey: bk, sellKey: t.key, pnl })
  }

  for (const lot of lots) {
    if (lot.remaining <= 0) continue
    const row = rows.find(r => r.key === lot.key)
    if (row) row.open = true
  }

  // 剩余持仓成本按剩下的批次算——必须和已实现盈亏同一口径，
  // 否则「卖出的成本 + 剩余的成本」对不上买入总额，累计盈亏会凭空多一块亏损
  const left = lots.filter(l => l.remaining > 0)
  const openQty = left.reduce((s2, l) => s2 + l.remaining, 0)
  const openCost = openQty
    ? Math.round((left.reduce((s2, l) => s2 + l.price * l.remaining + (l.qty ? l.fees * (l.remaining / l.qty) : 0), 0) / openQty) * 10000) / 10000
    : 0
  return { rows, links, openQty, openCost }
}

/**
 * 价格走势图 + 买卖点。
 *
 * 优先用日 K 收盘价画线；拿不到行情时退化成用成交价连线，至少能看出价位变化。
 * 同一天同方向的多笔合并成一个点，避免圆点糊在一起。
 */
function PriceChart({ points, markers }: {
  points: { date: string; value: number }[]
  markers: { date: string; direction: 'buy' | 'sell'; count: number }[]
}) {
  const { t } = useTranslation('configuration')
  const tt = (key: string) => (t as unknown as (k: string) => string)(`stocksPage.messages.${key}`)

  const boxRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<{ x: number; range: [number, number] } | null>(null)
  const [width, setWidth] = useState(560)
  const [range, setRange] = useState<[number, number]>([0, 0])

  const H = 168
  const PAD_L = 34
  const PAD_R = 10
  const PAD_T = 12
  const PAD_B = 20
  const MIN_SPAN = 2
  const n = points.length
  const firstDate = points[0]?.date
  const lastDate = points[n - 1]?.date

  const clampRange = useCallback((start: number, end: number): [number, number] => {
    if (n === 0) return [0, 0]
    const maxStart = Math.max(0, n - MIN_SPAN)
    let s = Math.max(0, Math.min(Math.round(start), maxStart))
    let e = Math.max(s + MIN_SPAN - 1, Math.min(Math.round(end), n - 1))
    if (e > n - 1) {
      e = n - 1
      s = Math.max(0, Math.min(s, e - (MIN_SPAN - 1)))
    }
    return [s, e]
  }, [n])

  useEffect(() => {
    setRange([0, Math.max(0, n - 1)])
  }, [n, firstDate, lastDate])

  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const update = () => setWidth(el.clientWidth || 560)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 原生监听 wheel，确保可以 preventDefault，缩放时不再滚动页面
  useEffect(() => {
    const el = boxRef.current
    if (!el || n < 2) return
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault()
      setRange(prev => {
        const [s, e] = prev
        const span = e - s
        const rect = el.getBoundingClientRect()
        const innerW = Math.max(1, rect.width - PAD_L - PAD_R)
        const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left - PAD_L) / innerW))
        const anchor = s + ratio * span
        const factor = ev.deltaY > 0 ? 1.25 : 0.8
        const nextSpan = Math.max(MIN_SPAN - 1, Math.min(n - 1, Math.round(span * factor)))
        const ns = Math.round(anchor - ratio * nextSpan)
        return clampRange(ns, ns + nextSpan)
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [n, clampRange])

  const zoomBy = (factor: number) => {
    setRange(prev => {
      const [s, e] = prev
      const span = e - s
      const mid = (s + e) / 2
      const nextSpan = Math.max(MIN_SPAN - 1, Math.min(n - 1, Math.round(span * factor)))
      return clampRange(Math.round(mid - nextSpan / 2), Math.round(mid + nextSpan / 2))
    })
  }

  const reset = () => setRange([0, Math.max(0, n - 1)])

  const onPointerDown = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if (n < 2) return
    dragRef.current = { x: ev.clientX, range }
    ev.currentTarget.setPointerCapture(ev.pointerId)
  }

  const onPointerMove = (ev: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const innerW = Math.max(10, width - PAD_L - PAD_R)
    const span = drag.range[1] - drag.range[0]
    const shift = Math.round(((ev.clientX - drag.x) / innerW) * span)
    const ns = drag.range[0] - shift
    setRange(clampRange(ns, ns + span))
  }

  const onPointerUp = (ev: ReactPointerEvent<SVGSVGElement>) => {
    dragRef.current = null
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId)
    }
  }

  const geom = useMemo(() => {
    if (points.length < 2 || range[1] <= range[0]) return null
    const [start, end] = range
    const visible = points.slice(start, end + 1)
    const values = visible.map(p => p.value)
    let min = Math.min(...values)
    let max = Math.max(...values)
    if (min === max) { min -= 1; max += 1 }
    const pad = (max - min) * 0.08
    min -= pad
    max += pad

    const innerW = Math.max(10, width - PAD_L - PAD_R)
    const innerH = H - PAD_T - PAD_B
    const x = (i: number) => PAD_L + ((i - start) / (end - start)) * innerW
    const y = (v: number) => PAD_T + ((max - v) / (max - min)) * innerH

    const path = visible
      .map((p, j) => `${j === 0 ? 'M' : 'L'} ${x(start + j).toFixed(2)} ${y(p.value).toFixed(2)}`)
      .join(' ')

    // 日期 -> 全局下标，标记点吸附到最近的 K 线；只显示当前可见区间内的标记
    const idxOf = (date: string) => {
      let best = 0
      let bestDiff = Infinity
      for (let i = 0; i < points.length; i++) {
        const diff = Math.abs(new Date(points[i].date).getTime() - new Date(date).getTime())
        if (diff < bestDiff) { bestDiff = diff; best = i }
      }
      return best
    }

    const marks = markers
      .map(m => {
        const i = idxOf(m.date)
        if (i < start || i > end) return null
        return { ...m, cx: x(i), cy: y(points[i].value) }
      })
      .filter((m): m is NonNullable<typeof m> => m != null)

    return { min, max, x, y, path, marks, innerW, start, end }
  }, [points, markers, width, range])

  return (
    <div ref={boxRef} className="w-full">
      <div className="mb-1 flex items-center justify-end gap-1">
        <span className="mr-auto text-[9px] text-muted-foreground">
          {geom ? `${geom.start + 1}-${geom.end + 1} / ${n}` : '0 / 0'}
        </span>
        <button type="button" onClick={() => zoomBy(0.6)} className="rounded border border-border/60 px-1.5 text-[11px] leading-4 hover:bg-muted" title={tt('tradeHistoryChartZoomIn')} aria-label={tt('tradeHistoryChartZoomIn')}>+</button>
        <button type="button" onClick={() => zoomBy(1.6)} className="rounded border border-border/60 px-1.5 text-[11px] leading-4 hover:bg-muted" title={tt('tradeHistoryChartZoomOut')} aria-label={tt('tradeHistoryChartZoomOut')}>−</button>
        <button type="button" onClick={reset} className="rounded border border-border/60 px-1.5 text-[11px] leading-4 hover:bg-muted" title={tt('tradeHistoryChartReset')} aria-label={tt('tradeHistoryChartReset')}>⟳</button>
      </div>
      {!geom ? (
        <div className="py-10 text-center text-[12px] text-muted-foreground">—</div>
      ) : (
        <svg
          ref={svgRef}
          width={width}
          height={H}
          className="cursor-grab overflow-visible select-none active:cursor-grabbing"
          style={{ touchAction: 'none' }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={reset}
        >
          <title>{tt('tradeHistoryChartHint')}</title>
          {/* 网格线 */}
          {[0, 0.5, 1].map(t => {
            const yy = PAD_T + t * (H - PAD_T - PAD_B)
            const val = geom.max - t * (geom.max - geom.min)
            return (
              <g key={t}>
                <line x1={PAD_L} y1={yy} x2={width - PAD_R} y2={yy} stroke="currentColor" strokeOpacity={0.12} strokeWidth={1} />
                <text x={PAD_L - 6} y={yy + 3} textAnchor="end" className="fill-muted-foreground text-[9px]">
                  {val.toFixed(2)}
                </text>
              </g>
            )
          })}

          <path d={geom.path} fill="none" stroke="currentColor" strokeOpacity={0.55} strokeWidth={1.4} strokeLinejoin="round" />

          {/* 买卖点 */}
          {geom.marks.map((m, i) => (
            <g key={`${m.date}-${m.direction}-${i}`}>
              <circle cx={m.cx} cy={m.cy} r={7.5} fill={m.direction === 'buy' ? MARK_BUY : MARK_SELL} />
              <text x={m.cx} y={m.cy + 3.2} textAnchor="middle" className="fill-white text-[9px] font-semibold">
                {m.direction === 'buy' ? 'B' : 'S'}
              </text>
              {m.count > 1 && (
                <text x={m.cx} y={m.cy - 11} textAnchor="middle" className="fill-muted-foreground text-[8px]">
                  ×{m.count}
                </text>
              )}
            </g>
          ))}

          {/* 可见区间首尾日期 */}
          <text x={PAD_L} y={H - 5} className="fill-muted-foreground text-[9px]">{dayOf(points[geom.start].date)}</text>
          <text x={width - PAD_R} y={H - 5} textAnchor="end" className="fill-muted-foreground text-[9px]">
            {dayOf(points[geom.end].date)}
          </text>
        </svg>
      )}
    </div>
  )
}

/**
 * 单只股票的历史交易——流水视图。
 *
 * 顶部：按现价算的累计盈亏、买入卖出汇总、价格走势图（带买卖点）
 * 下方：当前持仓（真实买入批次）+ 历史流水（倒序，连线表示配对关系）
 */
export function StockTradeHistoryDialog({ open, onOpenChange, symbol, name }: Props) {
  const { t } = useTranslation('configuration')
  const tt = (key: string, opts?: Record<string, unknown>) =>
    (t as unknown as (k: string, o?: Record<string, unknown>) => string)(`stocksPage.messages.${key}`, opts)

  const formulaButton = (card: 'current' | 'total' | 'diluted') => (
    <button
      type="button"
      onClick={() => setFormulaCard(prev => (prev === card ? null : card))}
      className="ml-1 flex h-4 w-4 items-center justify-center rounded-full border border-border/70 text-[10px] leading-none text-muted-foreground hover:bg-muted hover:text-foreground"
      title={tt('tradeHistoryFormulaHint')}
      aria-label={tt('tradeHistoryFormulaHint')}
    >
      ?
    </button>
  )

  const [trades, setTrades] = useState<Trade[]>([])
  const [txs, setTxs] = useState<Tx[]>([])
  const [openPos, setOpenPos] = useState<OpenPosition | null>(null)
  const [diluted, setDiluted] = useState<DilutedCost | null>(null)
  const [klines, setKlines] = useState<Kline[]>([])
  // 实时现价：拿不到就是 null，此时盈亏显示 --，不做任何估算
  const [quotePrice, setQuotePrice] = useState<number | null>(null)
  const [quoteDate, setQuoteDate] = useState<string | null>(null)
  // 现价可手工改：输入框内容就是参与计算的现价
  const [priceText, setPriceText] = useState('')
  const [priceEdited, setPriceEdited] = useState(false)
  const [method, setMethod] = useState<'fifo' | 'lifo'>('fifo')
  const [loading, setLoading] = useState(false)
  const [lines, setLines] = useState<FlowLine[]>([])
  const [svgHeight, setSvgHeight] = useState(0)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [formulaCard, setFormulaCard] = useState<'current' | 'total' | 'diluted' | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map())

  useEffect(() => {
    if (!open || !symbol) return
    let cancelled = false
    setLoading(true)
    setTrades([])
    setTxs([])
    setOpenPos(null)
    setDiluted(null)
    setKlines([])
    setQuotePrice(null)
    setQuoteDate(null)
    setPriceEdited(false)
    setPriceText('')
    setSelectedKey(null)

    Promise.all([
      fetchAPI<{ trades: Trade[] }>('/live-trading/trades'),
      fetchAPI<{ transactions: { id: number; trade_date: string; direction: string; price: number; quantity: number; amount: number; fees: number; stock_symbol: string }[] }>(
        `/live-trading/transactions?symbol=${encodeURIComponent(symbol)}`),
      fetchAPI<{ positions: OpenPosition[] }>('/live-trading/positions?status=open'),
      fetchAPI<{ accounts: { id: number; cost_method?: string }[] }>('/live-trading/accounts'),
      fetchAPI<{ current_price: number | null; quote_date?: string | null }>(`/quotes/${encodeURIComponent(symbol)}?market=CN`).catch(() => null),
      fetchAPI<DilutedCost>(`/live-trading/diluted-cost?symbol=${encodeURIComponent(symbol)}`).catch(() => null),
    ])
      .then(([tr, tx, ps, ac, qt, di]) => {
        if (cancelled) return
        setTrades((tr?.trades || []).filter(x => x.stock_symbol === symbol))
        setTxs((tx?.transactions || []).map(x => ({
          key: `tx-${x.id}`,
          seq: x.id,
          date: x.trade_date,
          direction: x.direction === 'sell' ? 'sell' : 'buy',
          price: x.price,
          qty: x.quantity,
          amount: Number.isFinite(x.amount) && x.amount > 0
            ? x.amount
            : x.price * x.quantity,
          fees: x.fees,
        })))
        setOpenPos((ps?.positions || []).find(p => p.stock_symbol === symbol) || null)
        const m = (ac?.accounts || [])[0]?.cost_method
        setMethod(m === 'lifo' ? 'lifo' : 'fifo')
        const px = qt?.current_price
        setQuotePrice(typeof px === 'number' && Number.isFinite(px) && px > 0 ? px : null)
        setQuoteDate(qt?.quote_date ? String(qt.quote_date).slice(0, 10) : null)
        setDiluted(di)
      })
      .catch(() => {
        if (!cancelled) { setTrades([]); setTxs([]) }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => { cancelled = true }
  }, [open, symbol])

  // 日 K 线：区间按最早一笔成交推算，最长 1500 天
  useEffect(() => {
    if (!open || !symbol) return
    let cancelled = false
    const first = txs.length ? txs.map(x => x.date).sort()[0] : null
    const days = first
      ? Math.min(1500, Math.max(30, Math.ceil((Date.now() - new Date(first).getTime()) / 86400000) + 10))
      : 180
    fetchAPI<{ klines: Kline[] }>(`/klines/${encodeURIComponent(symbol)}?market=CN&days=${days}`)
      .then(d => {
        if (cancelled) return
        // 数据源顺序不固定（有的最新在前），统一按日期升序，
        // 否则「最后一根K线」会取成最老的那天，现价就错了
        const bars = (d?.klines || [])
          .filter(k => k && k.close != null && k.date)
          .slice()
          .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
        setKlines(bars)
      })
      .catch(() => { if (!cancelled) setKlines([]) })
    return () => { cancelled = true }
  }, [open, symbol, txs.length])

  /** 没有原始流水时，用已平仓交易反推成流水，保证弹窗还有内容 */
  const source = useMemo<Tx[]>(() => {
    if (txs.length) return txs
    const out: Tx[] = []
    trades.forEach((t, i) => {
      out.push({
        key: `b${t.id}-${i}`, seq: i * 2, date: t.opened_at, direction: 'buy',
        price: t.entry_price, qty: t.quantity, amount: t.entry_price * t.quantity, fees: 0,
      })
      out.push({
        key: `s${t.id}-${i}`, seq: i * 2 + 1, date: t.closed_at, direction: 'sell',
        price: t.exit_price, qty: t.quantity,
        amount: t.exit_price * t.quantity - (t.fees || 0), fees: t.fees,
      })
    })
    if (openPos) {
      const px = openPos.avg_cost ?? openPos.cost_price
      out.push({
        key: 'open-buy', seq: Number.MAX_SAFE_INTEGER, date: openPos.opened_at, direction: 'buy',
        price: px, qty: openPos.quantity, amount: px * openPos.quantity, fees: 0,
      })
    }
    return out
  }, [txs, trades, openPos])

  const flow = useMemo(() => matchFlow(source, method), [source, method])

  /**
   * 历史流水按时间倒序显示；同一天内也按流水号倒序。
   * 只影响展示顺序，配对仍按流水号正序（标准 LIFO/FIFO）计算。
   */
  const orderedRows = useMemo(() => {
    return [...flow.rows].sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1
      return b.seq - a.seq
    })
  }, [flow.rows])

  const openRows = useMemo(() => orderedRows.filter(r => r.open), [orderedRows])

  /** 选中一行时，连带高亮它的配对行（含同一笔卖出吃掉的多个买入批次） */
  const highlightKeys = useMemo(() => {
    const keys = new Set<string>()
    if (!selectedKey) return keys
    keys.add(selectedKey)
    for (const link of flow.links) {
      if (link.sellKey === selectedKey) {
        keys.add(link.buyKey)
      } else if (link.buyKey === selectedKey) {
        keys.add(link.sellKey)
        // 同一笔卖出若拆到多个批次，兄弟批次也一起高亮
        for (const sibling of flow.links) {
          if (sibling.sellKey === link.sellKey) keys.add(sibling.buyKey)
        }
      }
    }
    return keys
  }, [selectedKey, flow.links])

  const rowByKey = useMemo(() => new Map(flow.rows.map(r => [r.key, r])), [flow.rows])

  /**
   * 现价 = 实时行情 和 日K最后一根 里日期更新的那个。
   *
   * 两个源都可能滞后（行情源延迟、K线只到昨天），谁的日子新就用谁；
   * 都没有就返回 null，界面显示 --，不做估算。
   */
  const priceInfo = useMemo(() => {
    const lastBar = klines.length
      ? klines.reduce((a, b) => (a.date >= b.date ? a : b))
      : null
    const kDate = lastBar?.date ? String(lastBar.date).slice(0, 10) : null
    const q = quotePrice != null && quoteDate ? { price: quotePrice, date: quoteDate } : null
    const k = lastBar && kDate ? { price: lastBar.close, date: kDate } : null

    if (q && k) return q.date >= k.date ? { ...q, src: 'quote' as const } : { ...k, src: 'kline' as const }
    if (q) return { ...q, src: 'quote' as const }
    if (k) return { ...k, src: 'kline' as const }
    return null
  }, [quotePrice, quoteDate, klines])

  // 行情/K线到达后回填输入框；用户手动改过就不再覆盖
  useEffect(() => {
    if (priceEdited) return
    setPriceText(priceInfo?.price != null ? priceInfo.price.toFixed(4) : '')
  }, [priceInfo, priceEdited])

  /** 输入框里的值就是现价；清空或非法则视为拿不到现价 */
  const currentPrice = (() => {
    const raw = priceText.trim()
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
  })()

  /** 摊薄成本口径：持仓中按「持仓盈亏 + 净分红」；已清仓则直接按现金收支算累计盈亏 */
  const dilutedStats = useMemo(() => {
    if (!diluted) return null
    const qty = diluted.remaining_qty
    const dividend = diluted.cash_dividend
    if (qty <= 0) {
      // 已清仓：没有剩余股数，摊薄成本不适用；累计盈亏仍可算
      return {
        closed: true,
        costNoDiv: null as number | null,
        costTotalNoDiv: null as number | null,
        marketValue: null as number | null,
        holdingPnl: null as number | null,
        total: diluted.sell_total + dividend - diluted.buy_total,
      }
    }
    if (currentPrice == null) return null
    // 摊薄成本已扣过分红，反推不含分红的成本价：(买入 − 卖出) / 股数
    const costNoDiv = (diluted.diluted_cost ?? 0) + dividend / qty
    const costTotalNoDiv = costNoDiv * qty
    const marketValue = currentPrice * qty
    const holdingPnl = marketValue - costTotalNoDiv
    const total = holdingPnl + dividend
    return { closed: false, costNoDiv, costTotalNoDiv, marketValue, holdingPnl, total }
  }, [diluted, currentPrice])

  /** 顶部统计 */
  const stats = useMemo(() => {
    const buys = flow.rows.filter(r => r.direction === 'buy')
    const sells = flow.rows.filter(r => r.direction === 'sell')
    // 汇总金额用流水的实际收付（买入含手续费、卖出已扣手续费）；
    // 均价仍按成交价计算，避免把手续费摊进“均价”。
    const buyAmount = buys.reduce((s, r) => s + r.amount, 0)
    const sellAmount = sells.reduce((s, r) => s + r.amount, 0)
    const buyTurnover = buys.reduce((s, r) => s + r.price * r.qty, 0)
    const sellTurnover = sells.reduce((s, r) => s + r.price * r.qty, 0)
    const buyQty = buys.reduce((s, r) => s + r.qty, 0)
    const sellQty = sells.reduce((s, r) => s + r.qty, 0)
    const realized = sells.reduce((s, r) => s + (r.pnl || 0), 0)

    // 还有持仓但拿不到现价 → 累计盈亏算不出来，返回 null 让界面显示 --
    const needsPrice = flow.openQty > 0
    const unrealized = needsPrice
      ? (currentPrice != null ? (currentPrice - flow.openCost) * flow.openQty : null)
      : 0
    const total = unrealized == null ? null : realized + unrealized

    // 清仓次数：持仓归零的次数
    let qty = 0
    let closeCount = 0
    for (const r of flow.rows) {
      const before = qty
      qty += r.direction === 'buy' ? r.qty : -r.qty
      if (before > 0 && qty <= 0) closeCount += 1
    }

    const dates = flow.rows.map(r => r.date).sort()
    const firstDate = dates[0]
    const endDate = qty > 0 ? new Date().toISOString().slice(0, 10) : (dates[dates.length - 1] || '')
    const holdDays = firstDate && endDate
      ? Math.max(0, Math.round((new Date(endDate).getTime() - new Date(firstDate).getTime()) / 86400000))
      : 0

    return {
      buyCount: buys.length, sellCount: sells.length,
      buyAmount, sellAmount, buyQty, sellQty,
      buyAvg: buyQty ? buyTurnover / buyQty : 0,
      sellAvg: sellQty ? sellTurnover / sellQty : 0,
      realized, unrealized, total,
      pnlPct: total == null ? null : (buyAmount ? (total / buyAmount) * 100 : 0),
      closeCount, holdDays, firstDate, endDate,
    }
  }, [flow, currentPrice])

  /** 图表数据：优先日K收盘，没有就退化成成交价 */
  const chartPoints = useMemo(() => {
    if (klines.length >= 2) return klines.map(k => ({ date: k.date, value: k.close }))
    const byDate = new Map<string, { sum: number; n: number }>()
    for (const r of [...flow.rows].sort((a, b) => (a.date < b.date ? -1 : 1))) {
      const cur = byDate.get(r.date) || { sum: 0, n: 0 }
      cur.sum += r.price
      cur.n += 1
      byDate.set(r.date, cur)
    }
    return [...byDate.entries()].map(([date, v]) => ({ date, value: v.sum / v.n }))
  }, [klines, flow.rows])

  /** 买卖点：同一天同方向合并 */
  const chartMarkers = useMemo(() => {
    const map = new Map<string, { date: string; direction: 'buy' | 'sell'; count: number }>()
    for (const r of flow.rows) {
      const key = `${r.date}-${r.direction}`
      const cur = map.get(key)
      if (cur) cur.count += 1
      else map.set(key, { date: r.date, direction: r.direction, count: 1 })
    }
    return [...map.values()]
  }, [flow.rows])

  /**
   * 量出每行的位置，画连线。
   * 走线层次按包含关系：被别的线整个包住的走内侧（更靠近圆点）。
   * LIFO 时最近买入的跨度最短、被老批次包住，于是自动落在最内圈。
   */
  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return

    const LANE_OUTER = 3
    const LANE_STEP = 2.5
    const LANE_MAX = 4

    const measure = () => {
      const yOf = new Map<string, { top: number; h: number }>()
      rowRefs.current.forEach((el, key) => {
        if (el) yOf.set(key, { top: el.offsetTop, h: el.offsetHeight })
      })

      const spans: { y1: number; y2: number; pnl: number; buyKey: string; sellKey: string }[] = []
      for (const l of flow.links) {
        const b = yOf.get(l.buyKey)
        const s = yOf.get(l.sellKey)
        if (!b || !s) continue
        const y1 = b.top + b.h / 2
        const y2 = s.top + s.h / 2
        spans.push({
          y1: Math.min(y1, y2), y2: Math.max(y1, y2), pnl: l.pnl,
          buyKey: l.buyKey, sellKey: l.sellKey,
        })
      }

      const withDepth = spans.map(sp => {
        let depth = 0
        for (const other of spans) {
          if (other === sp) continue
          const contains = other.y1 <= sp.y1 && other.y2 >= sp.y2
          const identical = other.y1 === sp.y1 && other.y2 === sp.y2
          if (contains && !identical) depth += 1
        }
        return { ...sp, depth }
      })

      const next: FlowLine[] = []
      const byDepth = new Map<number, typeof withDepth>()
      for (const item of withDepth) {
        const arr = byDepth.get(item.depth) || []
        arr.push(item)
        byDepth.set(item.depth, arr)
      }

      for (const [depth, group] of byDepth) {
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
          const base = LANE_OUTER + Math.min(depth, LANE_MAX) * LANE_STEP
          const x = Math.min(base + lane * 1.4, DOT_X - 1.5)
          next.push({
            d: `M ${DOT_X} ${sp.y1} H ${x} V ${sp.y2} H ${DOT_X}`,
            color: sp.pnl >= 0 ? '#e11d48' : '#059669',   // A股习惯：红涨绿跌
            buyKey: sp.buyKey,
            sellKey: sp.sellKey,
          })
        }
      }
      setLines(next)
      setSvgHeight(container.scrollHeight)
    }

    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(container)
    return () => ro.disconnect()
  }, [flow, orderedRows, open])

  const title = name || trades[0]?.stock_name || openPos?.stock_name || symbol || ''

  const dirBadge = (row: FlowRow) => {
    if (row.direction === 'buy') {
      return row.open
        ? <Badge className="whitespace-nowrap text-[10px]">{tt('tradeHistoryHolding')}</Badge>
        : <Badge variant="outline" className="whitespace-nowrap text-[10px] border-sky-500/40 text-sky-600">{tt('tradeHistoryBuy')}</Badge>
    }
    return <Badge variant="outline" className="whitespace-nowrap text-[10px] border-amber-500/40 text-amber-600">{tt('tradeHistorySell')}</Badge>
  }

  /** 渲染一行流水；refKey 要唯一，因为持仓行会渲染两次（置顶区块 + 原位置） */
  const renderRow = (row: FlowRow, refKey: string) => {
    const amount = row.amount
    const isSelected = selectedKey === row.key
    const isPaired = highlightKeys.has(row.key)
    const pairedKeys = [
      ...flow.links.filter(l => l.sellKey === row.key).map(l => l.buyKey),
      ...flow.links.filter(l => l.buyKey === row.key).map(l => l.sellKey),
    ]
    const pairedDates = pairedKeys
      .map(k => dayOf(rowByKey.get(k)?.date))
      .filter(d => d && d !== '-')
    return (
      <div
        key={refKey}
        ref={el => {
          if (el) rowRefs.current.set(refKey, el)
          else rowRefs.current.delete(refKey)
        }}
        onClick={() => setSelectedKey(isSelected ? null : row.key)}
        title={pairedDates.length ? `${tt('tradeHistoryPairWith')}：${pairedDates.join('、')}` : tt('tradeHistoryClickHighlight')}
        className={`relative flex cursor-pointer items-center gap-3 rounded-md py-[7px] pr-2 transition-colors hover:bg-accent/30 ${
          isSelected ? 'bg-primary/15 ring-1 ring-primary/40' : isPaired ? 'bg-primary/[0.07]' : ''
        }`}
        style={{ paddingLeft: RAIL_W + 8 }}
      >
        <span
          className="pointer-events-none absolute"
          style={{
            left: DOT_X - 3,
            top: '50%',
            marginTop: -3,
            width: 6,
            height: 6,
            borderRadius: 9999,
            background: row.direction === 'buy' ? (row.open ? '#7c3aed' : '#0284c7') : '#d97706',
          }}
        />

        <span className="w-[86px] shrink-0 font-mono text-[11px] text-muted-foreground">
          {dayOf(row.date)}
        </span>
        <span className="w-[58px] shrink-0 whitespace-nowrap">{dirBadge(row)}</span>
        <span className="shrink-0 font-mono text-[12px]">{fmt(row.price, 4)}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground">× {row.qty}</span>

        <span className="flex-1" />

        <span className="shrink-0 font-mono text-[12px] text-muted-foreground">
          {row.direction === 'buy' ? '-' : '+'}{fmt(amount)}
        </span>

        {row.pnl != null ? (
          <span className={`w-[120px] shrink-0 text-right font-mono text-[12px] font-semibold ${marketSignTextClass(row.pnl)}`}>
            {row.pnl >= 0 ? '+' : ''}{fmt(row.pnl)}
            <span className="ml-1 text-[10px] font-normal">
              {(row.pnlPct ?? 0) >= 0 ? '+' : ''}{fmt(row.pnlPct)}%
            </span>
          </span>
        ) : (
          <span className="w-[120px] shrink-0 text-right text-[10px] text-muted-foreground" />
        )}
      </div>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span>{title}</span>
            <span className="font-mono text-sm text-muted-foreground">{symbol}</span>
            <Badge variant="outline" className="text-[10px]">{tt('tradeHistoryTitle')}</Badge>
          </DialogTitle>
          <DialogDescription>
            {loading
              ? tt('tradeHistoryLoading')
              : stats.firstDate
                ? `${stats.firstDate} ~ ${stats.endDate}`
                : tt('tradeHistoryEmpty')}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[72vh] overflow-y-auto pr-1">
          {loading ? (
            <div className="py-12 text-center text-sm text-muted-foreground">{tt('tradeHistoryLoading')}</div>
          ) : orderedRows.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">{tt('tradeHistoryEmpty')}</div>
          ) : (
            <>
              {/* ---------- 顶部：按现价算的盈亏 ---------- */}
              <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mb-3">
                <div className="rounded-md border border-border/60 p-2">
                  <div className="flex items-center">
                    <span className="text-[10px] text-muted-foreground">{tt('tradeHistoryPnl')}</span>
                    {formulaButton('total')}
                  </div>
                  <div className={`mt-0.5 font-mono text-[15px] font-semibold ${marketSignTextClass(stats.total)}`}>
                    {stats.total == null ? '--' : `${stats.total >= 0 ? '+' : ''}${fmt(stats.total)}`}
                  </div>
                </div>
                <div className="rounded-md border border-border/60 p-2">
                  <div className="flex items-center">
                    <span className="text-[10px] text-muted-foreground">{tt('tradeHistoryStatCurrentPnl')}</span>
                    {formulaButton('current')}
                  </div>
                  <div className={`mt-0.5 font-mono text-[15px] font-semibold ${marketSignTextClass(stats.unrealized)}`}>
                    {stats.unrealized == null ? '--' : `${stats.unrealized >= 0 ? '+' : ''}${fmt(stats.unrealized)}`}
                  </div>
                </div>
                <div className="rounded-md border border-border/60 p-2">
                  <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryStatPnlPct')}</div>
                  <div className={`mt-0.5 font-mono text-[15px] font-semibold ${marketSignTextClass(stats.pnlPct)}`}>
                    {stats.pnlPct == null ? '--' : `${stats.pnlPct >= 0 ? '+' : ''}${fmt(stats.pnlPct)}%`}
                  </div>
                </div>
                <div className="rounded-md border border-border/60 p-2">
                  <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryStatCloseCount')}</div>
                  <div className="mt-0.5 font-mono text-[15px] font-semibold">{stats.closeCount}</div>
                </div>
                <div className="rounded-md border border-border/60 p-2">
                  <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryStatHoldDays')}</div>
                  <div className="mt-0.5 font-mono text-[15px] font-semibold">{stats.holdDays}</div>
                </div>
              </div>

              {formulaCard && (
                <div className="mb-3 rounded-md border border-border/60 bg-muted/30 p-2 text-[11px] leading-relaxed">
                  {formulaCard === 'current' ? (
                    <>
                      <div className="mb-1 font-semibold text-foreground">{tt('tradeHistoryFormulaCurrentTitle')}</div>
                      <div className="font-mono">
                        {tt('tradeHistoryFormulaCurrent', {
                          method: method.toUpperCase(),
                          price: currentPrice == null ? '--' : fmt(currentPrice, 4),
                          cost: fmt(flow.openCost, 4),
                          qty: flow.openQty,
                          value: fmt(stats.unrealized),
                        })}
                      </div>
                      <div className="mt-1 text-muted-foreground">{tt('tradeHistoryFormulaCurrentNote')}</div>
                    </>
                  ) : formulaCard === 'diluted' ? (
                    <>
                      <div className="mb-1 font-semibold text-foreground">{tt('tradeHistoryFormulaDilutedTitle')}</div>
                      {dilutedStats?.closed ? (
                        <>
                          <div className="font-mono">
                            {tt('tradeHistoryFormulaDilutedClosed', {
                              sell: fmt(diluted?.sell_total, 2),
                              dividend: fmt(diluted?.cash_dividend, 2),
                              buy: fmt(diluted?.buy_total, 2),
                              value: fmt(dilutedStats?.total),
                            })}
                          </div>
                          <div className="mt-1 text-muted-foreground">{tt('tradeHistoryFormulaDilutedClosedNote')}</div>
                        </>
                      ) : (
                        <>
                          <div className="font-mono">
                            {tt('tradeHistoryFormulaDilutedCost', {
                              buy: fmt(diluted?.buy_total, 2),
                              sell: fmt(diluted?.sell_total, 2),
                              qty: diluted?.remaining_qty ?? 0,
                              value: fmt(dilutedStats?.costNoDiv, 4),
                            })}
                          </div>
                          <div className="font-mono">
                            {tt('tradeHistoryFormulaDilutedHolding', {
                              cost: fmt(dilutedStats?.costNoDiv, 4),
                              qty: diluted?.remaining_qty ?? 0,
                              costTotal: fmt(dilutedStats?.costTotalNoDiv, 2),
                              price: currentPrice == null ? '--' : fmt(currentPrice, 4),
                              market: fmt(dilutedStats?.marketValue, 2),
                              value: fmt(dilutedStats?.holdingPnl),
                            })}
                          </div>
                          <div className="font-mono">
                            {tt('tradeHistoryFormulaDilutedTotal', {
                              holding: fmt(dilutedStats?.holdingPnl),
                              dividend: fmt(diluted?.cash_dividend, 2),
                              value: fmt(dilutedStats?.total),
                            })}
                          </div>
                          <div className="mt-1 text-muted-foreground">{tt('tradeHistoryFormulaDilutedNote')}</div>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="mb-1 font-semibold text-foreground">{tt('tradeHistoryFormulaTotalTitle')}</div>
                      <div className="font-mono">
                        {tt('tradeHistoryFormulaRealized', {
                          parts: flow.rows
                            .filter(r => r.direction === 'sell' && r.pnl != null)
                            .map(r => `${r.pnl! >= 0 ? '+' : ''}${fmt(r.pnl, 4)}`)
                            .join(' ') || '0.0000',
                          total: fmt(stats.realized, 4),
                        })}
                      </div>
                      <div className="font-mono">
                        {tt('tradeHistoryFormulaTotal', {
                          realized: fmt(stats.realized, 4),
                          current: fmt(stats.unrealized),
                          value: fmt(stats.total),
                        })}
                      </div>
                      <div className="mt-1 text-muted-foreground">{tt('tradeHistoryFormulaTotalNote')}</div>
                    </>
                  )}
                  <div className="mt-1 text-muted-foreground">{tt('tradeHistoryFormulaNoPrice')}</div>
                </div>
              )}

              {/* ---------- 券商摊薄成本口径（含分红/税） ---------- */}
              {diluted && (
                <div className="mb-3 rounded-md border border-border/60 bg-muted/30 p-2">
                  <div className="mb-1.5 flex items-center gap-2 text-[10px] text-muted-foreground">
                    <span className="font-semibold text-foreground">{tt('tradeHistoryDilutedTitle')}</span>
                    {formulaButton('diluted')}
                    {dilutedStats?.closed && (
                      <span className="rounded border border-border/60 px-1 py-0.5">{tt('tradeHistoryDilutedClosed')}</span>
                    )}
                    <span>{tt('tradeHistoryDilutedDesc')}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                    <div>
                      <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryDilutedCostNoDiv')}</div>
                      <div className="font-mono text-[13px] font-semibold">{dilutedStats?.closed ? '--' : fmt(dilutedStats?.costNoDiv, 4)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryDilutedCost')}</div>
                      <div className="font-mono text-[13px] font-semibold">
                        {dilutedStats?.closed ? '--' : diluted.diluted_cost == null ? '--' : fmt(diluted.diluted_cost, 4)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryDilutedHoldingPnl')}</div>
                      <div className={`font-mono text-[13px] font-semibold ${marketSignTextClass(dilutedStats?.holdingPnl ?? null)}`}>
                        {dilutedStats?.holdingPnl == null
                          ? '--'
                          : `${dilutedStats.holdingPnl >= 0 ? '+' : ''}${fmt(dilutedStats.holdingPnl)}`}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-muted-foreground">{tt('tradeHistoryDilutedTotalPnl')}</div>
                      <div className={`font-mono text-[13px] font-semibold ${marketSignTextClass(dilutedStats?.total ?? null)}`}>
                        {dilutedStats == null ? '--' : `${dilutedStats.total >= 0 ? '+' : ''}${fmt(dilutedStats.total)}`}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* ---------- 买入 / 卖出 汇总 ---------- */}
              <div className="grid grid-cols-2 gap-2 mb-3">
                <div className="rounded-md border border-rose-500/25 bg-rose-500/5 p-2.5">
                  <div className="text-[11px] font-semibold" style={{ color: MARK_BUY }}>{tt('tradeHistoryBuy')}</div>
                  <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px]">
                    <span className="text-muted-foreground">{tt('tradeHistoryTimes')}</span>
                    <span className="text-right font-mono">{stats.buyCount}</span>
                    <span className="text-muted-foreground">{tt('tradeHistoryAvgPrice')}</span>
                    <span className="text-right font-mono">{fmt(stats.buyAvg, 4)}</span>
                    <span className="text-muted-foreground">{tt('tradeHistoryTotalQty')}</span>
                    <span className="text-right font-mono">{stats.buyQty}</span>
                    <span className="text-muted-foreground">{tt('tradeHistoryTotalAmount')}</span>
                    <span className="text-right font-mono">{fmt(stats.buyAmount)}</span>
                  </div>
                </div>
                <div className="rounded-md border border-blue-500/25 bg-blue-500/5 p-2.5">
                  <div className="text-[11px] font-semibold" style={{ color: MARK_SELL }}>{tt('tradeHistorySell')}</div>
                  <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px]">
                    <span className="text-muted-foreground">{tt('tradeHistoryTimes')}</span>
                    <span className="text-right font-mono">{stats.sellCount}</span>
                    <span className="text-muted-foreground">{tt('tradeHistoryAvgPrice')}</span>
                    <span className="text-right font-mono">{fmt(stats.sellAvg, 4)}</span>
                    <span className="text-muted-foreground">{tt('tradeHistoryTotalQty')}</span>
                    <span className="text-right font-mono">{stats.sellQty}</span>
                    <span className="text-muted-foreground">{tt('tradeHistoryTotalAmount')}</span>
                    <span className="text-right font-mono">{fmt(stats.sellAmount)}</span>
                  </div>
                </div>
              </div>

              {/* ---------- 价格走势 + 买卖点 ---------- */}
              <div className="mb-3 rounded-md border border-border/60 p-2">
                <div className="mb-1 flex items-center justify-between">
                  <div className="flex items-center gap-3 text-[10px] text-muted-foreground">
                    <span className="flex items-center gap-1">
                      <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: MARK_BUY }} />B {tt('tradeHistoryBuy')}
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: MARK_SELL }} />S {tt('tradeHistorySell')}
                    </span>
                  </div>
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    {tt('tradeHistoryCurrentPrice')}
                    <input
                      type="number"
                      step="0.001"
                      min="0"
                      value={priceText}
                      placeholder="--"
                      onChange={e => { setPriceText(e.target.value); setPriceEdited(true) }}
                      className="w-[76px] rounded border border-border bg-transparent px-1 py-0.5 text-right font-mono text-[11px] text-foreground focus:border-primary focus:outline-none"
                      aria-label={tt('tradeHistoryCurrentPrice')}
                    />
                    {priceEdited && (
                      <button
                        type="button"
                        onClick={() => setPriceEdited(false)}
                        className="text-[10px] text-primary hover:underline"
                      >
                        {tt('tradeHistoryResetPrice')}
                      </button>
                    )}
                    {!priceEdited && priceInfo?.date && (
                      <span className="text-muted-foreground/70">{priceInfo.date}</span>
                    )}
                  </span>
                </div>
                <PriceChart points={chartPoints} markers={chartMarkers} />
              </div>

              {/* ---------- 当前持仓 + 历史流水（同一个坐标系，连线才画得准） ---------- */}
              <div ref={containerRef} className="relative">
                <svg
                  className="pointer-events-none absolute left-0 top-0"
                  width={RAIL_W}
                  height={svgHeight || 0}
                  aria-hidden="true"
                >
                  {lines.map((l, i) => {
                    const active = highlightKeys.has(l.buyKey) && highlightKeys.has(l.sellKey)
                    return (
                      <path
                        key={i}
                        d={l.d}
                        fill="none"
                        stroke={l.color}
                        strokeOpacity={highlightKeys.size === 0 ? 0.45 : active ? 0.95 : 0.12}
                        strokeWidth={active ? 2.4 : 1.5}
                        strokeLinejoin="round"
                      />
                    )
                  })}
                </svg>

                <div>
                  {openRows.length > 0 && (
                    <>
                      <div className="flex items-center gap-2 pb-1 pt-0.5" style={{ paddingLeft: RAIL_W + 8 }}>
                        <span className="text-[11px] font-semibold text-foreground">{tt('tradeHistorySectionHolding')}</span>
                        <span className="text-[10px] text-muted-foreground">
                          {tt('tradeHistoryQty', { qty: flow.openQty })} · {tt('tradeHistoryCost')} {fmt(flow.openCost, 4)}
                        </span>
                        <div className="h-px flex-1 bg-border/60" />
                      </div>
                      {openRows.map(r => renderRow(r, `${OPEN_TOP_REF}-${r.key}`))}
                      <div className="flex items-center gap-2 pb-1 pt-2" style={{ paddingLeft: RAIL_W + 8 }}>
                        <span className="text-[11px] font-semibold text-muted-foreground">{tt('tradeHistorySectionFlow')}</span>
                        <span className="text-[10px] text-muted-foreground/70">{tt('tradeHistoryClickHint')}</span>
                        <div className="h-px flex-1 bg-border/60" />
                      </div>
                    </>
                  )}
                  {orderedRows.map(r => renderRow(r, r.key))}
                </div>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
