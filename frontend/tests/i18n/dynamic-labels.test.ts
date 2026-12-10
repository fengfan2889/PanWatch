import { describe, expect, it } from 'vitest'
import { buildKlineSuggestion } from '@/lib/kline-scorer'
import { localizeAgentDescription, localizeAgentName } from '@/i18n/agent-labels'
import { mapLoggerName } from '@/lib/logger-map'
import { levelTone, localizeTechnicalStatus, rsiTone } from '@panwatch/biz-ui/components/kline-indicators'
import { bizUi as enBizUi } from '@/i18n/locales/en-US/biz-ui'
import { bizUi as zhBizUi } from '@/i18n/locales/zh-CN/biz-ui'
import { configuration as enConfiguration } from '@/i18n/locales/en-US/configuration'

function translator(resource: unknown) {
  return (key: string) => {
    let value: unknown = resource
    for (const part of key.split('.')) value = (value as Record<string, unknown>)[part]
    return String(value)
  }
}

describe('dynamic interface labels', () => {
  it('builds local technical signals in the active language', () => {
    const tr = translator(enBizUi.kline)
    const result = buildKlineSuggestion({
      trend: '多头排列',
      macd_status: '金叉',
      macd_hist: 0.2,
      macd_hist_trend: '上行',
      rsi_status: '偏强',
    }, false, tr)

    expect(result.action).toBe('buy')
    expect(result.action_label).toBe('Buy')
    expect(result.signal).toContain('Bullish MAs')
    expect(result.evidence.every(item => !/[\u4e00-\u9fff]/.test(item.text))).toBe(true)
  })

  it('scores MACD histogram direction instead of its zero-axis sign', () => {
    const tr = translator(enBizUi.kline)
    const falling = buildKlineSuggestion({ macd_hist: 0.8, macd_hist_trend: '下行' }, false, tr)
    expect(falling.score).toBe(-1)
    expect(falling.evidence.some(item => item.text.includes('falling'))).toBe(true)

    const rising = buildKlineSuggestion({ macd_hist: -0.3, macd_hist_trend: '上行' }, false, tr)
    expect(rising.score).toBe(1)
    expect(rising.evidence.some(item => item.text.includes('rising'))).toBe(true)
  })

  it('scores histogram reversals with opposite signs', () => {
    const tr = translator(enBizUi.kline)
    const peak = buildKlineSuggestion({ macd_hist_reversal: '上行反转' }, false, tr)
    expect(peak.score).toBe(-1)
    expect(peak.evidence.some(item => item.text.includes('upside reversal'))).toBe(true)

    const trough = buildKlineSuggestion({ macd_hist_reversal: '下行反转' }, false, tr)
    expect(trough.score).toBe(1)
    expect(trough.evidence.some(item => item.text.includes('downside reversal'))).toBe(true)
  })

  it('localizes backend technical statuses before they enter English AI context', () => {
    const tr = translator(enBizUi.kline)
    expect(localizeTechnicalStatus('多头排列', tr)).toBe('Bullish alignment')
    expect(localizeTechnicalStatus('MACD 死叉', tr)).toBe('Death cross')
    expect(localizeTechnicalStatus('DIF在DEA上方', tr)).toBe('DIF above DEA')
    expect(localizeTechnicalStatus('上行反转', tr)).toBe('MACD histogram upside reversal')
    expect(localizeTechnicalStatus('放量', tr)).toBe('High volume')
  })

  it('colors oversold red and overbought green to match scoring', () => {
    expect(rsiTone('超卖')).toBe('bullish')
    expect(rsiTone('超买')).toBe('bearish')
    expect(rsiTone('中性')).toBe('neutral')
  })

  it('colors support red and resistance green to match scoring', () => {
    expect(levelTone('support')).toBe('bullish')
    expect(levelTone('resistance')).toBe('bearish')
  })

  it('prefers a fresh KDJ cross over spread and ignores stale status', () => {
    const tr = translator(enBizUi.kline)
    const freshGolden = buildKlineSuggestion(
      { kdj_cross: '金叉', kdj_spread: -8, kdj_spread_trend: '开口扩大' },
      false,
      tr,
    )
    expect(freshGolden.score).toBe(1)
    expect(freshGolden.evidence.some(item => item.text.includes('KDJ golden cross'))).toBe(true)

    const freshDeath = buildKlineSuggestion(
      { kdj_cross: '死叉', kdj_spread: 8, kdj_spread_trend: '开口扩大' },
      false,
      tr,
    )
    expect(freshDeath.score).toBe(-1)

    const stale = buildKlineSuggestion({ kdj_status: '金叉', kdj_alignment: 'K在D上方' }, false, tr)
    expect(stale.score).toBe(0)

    const bullContract = buildKlineSuggestion(
      { kdj_spread: 8, kdj_spread_trend: '开口收缩' },
      false,
      tr,
    )
    expect(bullContract.score).toBe(-1)
    expect(bullContract.evidence.some(item => item.text.includes('bullish spread narrowing'))).toBe(true)
  })

  it('scores BOLL trend only when there is no breakout or breakdown', () => {
    const tr = translator(enBizUi.kline)
    expect(buildKlineSuggestion({ boll_trend: '上行趋势' }, false, tr).score).toBe(1)
    expect(buildKlineSuggestion({ boll_trend: '下行趋势' }, false, tr).score).toBe(-1)

    // 2σ 外按均值回归计分：突破上轨过热 -1、跌破下轨超卖 +1，且压过趋势分
    const breakout = buildKlineSuggestion(
      { boll_status: '突破上轨', boll_trend: '下行趋势' },
      false,
      tr,
    )
    expect(breakout.score).toBe(-1)
    expect(breakout.evidence.some(item => item.text.includes('upper band'))).toBe(true)

    const breakdown = buildKlineSuggestion(
      { boll_status: '跌破下轨', boll_trend: '上行趋势' },
      false,
      tr,
    )
    expect(breakdown.score).toBe(1)
    expect(breakdown.evidence.some(item => item.text.includes('lower band'))).toBe(true)
  })

  it('localizes known Agent catalog fields while preserving custom Agents', () => {
    const tr = translator(enConfiguration)
    expect(localizeAgentName('daily_report', '收盘复盘', tr)).toBe('Closing review')
    expect(localizeAgentDescription('daily_report', '旧说明', tr)).toContain('daily closing report')
    expect(localizeAgentName('custom_agent', 'My Agent', tr)).toBe('My Agent')
  })

  it('localizes logger names from stable module identifiers', () => {
    expect(mapLoggerName('src.agents.daily_report.worker', 'en-US')).toBe('Closing review')
    expect(mapLoggerName('src.core.scheduler', 'zh-CN')).toBe('调度器')
  })

  it('provides BOLL group titles and line hints in both languages', () => {
    expect(zhBizUi.interactiveKline.groups.boll.title).toContain('BOLL')
    expect(zhBizUi.interactiveKline.lines.bollUpperHint).toContain('2σ')
    expect(enBizUi.interactiveKline.groups.boll.description).toContain('20-day MA')
    expect(enBizUi.interactiveKline.lines.bollLowerHint).toContain('2σ')
    expect(zhBizUi.interactiveKline.groups.boll.states.breakdown).toBe('跌破下轨')
    expect(zhBizUi.interactiveKline.lines.close).toBe('收盘价')
    expect(enBizUi.interactiveKline.groups.boll.states.breakout).toBe('Above upper band')
    expect(zhBizUi.interactiveKline.statuses.kdjGolden).toBe('KDJ金叉')
    expect(enBizUi.interactiveKline.statuses.difBelowDea).toBe('DIF below DEA')
    expect(zhBizUi.interactiveKline.statuses.histReversalUp).toBe('柱体上行反转')
    expect(enBizUi.interactiveKline.statuses.spreadContract).toBe('Spread narrowing')
    expect(zhBizUi.kline.items.bollUpTrend).toContain('中轨上行')
    expect(enBizUi.kline.items.bollDownTrend).toContain('Middle band falling')
    expect(zhBizUi.kline.statuses.kdjAbove).toBe('K在D上方')
    expect(enBizUi.interactiveKline.statuses.kdjBelow).toBe('K below D')
  })
})
