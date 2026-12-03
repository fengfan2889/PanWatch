/**
 * A 股交易费用口径（招商证券实测）。
 *
 * 三个地方共用这一套，避免各写一份导致数字对不上：
 *   - 记一笔弹窗：录入时自动算费用
 *   - 历史交易：按现价估算卖出盈亏
 *
 * 规则（费率用百分数表示，0.05 就是 0.05%）：
 *   印花税  0.05%   仅卖出
 *   佣金    万3.5
 *   经手费  0.00341%
 *   证管费  0.002%
 *   过户费  0.001%
 *   佣金 + 经手费 + 证管费 + 过户费 合计不足 5 元时，由佣金补足到 5 元
 *   （这就是券商账单里"最低收 5 块"的实际含义，不是佣金单独 5 块）
 */

export type FeeRates = {
  commissionRate: string  // 百分号，默认万3.5 = 0.035%
  minCommission: string   // 佣金类合计最低收费（元）
  handlingRate: string    // 百分号
  regulatoryRate: string  // 百分号
  transferRate: string    // 百分号
  stampRate: string       // 百分号，仅卖出
}

export const DEFAULT_FEE_RATES: FeeRates = {
  commissionRate: '0.035',
  minCommission: '5.00',
  handlingRate: '0.00341',
  regulatoryRate: '0.002',
  transferRate: '0.001',
  stampRate: '0.05',
}

export type FeeParts = {
  stampDuty: number
  commission: number
  handlingFee: number
  regulatoryFee: number
  settlementFee: number
  transferFee: number
  otherFee: number
}

export const EMPTY_FEE_PARTS: FeeParts = {
  stampDuty: 0,
  commission: 0,
  handlingFee: 0,
  regulatoryFee: 0,
  settlementFee: 0,
  transferFee: 0,
  otherFee: 0,
}

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100
const pct = (v: string) => Number(v || 0) / 100

/** 按成交金额算费用分项；turnover <= 0 时全为 0 */
export function calcFees(
  turnover: number,
  direction: 'buy' | 'sell',
  rates: FeeRates = DEFAULT_FEE_RATES,
): FeeParts {
  if (!(turnover > 0)) return { ...EMPTY_FEE_PARTS }

  const handlingFee = round2(turnover * pct(rates.handlingRate))
  const regulatoryFee = round2(turnover * pct(rates.regulatoryRate))
  const transferFee = round2(turnover * pct(rates.transferRate))
  const commissionRaw = turnover * pct(rates.commissionRate)
  const minTotal = Number(rates.minCommission || 0)
  const commissionFloor = Math.max(0, minTotal - handlingFee - regulatoryFee - transferFee)
  const commission = round2(Math.max(commissionRaw, commissionFloor))
  const stampDuty = direction === 'sell' ? round2(turnover * pct(rates.stampRate)) : 0

  return {
    stampDuty,
    commission,
    handlingFee,
    regulatoryFee,
    settlementFee: 0,
    transferFee,
    otherFee: 0,
  }
}

export function feePartsTotal(parts: FeeParts): number {
  return round2(
    parts.stampDuty + parts.commission + parts.handlingFee + parts.regulatoryFee
    + parts.settlementFee + parts.transferFee + parts.otherFee,
  )
}
