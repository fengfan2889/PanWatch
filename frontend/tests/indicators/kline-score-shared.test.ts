import { describe, expect, it } from 'vitest'
import { buildKlineSuggestion } from '@/lib/kline-scorer'
import type { KlineSummaryData } from '@panwatch/biz-ui/components/kline-summary-dialog'
import sharedCases from '../../../tests/fixtures/kline_score_shared.json'

const tr = (key: string) => key

describe('前后端共享评分 fixture', () => {
  it.each(sharedCases)('用例 $input 得分与明细一致', (item) => {
    const suggestion = buildKlineSuggestion(
      item.input as KlineSummaryData,
      false,
      tr,
    )

    expect(suggestion.score).toBe(item.score)
    expect(suggestion.action).toBe(item.action)
    expect(
      suggestion.evidence.map((evidence) => ({
        key: evidence.text.replace(/^items\./, ''),
        delta: evidence.delta,
      })),
    ).toEqual(item.evidence)
  })
})
