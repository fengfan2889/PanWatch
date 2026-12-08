import { describe, expect, it } from 'vitest'
import { buildKlineSuggestion } from '@/lib/kline-scorer'
import { localizeAgentDescription, localizeAgentName } from '@/i18n/agent-labels'
import { mapLoggerName } from '@/lib/logger-map'
import { levelTone, localizeTechnicalStatus, rsiTone } from '@panwatch/biz-ui/components/kline-indicators'
import { bizUi as enBizUi } from '@/i18n/locales/en-US/biz-ui'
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
})
