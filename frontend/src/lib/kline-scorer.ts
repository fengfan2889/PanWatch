import type { KlineSummaryData } from '@panwatch/biz-ui/components/kline-summary-dialog'

export type Action = 'buy' | 'add' | 'reduce' | 'sell' | 'hold' | 'watch' | 'avoid'

export interface KlineEvidenceItem {
  text: string
  details?: string
  delta: number
  tag?: string
}

export interface KlineScoreSuggestion {
  action: Action
  action_label: string
  signal: string
  score: number
  evidence: KlineEvidenceItem[]
  tags: string[]
}

export type KlineTranslate = (key: string, options?: Record<string, unknown>) => string

export function buildKlineSuggestion(s: KlineSummaryData, holding: boolean | undefined, tr: KlineTranslate): KlineScoreSuggestion {
  let score = 0
  const items: KlineEvidenceItem[] = []
  const tags: string[] = []

  const addItem = (key: string, delta: number = 0, tagKey?: string) => {
    const text = tr(`items.${key}`)
    const tag = tagKey ? tr(`tags.${tagKey}`) : undefined
    items.push({ text, delta, tag })
    score += delta
    if (tag) tags.push(tag)
  }

  // Trend
  if (s.trend?.includes('多头')) {
    addItem('trendBull', 2, 'bullish')
  } else if (s.trend?.includes('空头')) {
    addItem('trendBear', -2, 'bearish')
  } else if (s.trend?.includes('交织')) {
    addItem('trendMixed')
  }

  // MACD：三组互斥，优先级 交叉事件 > 柱体方向 > 柱体反转
  if (s.macd_status?.includes('金叉')) {
    addItem('macdGolden', 2, 'macdGolden')
  } else if (s.macd_status?.includes('死叉')) {
    addItem('macdDeath', -2, 'macdDeath')
  } else if (s.macd_hist_trend === '上行') {
    addItem('macdHistUp', 1)
  } else if (s.macd_hist_trend === '下行') {
    addItem('macdHistDown', -1)
  // 上行反转是见顶回落，下行反转是见底回升；只有没有明确柱体方向时才用反转
  } else if (s.macd_hist_reversal === '上行反转') {
    addItem('macdHistReversalUp', -1)
  } else if (s.macd_hist_reversal === '下行反转') {
    addItem('macdHistReversalDown', 1)
  }

  // RSI
  if (s.rsi_status?.includes('超卖')) {
    addItem('rsiOversold', 1, 'rsiOversold')
  } else if (s.rsi_status?.includes('偏强')) {
    addItem('rsiStrong', 1, 'rsiStrong')
  } else if (s.rsi_status?.includes('超买')) {
    addItem('rsiOverbought', -1, 'rsiOverbought')
  } else if (s.rsi_status?.includes('偏弱')) {
    addItem('rsiWeak', -1, 'rsiWeak')
  } else if (s.rsi_status?.includes('中性')) {
    addItem('rsiNeutral')
  }

  // KDJ：三组互斥，优先级 交叉事件 > 开口变化 > 开口反转；
  // 交叉只在当日与次日有效（后端窗口 1 日），避免陈旧交叉重复计分
  if (s.kdj_cross === '金叉') {
    addItem('kdjGolden', 1, 'kdjGolden')
  } else if (s.kdj_cross === '死叉') {
    addItem('kdjDeath', -1, 'kdjDeath')
  } else if (s.kdj_spread_trend && typeof s.kdj_spread === 'number') {
    const bullish = s.kdj_spread >= 0
    if (s.kdj_spread_trend === '开口扩大') {
      addItem(bullish ? 'kdjSpreadExpandBull' : 'kdjSpreadExpandBear', bullish ? 1 : -1)
    } else {
      addItem(bullish ? 'kdjSpreadContractBull' : 'kdjSpreadContractBear', bullish ? -1 : 1)
    }
  } else if (s.kdj_spread_reversal === '顶部反转') {
    // 开口冲高后连续收缩＝动能衰减，触底后连续放大＝动能重新聚集
    addItem('kdjSpreadTopReversal', -1, 'kdjTopReversal')
  } else if (s.kdj_spread_reversal === '底部反转') {
    addItem('kdjSpreadBottomReversal', 1, 'kdjBottomReversal')
  }

  // BOLL：突破/跌破优先，通道内再按中轨趋势计分，避免重复。
  // 方向用均值回归语义：2σ 外属于超买/超卖，与 RSI、支撑压力同向；
  // 若按趋势跟随（突破上轨 +1），会与"接近压力 -1"在 80%+ 的突破日互相抵消。
  if (s.boll_status?.includes('突破上轨')) {
    addItem('bollUpper', -1, 'bollUpper')
  } else if (s.boll_status?.includes('跌破下轨')) {
    addItem('bollLower', 1, 'bollLower')
  } else if (s.boll_trend === '上行趋势') {
    addItem('bollUpTrend', 1)
  } else if (s.boll_trend === '下行趋势') {
    addItem('bollDownTrend', -1)
  }

  // Volume
  if (s.volume_trend?.includes('放量')) {
    addItem('volumeUp', 1, 'volumeUp')
  } else if (s.volume_trend?.includes('缩量')) {
    addItem('volumeDown', -1, 'volumeDown')
  }

  // Support / Resistance proximity
  if (s.last_close != null && s.support != null && s.support > 0) {
    if (s.last_close <= s.support * 1.02) {
      addItem('nearSupport', 1, 'nearSupport')
    }
  }
  if (s.last_close != null && s.resistance != null && s.resistance > 0) {
    if (s.last_close >= s.resistance * 0.98) {
      addItem('nearResistance', -1, 'nearResistance')
    }
  }

  const holdingFlag = holding === true
  let action: Action
  if (holdingFlag) {
    if (score >= 3) action = 'add'
    else if (score >= 1) action = 'hold'
    else if (score <= -3) action = 'sell'
    else if (score <= -1) action = 'reduce'
    else action = 'watch'
  } else {
    if (score >= 3) action = 'buy'
    else if (score <= -2) action = 'avoid'
    else action = 'watch'
  }

  const uniqTags = Array.from(new Set(tags))
  const signal = uniqTags.length > 0 ? uniqTags.join(' / ') : tr('neutralSignal')

  return {
    action,
    action_label: tr(`actions.${action}`),
    signal,
    score,
    evidence: items,
    tags: uniqTags,
  }
}
