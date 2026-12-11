import { useEffect, useState } from 'react'
import { Maximize2, RefreshCw, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import InteractiveKline, { type KlineLoadInfo } from '@panwatch/biz-ui/components/InteractiveKline'

/**
 * 右侧 K 线面板：与左侧弹窗并排显示，替代原先“名称弹窗里的 K 线 tab”。
 *
 * 之所以用非模态浮层而不是 Dialog，是因为用户需要一边看建议/交易流水、一边对照 K 线，
 * 模态弹窗会锁焦点并把页面其它节点标记 aria-hidden，两侧无法同时交互。
 */
export const KLINE_PANEL_WIDTH_VAR = '--panwatch-kline-panel-w'

/** 面板宽度：对齐原先弹窗内 K 线内容区宽度，窄屏时按视口比例收缩。 */
export const KLINE_PANEL_WIDTH_CSS = 'min(1080px, 60vw)'

/**
 * 并排模式下弹窗的定位类：在“面板左侧的剩余空间”里居中，视觉上紧挨 K 线面板。
 * 必须用 ! 覆盖：基础样式的 left-1/2 / md:top-1/2 / -translate-* 在样式表里排在后面，不加重会赢回来。
 */
export const SIDE_DIALOG_CLASS =
  '!left-[calc((100vw-var(--panwatch-kline-panel-w,0px))/2)] !top-1/2 !-translate-x-1/2 !-translate-y-1/2'

/** 并排模式下把遮罩变透明且不拦截点击，否则右侧面板看得见点不动。 */
export const SIDE_DIALOG_OVERLAY_CLASS = 'bg-transparent pointer-events-none'

/** 并排模式下弹窗的宽度上限：给右侧面板让出位置。 */
export const SIDE_DIALOG_MAX_WIDTH_CLASS =
  'max-w-[calc(100vw-var(--panwatch-kline-panel-w,0px)-3rem)]'

/** 大弹窗（洞察详情）的并排宽度上限，保留自身 1152px 上限。 */
export const SIDE_DIALOG_MAX_WIDTH_XL_CLASS =
  'max-w-[min(1152px,calc(100vw-var(--panwatch-kline-panel-w,0px)-3rem))]'

/** 中弹窗（交易流水）的并排宽度上限，保留自身 768px 上限。 */
export const SIDE_DIALOG_MAX_WIDTH_MD_CLASS =
  'max-w-[min(768px,calc(100vw-var(--panwatch-kline-panel-w,0px)-3rem))]'

/**
 * 判断点击是否落在 K 线面板内。
 * 并排模式下弹窗依赖 onPointerDownOutside 关闭，若不排除面板，点图表就会把弹窗关掉。
 */
export function isInsideKlinePanel(target: EventTarget | null | undefined): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false
  return !!(target as Element).closest('[data-stock-kline-panel]')
}

type OutsideEvent = { detail?: { originalEvent?: Event }; preventDefault: () => void }

/**
 * 点外部关闭：只有落在 K 线面板内才拦（面板和弹窗同属一个工作区，点图表不该关弹窗）。
 *
 * 其余情况**绝不能** preventDefault。取消 pointerdown 的默认行为会连带取消随后的
 * click 兼容事件，表现为「点另一个入口时只关掉旧弹窗、新弹窗不开」，得点第二次才行。
 * 不拦时交给 Radix 默认关闭，那次 click 会照常落到下面的按钮上。
 */
export function handlePointerDownOutside(event: OutsideEvent): void {
  const target = event.detail?.originalEvent?.target
  if (isInsideKlinePanel(target)) event.preventDefault()
}

/**
 * 焦点移出**一律不关闭**。
 *
 * 非模态弹窗没有焦点陷阱：面板挂载、旧弹窗卸载把焦点还给它的触发按钮，都会产生
 * focus-outside，把刚打开的弹窗立刻关掉。真正的「点外部关闭」走 pointerdown 那条路，
 * 所以这里全部阻止，不影响正常关闭行为。
 */
export function handleFocusOutside(event: { preventDefault: () => void }): void {
  event.preventDefault()
}

type KlineInterval = '1d' | '1w' | '1m'
type KlineIndicators = { rsi: boolean; kdj: boolean; boll: boolean }

/**
 * 统一按 24 小时制 HH:mm:ss 输出。
 * 不用 toLocaleTimeString：en-US 会给 “7:23:05 PM”，在窄标题栏里又长又跳，中英混排时列宽还会抖。
 */
