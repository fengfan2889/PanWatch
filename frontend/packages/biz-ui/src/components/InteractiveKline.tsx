import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'
import { fetchAPI } from '@panwatch/api'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { useTranslation } from 'react-i18next'
import { useMarketColors } from '@/hooks/use-market-colors'
import { marketColorWithAlpha, marketSignTextClass } from '@/lib/market-colors'

type BusinessDay = { year: number; month: number; day: number }

type KlineItem = {
  date: string
  open: number
  close: number
  high: number
  low: number
  volume: number
}

type KlinesResponse = {
  symbol: string
  market: string
  days: number
  interval?: string
  klines: KlineItem[]
}

type HoverTipRow = {
  date: string
  open: number
  high: number
  low: number
  close: number
  ma5: number | null
  ma10: number | null
  ma20: number | null
  macd: number | null
  signal: number | null
  rsi6: number | null
  kdjK: number | null
  kdjD: number | null
  kdjJ: number | null
  bollUpper: number | null
  bollMid: number | null
  bollLower: number | null
}

type HoverTip = {
  visible: boolean
  x: number
  y: number
  row: HoverTipRow | null
}

// 图例色块与子图线条共用同一组颜色，避免图例与曲线对不上
const MACD_COLORS = { dif: 'rgba(99, 102, 241, 0.9)', dea: 'rgba(14, 165, 233, 0.9)' }
const RSI_COLOR = 'rgba(234, 88, 12, 0.9)'
const KDJ_COLORS = { k: 'rgba(99, 102, 241, 0.9)', d: 'rgba(245, 158, 11, 0.9)', j: 'rgba(14, 165, 233, 0.9)' }
const BOLL_COLORS = { upper: 'rgba(239, 68, 68, 0.9)', mid: 'rgba(168, 85, 247, 0.9)', lower: 'rgba(16, 185, 129, 0.9)', close: 'rgba(234, 179, 8, 0.95)' }

// 右侧留白：交叉标记的文字挂在最后一根 K 线上时会被价格轴压掉，
// 主图和四个副图用同一个值，缩放同步后各面板的横坐标才对得齐。
const CHART_RIGHT_OFFSET = 4

