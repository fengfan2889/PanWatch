/**
 * 原始成交流水的 FIFO/LIFO 配对与已实现盈亏计算。
 *
 * 交易历史弹窗和实操盘明细 Tab 共用这份实现，避免两处算法漂移。
 * 口径与后端 matching.py 一致：按流水时间正序配对，买入/卖出手续费按消耗比例摊入，
 * 盈亏与成本价保留 4 位小数。
 */

export type TradeFeeDetail = {
  stamp_duty?: number
  commission?: number
  handling_fee?: number
  regulatory_fee?: number
  settlement_fee?: number
  transfer_fee?: number
  other_fee?: number
}

/** 一笔原始成交（买入或卖出）。seq 为同日顺序，原始流水用 id。 */
export type TradeFlowTx = {
  key: string
  seq: number
  date: string
  direction: 'buy' | 'sell'
  price: number
  qty: number
  /** 券商流水的实际收付金额：买入含费用、卖出已扣费用 */
  amount: number
  fees: number
  feeDetail?: TradeFeeDetail | null
}

/** 配对后的一行流水。 */
export type TradeFlowRow = TradeFlowTx & {
  pnl?: number
  pnlPct?: number
  /** 买入且未被卖出消耗 = 当前持仓的一部分 */
  open: boolean
  /** 该买入批次尚未卖出的股数，仅 open 行有值 */
  remaining?: number
  /** 该买入批次已被卖出的股数，仅 buy 行有值；未卖出时为 0 */
  soldQty?: number
}

/** 买卖配对关系，用于在列表左侧画连线。 */
export type TradeLink = { buyKey: string; sellKey: string; pnl: number }

export type TradeFlowResult = {
  rows: TradeFlowRow[]
  links: TradeLink[]
  openQty: number
  openCost: number
}

export function matchFlow(txs: TradeFlowTx[], method: 'fifo' | 'lifo'): TradeFlowResult {
  // 同日多笔按流水顺序，和后端 rebuild() 的 trade_date + id 排序一致
  const sorted = [...txs].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    return a.seq - b.seq
  })
  const lots: { key: string; qty: number; remaining: number; sold: number; price: number; fees: number }[] = []
  const soldByKey = new Map<string, number>()
  const rows: TradeFlowRow[] = []
  const links: TradeLink[] = []

  for (const t of sorted) {
    if (t.qty <= 0) continue

    if (t.direction === 'buy') {
      lots.push({ key: t.key, qty: t.qty, remaining: t.qty, sold: 0, price: t.price, fees: t.fees })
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
      lot.sold += take
      soldByKey.set(lot.key, lot.sold)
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
    // 记下剩余股数：这批可能已被卖掉一部分，按现价估算卖出盈亏必须用剩余量
    if (row) { row.open = true; row.remaining = lot.remaining }
  }

  // 买入批次可能被多次卖出消耗，汇总已卖出数供明细 Tab 在数量后展示
  for (const row of rows) {
    if (row.direction === 'buy') row.soldQty = soldByKey.get(row.key) || 0
  }

  // 剩余持仓成本按剩下的批次算——必须和已实现盈亏同一口径，
  // 否则「卖出的成本 + 剩余的成本」对不上买入总额，累计盈亏会凭空多一块亏损
  const left = lots.filter(l => l.remaining > 0)
  const openQty = left.reduce((s, l) => s + l.remaining, 0)
  const openCost = openQty
    ? Math.round((left.reduce((s, l) => s + l.price * l.remaining + (l.qty ? l.fees * (l.remaining / l.qty) : 0), 0) / openQty) * 10000) / 10000
    : 0
  return { rows, links, openQty, openCost }
}