function formatClock(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

interface StockKlinePanelProps {
  open: boolean
  symbol: string
  market: string
  stockName?: string
  onClose: () => void
}

export function StockKlinePanel({ open, symbol, market, stockName, onClose }: StockKlinePanelProps) {
  const { t } = useTranslation('bizUi')
  const tr = (key: string, options?: Record<string, unknown>) =>
    (t as unknown as (key: string, options?: Record<string, unknown>) => string)(`stockKlinePanel.${key}`, options)
  const klineTr = (key: string) => (t as unknown as (key: string) => string)(`interactiveKline.${key}`)

  // 工具栏搬到标题栏后，周期/指标/刷新由面板持有，图表本身只负责渲染
  const [interval, setInterval] = useState<KlineInterval>('1d')
  const [indicators, setIndicators] = useState<KlineIndicators>({ rsi: true, kdj: true, boll: true })
  const [refreshToken, setRefreshToken] = useState(0)
  const [resetToken, setResetToken] = useState(0)
  // 数据新鲜度：末根 K 线日期 + 本次拉取时刻，由图表组件在加载结束时回传
  const [loadInfo, setLoadInfo] = useState<KlineLoadInfo | null>(null)
  const [loading, setLoading] = useState(false)

  // 面板常开时切换标的不会卸载，必须清掉上一只股票的时间，否则会短暂显示别人的“数据截至”
  useEffect(() => {
    setLoadInfo(null)
  }, [symbol, market])

  // 弹窗靠这个变量计算自身宽度上限，打开/关闭时同步，避免两处硬编码宽度走散。
  useEffect(() => {
    if (!open) return
    const root = document.documentElement
    root.style.setProperty(KLINE_PANEL_WIDTH_VAR, KLINE_PANEL_WIDTH_CSS)
    return () => {
      root.style.removeProperty(KLINE_PANEL_WIDTH_VAR)
    }
  }, [open])

  if (!open || !symbol) return null

  const toggle = (key: keyof KlineIndicators) => {
    setIndicators(prev => ({ ...prev, [key]: !prev[key] }))
  }
  const chip = (active: boolean) =>
    `h-6 rounded-md px-2 text-[11px] transition-colors ${
      active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
    }`

  return (
    <aside
      data-stock-kline-panel
      className="fixed right-0 top-0 bottom-0 z-[60] flex flex-col border-l border-border bg-card shadow-[-12px_0_40px_rgba(0,0,0,0.10)]"
      style={{ width: KLINE_PANEL_WIDTH_CSS }}
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/40 px-4 py-2">
        <div className="flex min-w-0 shrink items-baseline gap-2">
          <span className="truncate text-[13px] font-medium text-foreground">{stockName || symbol}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{symbol}</span>
        </div>

        {/* 数据新鲜度：左“数据截至”看是否含当日，右“刷新于”看本次拉取时刻 */}
        <div
          className="flex items-center gap-1.5 whitespace-nowrap text-[11px] text-muted-foreground"
          title={
            loadInfo?.lastDate
              ? `${tr('dataAsOf', { date: loadInfo.lastDate })} · ${tr('refreshedAt', { time: formatClock(loadInfo.fetchedAt) })}`
              : undefined
          }
        >
          {loading ? (
            <span>{tr('refreshing')}</span>
          ) : loadInfo?.lastDate ? (
            <>
              <span className="font-mono">{tr('dataAsOf', { date: loadInfo.lastDate })}</span>
              <span className="text-muted-foreground/40">·</span>
              <span className="font-mono">{tr('refreshedAt', { time: formatClock(loadInfo.fetchedAt) })}</span>
            </>
          ) : loadInfo ? (
            <span>{tr('noData')}</span>
          ) : null}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-border/60 bg-accent/20 p-0.5">
            {([
              { value: '1d', label: klineTr('intervals.day') },
              { value: '1w', label: klineTr('intervals.week') },
              { value: '1m', label: klineTr('intervals.month') },
            ] as const).map(item => (
              <button
                key={item.value}
                type="button"
                className={`h-6 min-w-[38px] rounded-md px-2 text-[11px] transition-colors ${
                  interval === item.value
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                }`}
                onClick={() => setInterval(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-1">
            <button type="button" className={chip(indicators.rsi)} onClick={() => toggle('rsi')}>{klineTr('rsi')}</button>
            <button type="button" className={chip(indicators.kdj)} onClick={() => toggle('kdj')}>{klineTr('kdj')}</button>
            <button type="button" className={chip(indicators.boll)} onClick={() => toggle('boll')}>{klineTr('boll')}</button>
          </div>

          <button
            type="button"
            className="flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            title={tr('resetHint')}
            onClick={() => setResetToken(v => v + 1)}
          >
            <Maximize2 className="h-3 w-3" />
            {tr('reset')}
          </button>

          <button
            type="button"
            className="flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground disabled:opacity-60"
            disabled={loading}
            onClick={() => setRefreshToken(v => v + 1)}
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            {klineTr('refresh')}
          </button>
        </div>

        <button
          type="button"
          onClick={onClose}
          title={tr('close')}
          aria-label={tr('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scrollbar p-3">
        <InteractiveKline
          symbol={symbol}
          market={market}
          hideToolbar
          interval={interval}
          onIntervalChange={setInterval}
          indicators={indicators}
          onIndicatorsChange={setIndicators}
          refreshToken={refreshToken}
          resetToken={resetToken}
          onLoadingChange={setLoading}
          onLoaded={setLoadInfo}
        />
      </div>
    </aside>
  )
}

export default StockKlinePanel