function parseBusinessDay(dateStr: string): BusinessDay | null {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

function parseCrosshairDateKey(time: any): string | null {
  if (!time || typeof time !== 'object') return null
  const year = Number(time.year)
  const month = Number(time.month)
  const day = Number(time.day)
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null
  return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`
}

function sma(values: number[], period: number): Array<number | null> {
  if (period <= 1) return values.map(v => v)
  const out: Array<number | null> = new Array(values.length).fill(null)
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= period) sum -= values[i - period]
    if (i >= period - 1) out[i] = sum / period
  }
  return out
}

function ema(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null)
  if (values.length === 0) return out
  const k = 2 / (period + 1)
  let prev: number | null = null
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (prev == null) {
      prev = v
      out[i] = v
      continue
    }
    prev = v * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

function computeMacd(closes: number[]) {
  const e12 = ema(closes, 12)
  const e26 = ema(closes, 26)
  const macd: Array<number | null> = closes.map((_, i) => {
    const a = e12[i]
    const b = e26[i]
    if (a == null || b == null) return null
    return a - b
  })
  const macdVals = macd.map(v => (v == null ? 0 : v))
  const signal = ema(macdVals, 9)
  const hist: Array<number | null> = macd.map((v, i) => {
    if (v == null || signal[i] == null) return null
    // 与后端 kline_collector._calculate_macd 保持同一口径（HIST = (DIF-DEA)*2）。
    // 前后端不一致会让图上柱体高度只有摘要数字的一半，也让柱体在共用价格轴上偏矮。
    return (v - (signal[i] as number)) * 2
  })
  return { macd, signal, hist }
}

function computeRsi(closes: number[], period = 6): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null)
  if (closes.length <= period) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1]
    if (diff >= 0) gain += diff
    else loss += -diff
  }
  let avgGain = gain / period
  let avgLoss = loss / period
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1]
    const g = diff > 0 ? diff : 0
    const l = diff < 0 ? -diff : 0
    avgGain = (avgGain * (period - 1) + g) / period
    avgLoss = (avgLoss * (period - 1) + l) / period
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  }
  return out
}

export function computeKdj(klines: KlineItem[], n = 9, m1 = 3, m2 = 3) {
  const k: Array<number | null> = new Array(klines.length).fill(null)
  const d: Array<number | null> = new Array(klines.length).fill(null)
  const j: Array<number | null> = new Array(klines.length).fill(null)
  if (klines.length < n) return { k, d, j }

  for (let i = n - 1; i < klines.length; i++) {
    let highest = -Infinity
    let lowest = Infinity
    for (let p = i - n + 1; p <= i; p++) {
      highest = Math.max(highest, klines[p].high)
      lowest = Math.min(lowest, klines[p].low)
    }
    const close = klines[i].close
    const rsv = highest === lowest ? 50 : ((close - lowest) / (highest - lowest)) * 100
    // 与后端 _calculate_kdj 一致：首根 K/D 从 50 起步，之后按 2/3、1/3 平滑
    const prevK = i === n - 1 ? 50 : (k[i - 1] as number)
    const prevD = i === n - 1 ? 50 : (d[i - 1] as number)
    const curK = ((m1 - 1) * prevK + rsv) / m1
    const curD = ((m2 - 1) * prevD + curK) / m2
    k[i] = curK
    d[i] = curD
    j[i] = 3 * curK - 2 * curD
  }
  return { k, d, j }
}

export function computeBoll(closes: number[], period = 20, numStd = 2) {
  const upper: Array<number | null> = new Array(closes.length).fill(null)
  const mid: Array<number | null> = new Array(closes.length).fill(null)
  const lower: Array<number | null> = new Array(closes.length).fill(null)
  if (period <= 1 || closes.length < period) return { upper, mid, lower }

  for (let i = period - 1; i < closes.length; i++) {
    const window = closes.slice(i - period + 1, i + 1)
    const mean = window.reduce((sum, value) => sum + value, 0) / period
    // 后端 _calculate_boll 用总体标准差（除以 period），这里保持一致
    const variance = window.reduce((sum, value) => sum + (value - mean) ** 2, 0) / period
    const std = Math.sqrt(variance)
    mid[i] = mean
    upper[i] = mean + numStd * std
    lower[i] = mean - numStd * std
  }
  return { upper, mid, lower }
}

export function classifyBollPosition(
  close: number | null | undefined,
  upper: number | null | undefined,
  lower: number | null | undefined,
): 'breakout' | 'breakdown' | 'inside' | null {
  if (close == null || upper == null || lower == null) return null
  if (close > upper) return 'breakout'
  if (close < lower) return 'breakdown'
  return 'inside'
}

// 交叉窗口必须与后端一致：MACD 用 2 日（交叉当日 + 之后 2 根），KDJ 用 1 日（当日 + 次日）。
// 天数口径同后端 _detect_cross_within_window：交叉当日为 1。
const MACD_CROSS_WINDOW = 2
const KDJ_CROSS_WINDOW = 1

export type CrossEvent = { index: number; kind: 'golden' | 'death'; days: number }

/**
 * 列出两条序列的全部交叉点，按时间从旧到新排列。
 *
 * 交叉日取"穿越后的第一根"（a[i] 未穿越、a[i+1] 已穿越），与后端
 * `_detect_cross_within_window` 完全一致；days 同样以交叉当日为 1。
 * 标签的天数与图上的标记都从这里取，避免两处各算一遍又对不上。
 */
export function computeCrossEvents(
  aValues: Array<number | null>,
  bValues: Array<number | null>,
): CrossEvent[] {
  const n = Math.min(aValues.length, bValues.length)
  const events: CrossEvent[] = []
  for (let i = 0; i < n - 1; i++) {
    const a0 = aValues[i]
    const b0 = bValues[i]
    const a1 = aValues[i + 1]
    const b1 = bValues[i + 1]
    if (a0 == null || b0 == null || a1 == null || b1 == null) continue
    const golden = a0 <= b0 && a1 > b1
    const death = a0 >= b0 && a1 < b1
    if (!golden && !death) continue
    events.push({ index: i + 1, kind: golden ? 'golden' : 'death', days: n - 1 - i })
  }
  return events
}

export function detectCrossWithinWindow(
  aValues: Array<number | null>,
  bValues: Array<number | null>,
  window: number,
): { key: 'goldenCross' | 'deathCross' | null; days: number | null } {
  const events = computeCrossEvents(aValues, bValues)
  const latest = events[events.length - 1]
  if (!latest) return { key: null, days: null }
  const inWindow = latest.days - 1 <= window
  return {
    key: inWindow ? (latest.kind === 'golden' ? 'goldenCross' : 'deathCross') : null,
    days: latest.days,
  }
}

/** 状态徽标文案 + 交叉距今交易日数（非交叉状态时 days 为 null，不显示括号） */
export type CrossStatus = { key: string; days: number | null }

export function interpretMacdStatus(
  difValues: Array<number | null>,
  deaValues: Array<number | null>,
): CrossStatus | null {
  const dif = difValues[difValues.length - 1]
  const dea = deaValues[deaValues.length - 1]
  if (dif == null || dea == null) return null
  const { key, days } = detectCrossWithinWindow(difValues, deaValues, MACD_CROSS_WINDOW)
  if (key) return { key, days }
  if (dif > dea) return { key: 'difAboveDea', days: null }
  if (dif < dea) return { key: 'difBelowDea', days: null }
  return null
}

export function interpretRsiStatus(value: number | null | undefined): string | null {
  if (value == null) return null
  // 阈值与后端一致：>80 超买、>70 偏强、<20 超卖、<30 偏弱
  if (value > 80) return 'overbought'
  if (value > 70) return 'strong'
  if (value < 20) return 'oversold'
  if (value < 30) return 'weak'
  return 'neutral'
}

export function interpretKdjStatus(
  kValues: Array<number | null>,
  dValues: Array<number | null>,
  jValues: Array<number | null>,
): { key: string; extra: string | null; days: number | null } | null {
  const k = kValues[kValues.length - 1]
  const d = dValues[dValues.length - 1]
  const j = jValues[jValues.length - 1]
  if (k == null || d == null) return null
  const { key, days } = detectCrossWithinWindow(kValues, dValues, KDJ_CROSS_WINDOW)
  const state = key === 'goldenCross'
    ? 'kdjGolden'
    : key === 'deathCross'
      ? 'kdjDeath'
      : k > d ? 'kdjAbove' : 'kdjBelow'
  // 后端 kdj_status 只在 J>100 / J<0 时追加超买/超卖，这里保持同一阈值
  const extra = j == null ? null : j > 100 ? 'overbought' : j < 0 ? 'oversold' : null
  return { key: state, extra, days: key ? days : null }
}

export function interpretBollStatus(
  close: number | null | undefined,
  upper: number | null | undefined,
  lower: number | null | undefined,
  width: number | null | undefined,
): string | null {
  // 与后端一致：突破/跌破优先，通道内按带宽分档（<5 收口、>15 开口、其余正常）
  if (close == null || upper == null || lower == null) return null
  if (close > upper) return 'breakout'
  if (close < lower) return 'breakdown'
  if (width == null || width <= 0) return 'inside'
  if (width < 5) return 'bollSqueeze'
  if (width > 15) return 'bollExpand'
  return 'bollNormal'
}

export function interpretMacdHistTrend(values: Array<number | null>): string | null {
  const trail = values.slice(-3)
  if (trail.length < 3 || trail.some(v => v == null)) return null
  const nums = trail as number[]
  if (nums[1] > nums[0] && nums[2] > nums[1]) return 'histUp'
  if (nums[1] < nums[0] && nums[2] < nums[1]) return 'histDown'
  return 'histFlat'
}

export function interpretMacdHistReversal(values: Array<number | null>): string | null {
  const trail = values.slice(-5)
  if (trail.length < 5 || trail.some(v => v == null)) return null
  const [a, b, c, d, e] = trail as number[]
  if (b > a && c > b && d < c && e < d) return 'histReversalUp'
  if (b < a && c < b && d > c && e > d) return 'histReversalDown'
  return null
}

export function interpretKdjSpread(
  kValues: Array<number | null>,
  dValues: Array<number | null>,
  minGap = 5,
): { key: 'spreadExpand' | 'spreadContract'; sign: number } | null {
  if (kValues.length < 3 || dValues.length < 3) return null
  const kTrail = kValues.slice(-3)
  const dTrail = dValues.slice(-3)
  if (kTrail.some(v => v == null) || dTrail.some(v => v == null)) return null
  const gaps = kTrail.map((k, i) => Math.abs((k as number) - (dTrail[i] as number)))
  // 用窗口峰值与整体变化过滤噪声，避免漏掉从大开口收敛到贴近零轴的情况
  if (Math.max(...gaps) < minGap || Math.abs(gaps[2] - gaps[0]) < minGap) return null
  const sign = (kTrail[2] as number) >= (dTrail[2] as number) ? 1 : -1
  if (gaps[2] > gaps[1] && gaps[1] > gaps[0]) return { key: 'spreadExpand', sign }
  if (gaps[2] < gaps[1] && gaps[1] < gaps[0]) return { key: 'spreadContract', sign }
  return null
}

/** K/D 间距最近 5 日的严格两扩两缩 / 两缩两扩，同后端 _kdj_spread_reversal。 */
export function interpretKdjSpreadReversal(
  kValues: Array<number | null>,
  dValues: Array<number | null>,
  minGap = 5,
): { key: 'kdjSpreadTopReversal' | 'kdjSpreadBottomReversal' } | null {
  if (kValues.length < 5 || dValues.length < 5) return null
  const kTrail = kValues.slice(-5)
  const dTrail = dValues.slice(-5)
  if (kTrail.some(v => v == null) || dTrail.some(v => v == null)) return null
  const gaps = kTrail.map((k, i) => Math.abs((k as number) - (dTrail[i] as number)))
  // 只要求峰值足够大：完整反转的首末高度可能接近，不能像 spread_trend 那样卡首末差值
  if (Math.max(...gaps) < minGap) return null
  const [a, b, c, d, e] = gaps
  if (b > a && c > b && d < c && e < d) return { key: 'kdjSpreadTopReversal' }
  if (b < a && c < b && d > c && e > d) return { key: 'kdjSpreadBottomReversal' }
  return null
}

export type KlineMarker = {
  date: string
  time: BusinessDay
  position: 'aboveBar' | 'belowBar'
  color: string
  shape: 'arrowUp' | 'arrowDown' | 'circle'
  text: string
}

export type MarkerStyle = {
  text: string
  position: 'aboveBar' | 'belowBar'
  shape: 'arrowUp' | 'arrowDown' | 'circle'
  color: string
}

// 副图高度只有 110~180px，每个交叉都挂文字会互相压住，
// 所以只给最近 labeled 个事件箭头+文字，更早的退化成空心圆点。
const DEFAULT_LABELED = 1

function toMarker(date: string | undefined, style: MarkerStyle): KlineMarker | null {
  const time = date ? parseBusinessDay(date) : null
  if (!date || !time) return null
  return { date, time, ...style }
}

/** 两条线交叉的标记（MACD 的 DIF×DEA、KDJ 的 K×D） */
export function buildCrossMarkers(
  dates: string[],
  aValues: Array<number | null>,
  bValues: Array<number | null>,
  texts: { golden: string; death: string },
  colors: { up: string; down: string },
  labeled = DEFAULT_LABELED,
): KlineMarker[] {
  const events = computeCrossEvents(aValues, bValues)
  const labelFrom = events.length - labeled
  const out: KlineMarker[] = []
  events.forEach((event, i) => {
    const golden = event.kind === 'golden'
    const color = golden ? colors.up : colors.down
    const recent = i >= labelFrom
    const marker = toMarker(dates[event.index], {
      text: recent ? (golden ? texts.golden : texts.death) : '',
      position: golden ? 'belowBar' : 'aboveBar',
      shape: recent ? (golden ? 'arrowUp' : 'arrowDown') : 'circle',
      color,
    })
    if (marker) out.push(marker)
  })
  return out
}

/**
 * 单值穿越阈值线的标记（RSI 穿 70/30、收盘价穿 BOLL 上下轨）。
 * 阈值可以是常数，也可以逐根变化（BOLL 的轨道就是动态的）。
 */
export function buildThresholdMarkers(
  dates: string[],
  values: Array<number | null>,
  upper: number | Array<number | null>,
  lower: number | Array<number | null>,
  upperStyle: MarkerStyle,
  lowerStyle: MarkerStyle,
  labeled = DEFAULT_LABELED,
): KlineMarker[] {
  const at = (source: number | Array<number | null>, i: number) =>
    typeof source === 'number' ? source : source[i] ?? null
  const hits: Array<{ index: number; style: MarkerStyle }> = []
  for (let i = 1; i < values.length; i++) {
    const prev = values[i - 1]
    const cur = values[i]
    if (prev == null || cur == null) continue
    const prevUpper = at(upper, i - 1)
    const curUpper = at(upper, i)
    const prevLower = at(lower, i - 1)
    const curLower = at(lower, i)
    if (prevUpper != null && curUpper != null && prev <= prevUpper && cur > curUpper) {
      hits.push({ index: i, style: upperStyle })
    } else if (prevLower != null && curLower != null && prev >= prevLower && cur < curLower) {
      hits.push({ index: i, style: lowerStyle })
    }
  }
  const labelFrom = hits.length - labeled
  const out: KlineMarker[] = []
  hits.forEach((hit, i) => {
    const style = i >= labelFrom ? hit.style : { ...hit.style, text: '', shape: 'circle' as const }
    const marker = toMarker(dates[hit.index], style)
    if (marker) out.push(marker)
  })
  return out
}

/** lightweight-charts v5 移除了 series.setMarkers，改用 createSeriesMarkers；两种都兼容 */
function applyMarkers(LW: any, series: any, markers: KlineMarker[]) {
  if (!markers.length) return
  if (typeof series?.setMarkers === 'function') {
    series.setMarkers(markers as any)
    return
  }
  if (typeof LW?.createSeriesMarkers === 'function') {
    LW.createSeriesMarkers(series, markers as any)
  }
}

export function interpretBollTrend(
  midValues: Array<number | null>,
  close: number | null | undefined,
): string | null {
  const trail = midValues.slice(-3)
  if (close == null || trail.length < 3 || trail.some(v => v == null)) return null
  const nums = trail as number[]
  // 与后端同口径：中轨方向向上但价格回踩到中轨下方才给 +1，向下但价格反弹到中轨上方才给 -1
  if (nums[1] > nums[0] && nums[2] > nums[1] && close < nums[2]) return 'bollUpTrend'
  if (nums[1] < nums[0] && nums[2] < nums[1] && close > nums[2]) return 'bollDownTrend'
  return null
}

type GroupStatus = { key: string; extra?: string | null; sign?: number; days?: number | null }

const BULLISH_GROUP_STATUSES = new Set([
  'goldenCross', 'difAboveDea', 'oversold', 'strong', 'kdjGolden', 'kdjAbove',
  'histUp', 'histReversalDown', 'bollUpTrend', 'breakdown',
])
// 突破上轨按均值回归视为过热（评分 -1），徽标颜色必须与评分方向一致
const BEARISH_GROUP_STATUSES = new Set([
  'deathCross', 'difBelowDea', 'overbought', 'weak', 'kdjDeath', 'kdjBelow',
  'histDown', 'histReversalUp', 'bollDownTrend', 'breakout',
])

function groupStatusSign(status: GroupStatus | null): number {
  if (!status) return 0
  if (status.sign != null) return status.sign
  const key = status.extra || status.key
  if (BULLISH_GROUP_STATUSES.has(key)) return 1
  if (BEARISH_GROUP_STATUSES.has(key)) return -1
  return 0
}

function getLW() {
  return (window as any)?.LightweightCharts || null
}

function addCandles(chart: any, LW: any, options: any) {
  if (typeof chart?.addCandlestickSeries === 'function') return chart.addCandlestickSeries(options)
  if (typeof chart?.addSeries === 'function' && LW?.CandlestickSeries) return chart.addSeries(LW.CandlestickSeries, options)
  throw new Error('Candlestick series API not available')
}

function addLine(chart: any, LW: any, options: any) {
  if (typeof chart?.addLineSeries === 'function') return chart.addLineSeries(options)
  if (typeof chart?.addSeries === 'function' && LW?.LineSeries) return chart.addSeries(LW.LineSeries, options)
  throw new Error('Line series API not available')
}

function addHistogram(chart: any, LW: any, options: any) {
  if (typeof chart?.addHistogramSeries === 'function') return chart.addHistogramSeries(options)
  if (typeof chart?.addSeries === 'function' && LW?.HistogramSeries) return chart.addSeries(LW.HistogramSeries, options)
  throw new Error('Histogram series API not available')
}

type IndicatorLegendItem = { label: string; hint: string; color: string }

function IndicatorGroup({
  title,
  legend,
  description,
  status,
  children,
}: {
  title: string
  legend: IndicatorLegendItem[]
  description: string
  status?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-1">
        <span className="text-[11px] font-semibold text-foreground">{title}</span>
        {legend.map(item => (
          <span key={item.label} className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <span className="h-1.5 w-2.5 rounded-full" style={{ backgroundColor: item.color }} />
            {item.label}
            <span className="text-muted-foreground/80">({item.hint})</span>
          </span>
        ))}
        {status ? <span className="ml-auto text-[11px] font-medium">{status}</span> : null}
      </div>
      <div className="text-[11px] text-muted-foreground mb-1">{description}</div>
      {children}
    </div>
  )
}

type KlineInterval = '1d' | '1w' | '1m'
type KlineIndicators = { rsi: boolean; kdj: boolean; boll: boolean }

/**
 * 一次加载完成后的数据新鲜度信息。
 * `lastDate` 取最后一条 K 线的日期（周/月线是聚合后的周期末日期），空数据为 null；
 * `fetchedAt` 是本次拉取的本地时刻（毫秒），用于在面板上显示“刷新于 HH:mm:ss”。
 */
export type KlineLoadInfo = { lastDate: string | null; fetchedAt: number }

export default function InteractiveKline(props: {
  symbol: string
  market: string
  initialInterval?: KlineInterval
  initialDays?: '60' | '120' | '250'
  /** 隐藏自带工具栏（标题/周期/指标/刷新），由外层标题栏承载这些控件 */
  hideToolbar?: boolean
  /** 受控周期；不传则内部自管 */
  interval?: KlineInterval
  onIntervalChange?: (next: KlineInterval) => void
  /** 受控指标开关；不传则内部自管 */
  indicators?: KlineIndicators
  onIndicatorsChange?: (next: KlineIndicators) => void
  /** 自增即触发重新加载（外层“刷新”按钮用） */
  refreshToken?: number
  /** 自增即把缩放/平移复位到默认区间（外层“重置”按钮用） */
  resetToken?: number
  /** 加载开始/结束时通知外层，供标题栏显示“刷新中…”或禁用刷新按钮 */
  onLoadingChange?: (loading: boolean) => void
  /** 每次加载结束（成功或失败）通知外层数据新鲜度 */
  onLoaded?: (info: KlineLoadInfo) => void
}) {
  const { t, i18n } = useTranslation('bizUi')
  const { palette } = useMarketColors()
  const tr = (key: string, options?: Record<string, unknown>) =>
    (t as unknown as (key: string, options?: Record<string, unknown>) => string)(`interactiveKline.${key}`, options)
  const english = (i18n.resolvedLanguage || i18n.language).toLowerCase().startsWith('en')
  // 图上标记的文案随语言切换；用 memo 固定引用，避免语言无关的重渲染把图表 effect 打重建
  const markerTexts = useMemo(() => ({
    golden: tr('markers.golden'),
    death: tr('markers.death'),
    rsiHot: tr('markers.rsiHot'),
    rsiWeak: tr('markers.rsiWeak'),
    bollBreakout: tr('markers.bollBreakout'),
    bollBreakdown: tr('markers.bollBreakdown'),
    // tr 每次渲染都是新函数，这里只依赖语言
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [english])
  const [lwReady, setLwReady] = useState(!!getLW())
  const [libError, setLibError] = useState(false)
  const [intervalState, setIntervalValue] = useState<KlineInterval>(props.interval || props.initialInterval || '1d')
  const interval = props.interval ?? intervalState
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>('')
  const [data, setData] = useState<KlineItem[]>([])
  const [rsiLocal, setRsiLocal] = useState(true)
  const [kdjLocal, setKdjLocal] = useState(true)
  const [bollLocal, setBollLocal] = useState(true)
  const showRsi = props.indicators ? props.indicators.rsi : rsiLocal
  const showKdj = props.indicators ? props.indicators.kdj : kdjLocal
  const showBoll = props.indicators ? props.indicators.boll : bollLocal
  const toggleIndicator = (key: keyof KlineIndicators) => {
    const next = { rsi: showRsi, kdj: showKdj, boll: showBoll, [key]: !{ rsi: showRsi, kdj: showKdj, boll: showBoll }[key] }
    if (key === 'rsi') setRsiLocal(next.rsi)
    if (key === 'kdj') setKdjLocal(next.kdj)
    if (key === 'boll') setBollLocal(next.boll)
    props.onIndicatorsChange?.(next)
  }
  const [hoverTip, setHoverTip] = useState<HoverTip>({ visible: false, x: 0, y: 0, row: null })

  const fixedDays = useMemo(() => {
    const customDays = Number(props.initialDays)
    if (Number.isFinite(customDays) && customDays > 0) {
      return Math.floor(customDays)
    }
    if (interval === '1m') return 360
    if (interval === '1w') return 180
    return 120
  }, [props.initialDays, interval])

  const resetViewRef = useRef<(() => void) | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const macdRef = useRef<HTMLDivElement | null>(null)
  const rsiRef = useRef<HTMLDivElement | null>(null)
  const kdjRef = useRef<HTMLDivElement | null>(null)
  const bollRef = useRef<HTMLDivElement | null>(null)

  const load = async () => {
    if (!props.symbol) return
    setLoading(true)
    props.onLoadingChange?.(true)
    setError('')
    setHoverTip(prev => (prev.visible ? { visible: false, x: 0, y: 0, row: null } : prev))
    try {
      const query = (days: number) =>
        `/klines/${encodeURIComponent(props.symbol)}?market=${encodeURIComponent(props.market)}&days=${encodeURIComponent(String(days))}&interval=${encodeURIComponent(interval)}`
      const attempts = Array.from(new Set([fixedDays, Math.max(90, Math.floor(fixedDays * 0.75))]))
      let best: KlineItem[] = []
      let lastError: unknown = null
      for (const d of attempts) {
        try {
          const res = await fetchAPI<KlinesResponse>(query(d))
          const kl = res.klines || []
          if (kl.length > best.length) best = kl
          if (d === fixedDays && kl.length > 0) break
        } catch (e) {
          lastError = e
        }
      }
      if (!best.length && lastError) throw lastError
      setData(best)
      // 成功分支也要通知：末根 K 线日期就是“数据截至”，比 HTTP 响应时间更能反映数据是否含当日
      props.onLoaded?.({ lastDate: best.length ? best[best.length - 1].date : null, fetchedAt: Date.now() })
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('loadFailed'))
      setData([])
      props.onLoaded?.({ lastDate: null, fetchedAt: Date.now() })
    } finally {
      setLoading(false)
      props.onLoadingChange?.(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.symbol, props.market, interval, fixedDays])

  useEffect(() => {
    if (props.initialInterval) setIntervalValue(props.initialInterval)
  }, [props.initialInterval, props.symbol, props.market])

  // 外层“刷新”按钮：只递增 token，避免把 load 提升成 prop 造成闭包漂移
  useEffect(() => {
    if (props.refreshToken === undefined) return
    // eslint-disable-next-line react-hooks/exhaustive-deps
    void load()
  }, [props.refreshToken])

  // 外层“重置”按钮：把缩放和平移恢复到默认区间
  useEffect(() => {
    if (props.resetToken === undefined) return
    resetViewRef.current?.()
  }, [props.resetToken])

  useEffect(() => {
    if (lwReady) return
    let cancelled = false
    const start = Date.now()
    const t = window.setInterval(() => {
      if (cancelled) return
      if (getLW()) {
        setLwReady(true)
        clearInterval(t)
        return
      }
      if (Date.now() - start > 3500) {
        setLibError(true)
        clearInterval(t)
      }
    }, 200)
    return () => {
      cancelled = true
      clearInterval(t)
    }
  }, [lwReady])

  const series = useMemo(() => {
    const klines = (data || []).slice().filter(k => !!parseBusinessDay(k.date))
    const candles = klines.map(k => ({
      time: parseBusinessDay(k.date) as BusinessDay,
      open: k.open,
      high: k.high,
      low: k.low,
      close: k.close,
    }))
    const volumes = klines.map(k => ({
      time: parseBusinessDay(k.date) as BusinessDay,
      value: k.volume,
      color: marketColorWithAlpha(k.close > k.open ? palette.up.bright : k.close < k.open ? palette.down.bright : palette.flat, 0.35),
    }))
    const closes = klines.map(k => k.close)
    const ma5 = sma(closes, 5)
    const ma10 = sma(closes, 10)
    const ma20 = sma(closes, 20)
    const volRaw = klines.map(k => k.volume)
    const volMa5 = sma(volRaw, 5)
    const volMa10 = sma(volRaw, 10)
    const macd = computeMacd(closes)
    const rsi6 = computeRsi(closes, 6)
    const kdj = computeKdj(klines)
    const boll = computeBoll(closes)
    return { klines, candles, volumes, ma5, ma10, ma20, volMa5, volMa10, macd, rsi6, kdj, boll }
  }, [data, palette])

  const latestMetrics = useMemo(() => {
    if (!series.klines.length) return null
    const last = series.klines[series.klines.length - 1]
    const prev = series.klines.length > 1 ? series.klines[series.klines.length - 2] : null
    const maxHigh = Math.max(...series.klines.map(k => k.high))
    const minLow = Math.min(...series.klines.map(k => k.low))
    const avgVol = series.klines.reduce((acc, k) => acc + (k.volume || 0), 0) / series.klines.length
    const changePct = prev && prev.close ? ((last.close - prev.close) / prev.close) * 100 : 0
    const ampPct = last.close ? ((last.high - last.low) / last.close) * 100 : 0
    return { last, changePct, ampPct, maxHigh, minLow, avgVol }
  }, [series.klines])

  const indexByDate = useMemo(() => {
    const m = new Map<string, number>()
    for (let i = 0; i < series.klines.length; i++) {
      m.set(series.klines[i].date, i)
    }
    return m
  }, [series.klines])
  const groupStatuses = useMemo(() => {
    const i = series.klines.length - 1
    if (i < 0) return { macd: null, rsi: null, kdj: null, boll: null }
    const histTrail = series.macd.hist.slice(Math.max(0, i - 4), i + 1)
    const kdjStatus = interpretKdjStatus(series.kdj.k, series.kdj.d, series.kdj.j)
    const kdjSpreadReversal = interpretKdjSpreadReversal(series.kdj.k, series.kdj.d)
    const kdjSpread = interpretKdjSpread(series.kdj.k, series.kdj.d)
    const close = series.klines[i].close
    const upper = series.boll.upper[i]
    const lower = series.boll.lower[i]
    const mid = series.boll.mid[i]
    const width = upper != null && lower != null && mid ? ((upper - lower) / mid) * 100 : null
    const bollKey = interpretBollStatus(close, upper, lower, width)
    const macdStatus = interpretMacdStatus(series.macd.macd, series.macd.signal)
    return {
      macd: {
        key: macdStatus?.key || 'neutral',
        extra: interpretMacdHistReversal(histTrail) || interpretMacdHistTrend(histTrail),
        // 括号里的数字＝交叉距今几根 K 线，和副图标记上的箭头是同一天
        days: macdStatus?.days ?? null,
      },
      rsi: { key: interpretRsiStatus(series.rsi6[i]) || 'neutral' },
      kdj: kdjStatus ? {
        key: kdjStatus.key,
        // 后端把开口变化单列；没有超买超卖时补上，避免信息丢失
        extra: kdjStatus.extra ?? (kdjSpreadReversal ? kdjSpreadReversal.key : kdjSpread ? kdjSpread.key : null),
        days: kdjStatus.days,
      } : null,
      boll: bollKey ? { key: bollKey, extra: interpretBollTrend(series.ma20, close) } : null,
    }
  }, [series])

  const renderGroupStatus = (status: GroupStatus | null) => status ? (
    <span
      className={marketSignTextClass(groupStatusSign(status))}
      title={status.days != null ? tr('statuses.crossDaysHint', { days: status.days }) : undefined}
    >
      {tr(`statuses.${status.key}`)}
      {status.days != null ? `(${status.days})` : ''}
      {status.extra ? ` · ${tr(`statuses.${status.extra}`)}` : ''}
    </span>
  ) : undefined

  const showSkeleton = loading && !series.klines.length

  useEffect(() => {
    const LW = getLW()
    if (!LW || !lwReady) return
    if (!containerRef.current) return
    if (!series.candles.length) return

    const container = containerRef.current
    const macdEl = macdRef.current

    container.innerHTML = ''
    if (macdEl) macdEl.innerHTML = ''
    if (rsiRef.current) rsiRef.current.innerHTML = ''
    if (kdjRef.current) kdjRef.current.innerHTML = ''
    if (bollRef.current) bollRef.current.innerHTML = ''

    const rootStyle = getComputedStyle(document.documentElement)
    const bg = rootStyle.getPropertyValue('--card').trim()
    const fg = rootStyle.getPropertyValue('--foreground').trim()

    const defaultBars = interval === '1d' ? 100 : interval === '1w' ? 78 : 72
    const defaultSpacing = interval === '1d' ? 8.5 : interval === '1w' ? 10 : 10
    const chart = LW.createChart(container, {
      width: container.clientWidth,
      height: 368,
      layout: {
        background: { color: `hsl(${bg})` },
        textColor: `hsl(${fg} / 0.85)`,
      },
      rightPriceScale: { borderVisible: false },
      timeScale: {
        borderVisible: false,
        fixRightEdge: true,
        rightOffset: CHART_RIGHT_OFFSET,
        barSpacing: defaultSpacing,
        minBarSpacing: 1,
        lockVisibleTimeRangeOnResize: true,
      },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      grid: {
        vertLines: { color: 'rgba(148, 163, 184, 0.08)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.08)' },
      },
      crosshair: { mode: 1 },
    })

    const candleSeries = addCandles(chart, LW, {
      upColor: palette.up.bright,
      downColor: palette.down.bright,
      borderUpColor: palette.up.bright,
      borderDownColor: palette.down.bright,
      wickUpColor: palette.up.bright,
      wickDownColor: palette.down.bright,
    })
    candleSeries.setData(series.candles)

    const volSeries = addHistogram(chart, LW, {
      priceScaleId: 'vol',
      priceFormat: { type: 'volume' },
    })
    volSeries.setData(series.volumes)
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
    const volMa5Series = addLine(chart, LW, { priceScaleId: 'vol', color: 'rgba(245, 158, 11, 0.9)', lineWidth: 1 })
    const volMa10Series = addLine(chart, LW, { priceScaleId: 'vol', color: 'rgba(14, 165, 233, 0.9)', lineWidth: 1 })

    const ma5Series = addLine(chart, LW, { color: 'rgba(99, 102, 241, 0.85)', lineWidth: 2 })
    const ma10Series = addLine(chart, LW, { color: 'rgba(245, 158, 11, 0.85)', lineWidth: 2 })
    const ma20Series = addLine(chart, LW, { color: 'rgba(14, 165, 233, 0.85)', lineWidth: 2 })

    const mapLine = (arr: Array<number | null>) =>
      series.klines
        .map((k, i) => {
          const v = arr[i]
          return v == null ? null : { time: parseBusinessDay(k.date) as BusinessDay, value: v }
        })
        .filter(Boolean)

    ma5Series.setData(mapLine(series.ma5) as any)
    ma10Series.setData(mapLine(series.ma10) as any)
    ma20Series.setData(mapLine(series.ma20) as any)
    volMa5Series.setData(mapLine(series.volMa5) as any)
    volMa10Series.setData(mapLine(series.volMa10) as any)

    // MACD chart
    let macdChart: any = null
    let rsiChart: any = null
    let kdjChart: any = null
    let bollChart: any = null
    if (macdEl) {
      macdChart = LW.createChart(macdEl, {
        width: macdEl.clientWidth,
        height: 180,
        layout: {
          background: { color: `hsl(${bg})` },
          textColor: `hsl(${fg} / 0.75)`,
        },
        // 与 RSI/KDJ 统一留白比例；此前 MACD 未设 scaleMargins，柱体直接顶到上下边框，
        // 视觉上比同高度的其它副图更挤。
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
        timeScale: { borderVisible: false, visible: false, rightOffset: CHART_RIGHT_OFFSET },
        grid: {
          vertLines: { color: 'rgba(148, 163, 184, 0.06)' },
          horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
        },
        crosshair: { mode: 0 },
      })
      const macdLine = addLine(macdChart, LW, { color: MACD_COLORS.dif, lineWidth: 2 })
      const sigLine = addLine(macdChart, LW, { color: MACD_COLORS.dea, lineWidth: 2 })
      const hist = addHistogram(macdChart, LW, {
        priceFormat: { type: 'price', precision: 3, minMove: 0.001 },
      })

      const macdLineData = series.klines
        .map((k, i) => {
          const v = series.macd.macd[i]
          return v == null ? null : { time: parseBusinessDay(k.date) as BusinessDay, value: v }
        })
        .filter(Boolean)
      const sigLineData = series.klines
        .map((k, i) => {
          const v = series.macd.signal[i]
          return v == null ? null : { time: parseBusinessDay(k.date) as BusinessDay, value: v }
        })
        .filter(Boolean)
      const histData = series.klines
        .map((k, i) => {
          const v = series.macd.hist[i]
          if (v == null) return null
          return {
            time: parseBusinessDay(k.date) as BusinessDay,
            value: v,
            color: marketColorWithAlpha(v > 0 ? palette.up.bright : v < 0 ? palette.down.bright : palette.flat, 0.6),
          }
        })
        .filter(Boolean)

      macdLine.setData(macdLineData as any)
      sigLine.setData(sigLineData as any)
      hist.setData(histData as any)
      // 交叉点标记：徽标里的"(N)"说的就是这根 K 线，解决"标签说金叉、图上找不到"
      applyMarkers(LW, macdLine, buildCrossMarkers(
        series.klines.map(k => k.date),
        series.macd.macd,
        series.macd.signal,
        { golden: markerTexts.golden, death: markerTexts.death },
        { up: palette.up.bright, down: palette.down.bright },
      ))
    }

    // RSI chart
    if (showRsi && rsiRef.current) {
      rsiChart = LW.createChart(rsiRef.current, {
        width: rsiRef.current.clientWidth,
        height: 110,
        layout: {
          background: { color: `hsl(${bg})` },
          textColor: `hsl(${fg} / 0.75)`,
        },
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
        timeScale: { borderVisible: false, visible: false, rightOffset: CHART_RIGHT_OFFSET },
        grid: {
          vertLines: { color: 'rgba(148, 163, 184, 0.06)' },
          horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
        },
      })
      const rsiLine = addLine(rsiChart, LW, { color: RSI_COLOR, lineWidth: 2 })
      const rsiData = series.klines
        .map((k, i) => {
          const v = series.rsi6[i]
          return v == null ? null : { time: parseBusinessDay(k.date) as BusinessDay, value: v }
        })
        .filter(Boolean)
      rsiLine.setData(rsiData as any)
      rsiLine.createPriceLine?.({ price: 70, color: 'rgba(239,68,68,0.45)', lineWidth: 1, lineStyle: 2, title: '70' })
      rsiLine.createPriceLine?.({ price: 30, color: 'rgba(16,185,129,0.45)', lineWidth: 1, lineStyle: 2, title: '30' })
      // RSI 没有两条线交叉，能标的只有穿越 70/30 这两条参考线的位置
      applyMarkers(LW, rsiLine, buildThresholdMarkers(
        series.klines.map(k => k.date),
        series.rsi6,
        70,
        30,
        { text: markerTexts.rsiHot, position: 'aboveBar', shape: 'arrowDown', color: palette.up.bright },
        { text: markerTexts.rsiWeak, position: 'belowBar', shape: 'arrowUp', color: palette.down.bright },
      ))
    }

    // KDJ chart
    if (showKdj && kdjRef.current) {
      kdjChart = LW.createChart(kdjRef.current, {
        width: kdjRef.current.clientWidth,
        height: 110,
        layout: {
          background: { color: `hsl(${bg})` },
          textColor: `hsl(${fg} / 0.75)`,
        },
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
        timeScale: { borderVisible: false, visible: false, rightOffset: CHART_RIGHT_OFFSET },
        grid: {
          vertLines: { color: 'rgba(148, 163, 184, 0.06)' },
          horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
        },
      })
      const kLine = addLine(kdjChart, LW, { color: KDJ_COLORS.k, lineWidth: 2 })
      const dLine = addLine(kdjChart, LW, { color: KDJ_COLORS.d, lineWidth: 2 })
      const jLine = addLine(kdjChart, LW, { color: KDJ_COLORS.j, lineWidth: 2 })
      const mapKdj = (values: Array<number | null>) =>
        series.klines
          .map((k, i) => {
            const v = values[i]
            return v == null ? null : { time: parseBusinessDay(k.date) as BusinessDay, value: v }
          })
          .filter(Boolean)
      kLine.setData(mapKdj(series.kdj.k) as any)
      dLine.setData(mapKdj(series.kdj.d) as any)
      jLine.setData(mapKdj(series.kdj.j) as any)
      kLine.createPriceLine?.({ price: 80, color: 'rgba(239,68,68,0.45)', lineWidth: 1, lineStyle: 2, title: '80' })
      kLine.createPriceLine?.({ price: 20, color: 'rgba(16,185,129,0.45)', lineWidth: 1, lineStyle: 2, title: '20' })
      applyMarkers(LW, kLine, buildCrossMarkers(
        series.klines.map(k => k.date),
        series.kdj.k,
        series.kdj.d,
        { golden: markerTexts.golden, death: markerTexts.death },
        { up: palette.up.bright, down: palette.down.bright },
      ))
    }

    // BOLL chart: 中轨 20 日均线，上下轨为 ±2 倍标准差
    if (showBoll && bollRef.current) {
      bollChart = LW.createChart(bollRef.current, {
        width: bollRef.current.clientWidth,
        height: 130,
        layout: {
          background: { color: `hsl(${bg})` },
          textColor: `hsl(${fg} / 0.75)`,
        },
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.1 } },
        timeScale: { borderVisible: false, visible: false, rightOffset: CHART_RIGHT_OFFSET },
        grid: {
          vertLines: { color: 'rgba(148, 163, 184, 0.06)' },
          horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
        },
      })
      const upperLine = addLine(bollChart, LW, { color: BOLL_COLORS.upper, lineWidth: 2 })
      const midLine = addLine(bollChart, LW, { color: BOLL_COLORS.mid, lineWidth: 2 })
      const lowerLine = addLine(bollChart, LW, { color: BOLL_COLORS.lower, lineWidth: 2 })
      const mapBoll = (values: Array<number | null>) =>
        series.klines
          .map((k, i) => {
            const v = values[i]
            return v == null ? null : { time: parseBusinessDay(k.date) as BusinessDay, value: v }
          })
          .filter(Boolean)
      upperLine.setData(mapBoll(series.boll.upper) as any)
      midLine.setData(mapBoll(series.boll.mid) as any)
      lowerLine.setData(mapBoll(series.boll.lower) as any)

      // 收盘价叠加在通道里，才能直观看到价格突破/跌破是哪一天发生的
      const closeLine = addLine(bollChart, LW, { color: BOLL_COLORS.close, lineWidth: 2 })
      closeLine.setData(
        series.klines.map(k => ({ time: parseBusinessDay(k.date) as BusinessDay, value: k.close })),
      )
      // 只在"穿进/穿出轨道"的那一根打标记：原来是每根落在轨道外的 K 线都画箭头，
      // 连续突破时会连成一串，反而看不出哪一根才是交叉点
      applyMarkers(LW, closeLine, buildThresholdMarkers(
        series.klines.map(k => k.date),
        series.klines.map(k => k.close),
        series.boll.upper,
        series.boll.lower,
        { text: markerTexts.bollBreakout, position: 'aboveBar', shape: 'arrowDown', color: BOLL_COLORS.upper },
        { text: markerTexts.bollBreakdown, position: 'belowBar', shape: 'arrowUp', color: BOLL_COLORS.lower },
      ))
    }

    const sync = (range: any) => {
      try {
        macdChart?.timeScale().setVisibleRange(range)
        rsiChart?.timeScale().setVisibleRange(range)
        kdjChart?.timeScale().setVisibleRange(range)
        bollChart?.timeScale().setVisibleRange(range)
      } catch {
        // ignore
      }
    }
    chart.timeScale().subscribeVisibleTimeRangeChange(sync)
    chart.subscribeCrosshairMove?.((param: any) => {
      const point = param?.point
      const dateKey = parseCrosshairDateKey(param?.time)
      if (!point || !dateKey || !series.klines.length) {
        setHoverTip(prev => (prev.visible ? { visible: false, x: 0, y: 0, row: null } : prev))
        return
      }
      const inBounds =
        point.x >= 0 &&
        point.y >= 0 &&
        point.x <= container.clientWidth &&
        point.y <= container.clientHeight
      if (!inBounds) {
        setHoverTip(prev => (prev.visible ? { visible: false, x: 0, y: 0, row: null } : prev))
        return
      }
      const idx = indexByDate.get(dateKey)
      if (idx == null || idx < 0 || idx >= series.klines.length) {
        setHoverTip(prev => (prev.visible ? { visible: false, x: 0, y: 0, row: null } : prev))
        return
      }

      const k = series.klines[idx]
      const tooltipWidth = 280
      const tooltipHeight = 220
      let x = point.x + 12
      let y = point.y + 12
      if (x + tooltipWidth > container.clientWidth - 6) x = point.x - tooltipWidth - 12
      if (y + tooltipHeight > container.clientHeight - 6) y = point.y - tooltipHeight - 12
      x = Math.max(6, Math.min(x, Math.max(6, container.clientWidth - tooltipWidth - 6)))
      y = Math.max(6, Math.min(y, Math.max(6, container.clientHeight - tooltipHeight - 6)))

      setHoverTip({
        visible: true,
        x,
        y,
        row: {
          date: k.date,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
          ma5: series.ma5[idx],
          ma10: series.ma10[idx],
          ma20: series.ma20[idx],
          macd: series.macd.macd[idx],
          signal: series.macd.signal[idx],
          rsi6: series.rsi6[idx],
          kdjK: series.kdj.k[idx],
          kdjD: series.kdj.d[idx],
          kdjJ: series.kdj.j[idx],
          bollUpper: series.boll.upper[idx],
          bollMid: series.boll.mid[idx],
          bollLower: series.boll.lower[idx],
        },
      })
    })

    const ro = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth })
      if (macdEl) macdChart?.applyOptions({ width: macdEl.clientWidth })
      if (rsiRef.current && rsiChart) rsiChart.applyOptions({ width: rsiRef.current.clientWidth })
      if (kdjRef.current && kdjChart) kdjChart.applyOptions({ width: kdjRef.current.clientWidth })
      if (bollRef.current && bollChart) bollChart.applyOptions({ width: bollRef.current.clientWidth })
    })
    ro.observe(container)
    if (macdEl) ro.observe(macdEl)
    if (rsiRef.current) ro.observe(rsiRef.current)
    if (kdjRef.current) ro.observe(kdjRef.current)
    if (bollRef.current) ro.observe(bollRef.current)

    const total = series.candles.length
    const from = Math.max(0, total - defaultBars)
    const to = Math.max(total - 1, 0)
    chart.timeScale().setVisibleLogicalRange({ from, to })

    // 图表实例只活在这个 effect 里，复位动作以闭包形式登记出去，
    // 外部“重置”按钮改 token 即可回到默认区间，不必重建图表。
    resetViewRef.current = () => {
      chart.timeScale().setVisibleLogicalRange({ from, to })
      macdChart?.timeScale().setVisibleLogicalRange({ from, to })
      rsiChart?.timeScale().setVisibleLogicalRange({ from, to })
      kdjChart?.timeScale().setVisibleLogicalRange({ from, to })
      bollChart?.timeScale().setVisibleLogicalRange({ from, to })
    }
    return () => {
      resetViewRef.current = null
      ro.disconnect()
      try {
        chart.remove()
      } catch {
        // ignore
      }
      try {
        macdChart?.remove()
      } catch {
        // ignore
      }
      try {
        rsiChart?.remove()
      } catch {
        // ignore
      }
      try {
        kdjChart?.remove()
      } catch {
        // ignore
      }
      try {
        bollChart?.remove()
      } catch {
        // ignore
      }
    }
  }, [series, lwReady, showRsi, showKdj, showBoll, indexByDate, interval, palette, markerTexts])

  return (
    <div className={props.hideToolbar ? '' : 'card p-4 md:p-5'}>
      {!props.hideToolbar && (
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 mb-3">
        <div className="text-[13px] font-semibold text-foreground">{tr('title')}</div>
        <div className="flex items-center gap-2 flex-wrap">
          <Button variant={showRsi ? 'default' : 'secondary'} size="sm" className="h-8 px-2.5" onClick={() => toggleIndicator('rsi')}>
            {tr('rsi')}
          </Button>
          <Button variant={showKdj ? 'default' : 'secondary'} size="sm" className="h-8 px-2.5" onClick={() => toggleIndicator('kdj')}>
            {tr('kdj')}
          </Button>
          <Button variant={showBoll ? 'default' : 'secondary'} size="sm" className="h-8 px-2.5" onClick={() => toggleIndicator('boll')}>
            {tr('boll')}
          </Button>
          <div className="inline-flex rounded-lg border border-border/60 bg-accent/20 p-0.5">
            {([
              { value: '1d', label: tr('intervals.day') },
              { value: '1w', label: tr('intervals.week') },
              { value: '1m', label: tr('intervals.month') },
            ] as const).map(item => (
              <button
                key={item.value}
                type="button"
                className={`h-7 min-w-[44px] rounded-md px-2.5 text-[12px] transition-colors ${
                  interval === item.value
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground hover:bg-accent/60'
                }`}
                onClick={() => {
                  setIntervalValue(item.value)
                  props.onIntervalChange?.(item.value)
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
          <Button variant="secondary" size="sm" className="h-8" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{tr('refresh')}</span>
          </Button>
        </div>
      </div>
      )}

      {error ? (
        <div className="text-[12px] text-rose-600 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2 mb-3">
          {error}
        </div>
      ) : null}

      {!lwReady && libError ? (
        <div className="text-[12px] text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2 mb-3">
          {tr('libraryFailed')}
        </div>
      ) : null}

      {showSkeleton ? (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mb-3 animate-pulse">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="rounded-lg bg-accent/20 px-2.5 py-2">
              <div className="h-3 w-14 bg-accent/60 rounded" />
              <div className="h-3 w-16 bg-accent/60 rounded mt-2" />
            </div>
          ))}
        </div>
      ) : latestMetrics ? (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mb-3">
          <div className="rounded-lg bg-accent/20 px-2.5 py-2 text-[11px]"><span className="text-muted-foreground">{tr('metrics.latest')}</span> <span className="font-mono ml-1">{latestMetrics.last.close.toFixed(2)}</span></div>
          <div className="rounded-lg bg-accent/20 px-2.5 py-2 text-[11px]"><span className="text-muted-foreground">{tr('metrics.change')}</span> <span className={`font-mono ml-1 ${marketSignTextClass(latestMetrics.changePct)}`}>{latestMetrics.changePct >= 0 ? '+' : ''}{latestMetrics.changePct.toFixed(2)}%</span></div>
          <div className="rounded-lg bg-accent/20 px-2.5 py-2 text-[11px]"><span className="text-muted-foreground">{tr('metrics.amplitude')}</span> <span className="font-mono ml-1">{latestMetrics.ampPct.toFixed(2)}%</span></div>
          <div className="rounded-lg bg-accent/20 px-2.5 py-2 text-[11px]"><span className="text-muted-foreground">{tr('metrics.range')}</span> <span className="font-mono ml-1">{latestMetrics.maxHigh.toFixed(2)}/{latestMetrics.minLow.toFixed(2)}</span></div>
          <div className="rounded-lg bg-accent/20 px-2.5 py-2 text-[11px]"><span className="text-muted-foreground">{tr('metrics.averageVolume')}</span> <span className="font-mono ml-1">{english ? `${(latestMetrics.avgVol / 1000).toFixed(1)}K` : tr('tenThousand', { value: (latestMetrics.avgVol / 10000).toFixed(1) })}</span></div>
        </div>
      ) : null}
      <div className="relative">
        {showSkeleton ? (
          <div className="w-full h-[368px] rounded-xl overflow-hidden border border-border/50 p-3 animate-pulse">
            <div className="h-full w-full rounded-lg bg-accent/20" />
          </div>
        ) : (
          <div ref={containerRef} className="w-full h-[368px] rounded-xl overflow-hidden border border-border/50" />
        )}
        {hoverTip.visible && hoverTip.row ? (
          <div
            className="pointer-events-none absolute z-10 w-[280px] rounded-lg border border-border/60 bg-card/95 px-3 py-2 shadow-lg backdrop-blur-[2px]"
            style={{ left: `${hoverTip.x}px`, top: `${hoverTip.y}px` }}
          >
            <div className="text-[11px] text-foreground font-medium mb-1.5">{hoverTip.row.date}</div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span>{tr('hover.open')} <span className="font-mono text-foreground">{hoverTip.row.open.toFixed(2)}</span></span>
              <span>{tr('hover.close')} <span className="font-mono text-foreground">{hoverTip.row.close.toFixed(2)}</span></span>
              <span>{tr('hover.high')} <span className="font-mono text-foreground">{hoverTip.row.high.toFixed(2)}</span></span>
              <span>{tr('hover.low')} <span className="font-mono text-foreground">{hoverTip.row.low.toFixed(2)}</span></span>
              <span>{tr('hover.ma5')} <span className="font-mono text-foreground">{hoverTip.row.ma5 != null ? hoverTip.row.ma5.toFixed(2) : '--'}</span></span>
              <span>{tr('hover.ma10')} <span className="font-mono text-foreground">{hoverTip.row.ma10 != null ? hoverTip.row.ma10.toFixed(2) : '--'}</span></span>
              <span>{tr('hover.ma20')} <span className="font-mono text-foreground">{hoverTip.row.ma20 != null ? hoverTip.row.ma20.toFixed(2) : '--'}</span></span>
              <span>{tr('hover.macd')} <span className="font-mono text-foreground">{hoverTip.row.macd != null ? hoverTip.row.macd.toFixed(3) : '--'}</span></span>
              <span>{tr('hover.signal')} <span className="font-mono text-foreground">{hoverTip.row.signal != null ? hoverTip.row.signal.toFixed(3) : '--'}</span></span>
              <span>{tr('hover.rsi')} <span className="font-mono text-foreground">{hoverTip.row.rsi6 != null ? hoverTip.row.rsi6.toFixed(1) : '--'}</span></span>
              <span>{tr('hover.k')} <span className="font-mono text-foreground">{hoverTip.row.kdjK != null ? hoverTip.row.kdjK.toFixed(1) : '--'}</span></span>
              <span>{tr('hover.d')} <span className="font-mono text-foreground">{hoverTip.row.kdjD != null ? hoverTip.row.kdjD.toFixed(1) : '--'}</span></span>
              <span>{tr('hover.j')} <span className="font-mono text-foreground">{hoverTip.row.kdjJ != null ? hoverTip.row.kdjJ.toFixed(1) : '--'}</span></span>
              <span>{tr('hover.bollUpper')} <span className="font-mono text-foreground">{hoverTip.row.bollUpper != null ? hoverTip.row.bollUpper.toFixed(2) : '--'}</span></span>
              <span>{tr('hover.bollMid')} <span className="font-mono text-foreground">{hoverTip.row.bollMid != null ? hoverTip.row.bollMid.toFixed(2) : '--'}</span></span>
              <span>{tr('hover.bollLower')} <span className="font-mono text-foreground">{hoverTip.row.bollLower != null ? hoverTip.row.bollLower.toFixed(2) : '--'}</span></span>
            </div>
          </div>
        ) : null}
      </div>
      <div className="mt-3 grid grid-cols-1 gap-3">
        <div>
          <div className="text-[11px] text-muted-foreground mb-1">
            {tr('momentum', {
              rsi: showRsi ? tr('momentumRsi') : '',
              kdj: showKdj ? tr('momentumKdj') : '',
              boll: showBoll ? tr('momentumBoll') : '',
            })}
          </div>
          <div className="text-[11px] text-muted-foreground mb-2 rounded-lg bg-accent/15 border border-border/40 px-2.5 py-1.5">
            {tr('help')}
          </div>
          {showSkeleton ? (
            <div className="w-full h-[180px] rounded-xl overflow-hidden border border-border/50 animate-pulse">
              <div className="h-full w-full bg-accent/20" />
            </div>
          ) : (
            <>
              <IndicatorGroup
                title={tr('groups.macd.title')}
                description={tr('groups.macd.description')}
                status={renderGroupStatus(groupStatuses.macd)}
                legend={[
                  { label: tr('lines.dif'), hint: tr('lines.difHint'), color: MACD_COLORS.dif },
                  { label: tr('lines.dea'), hint: tr('lines.deaHint'), color: MACD_COLORS.dea },
                  { label: tr('lines.macdHist'), hint: tr('lines.macdHistHint'), color: marketColorWithAlpha(palette.up.bright, 0.9) },
                ]}
              >
                <div ref={macdRef} className="w-full h-[180px] rounded-xl overflow-hidden border border-border/50" />
              </IndicatorGroup>
              {showRsi && (
                <IndicatorGroup
                  title={tr('groups.rsi.title')}
                  description={tr('groups.rsi.description')}
                  status={renderGroupStatus(groupStatuses.rsi)}
                  legend={[{ label: tr('lines.rsi6'), hint: tr('lines.rsi6Hint'), color: RSI_COLOR }]}
                >
                  <div ref={rsiRef} className="w-full h-[110px] rounded-xl overflow-hidden border border-border/50" />
                </IndicatorGroup>
              )}
              {showKdj && (
                <IndicatorGroup
                  title={tr('groups.kdj.title')}
                  description={tr('groups.kdj.description')}
                  status={renderGroupStatus(groupStatuses.kdj)}
                  legend={[
                    { label: tr('lines.k'), hint: tr('lines.kHint'), color: KDJ_COLORS.k },
                    { label: tr('lines.d'), hint: tr('lines.dHint'), color: KDJ_COLORS.d },
                    { label: tr('lines.j'), hint: tr('lines.jHint'), color: KDJ_COLORS.j },
                  ]}
                >
                  <div ref={kdjRef} className="w-full h-[110px] rounded-xl overflow-hidden border border-border/50" />
                </IndicatorGroup>
              )}
              {showBoll && (
                <IndicatorGroup
                  title={tr('groups.boll.title')}
                  description={tr('groups.boll.description')}
                  status={renderGroupStatus(groupStatuses.boll)}
                  legend={[
                    { label: tr('lines.bollUpper'), hint: tr('lines.bollUpperHint'), color: BOLL_COLORS.upper },
                    { label: tr('lines.bollMid'), hint: tr('lines.bollMidHint'), color: BOLL_COLORS.mid },
                    { label: tr('lines.bollLower'), hint: tr('lines.bollLowerHint'), color: BOLL_COLORS.lower },
                    { label: tr('lines.close'), hint: tr('lines.closeHint'), color: BOLL_COLORS.close },
                  ]}
                >
                  <div ref={bollRef} className="w-full h-[130px] rounded-xl overflow-hidden border border-border/50" />
                </IndicatorGroup>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
