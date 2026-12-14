/**
 * 资金流水的 LIFO/FIFO 配对与逐笔累计差。
 *
 * 与交易历史的 matchFlow 分开：资金流水只有金额，没有价格/数量/费用，
 * 且必须按账户独立配对，否则不同账户的余额会被错误地串在一起。
 * 页面划线默认用 LIFO（后进先出）：转出只消耗自己之前（时间更早）最近一笔未用完的转入。
 * 转出不向前（后续转入）借金额：所有线都自上而下，不会出现交叉。
 * 之前无可用转入或仍有缺口时，该转出记入 orphanOutKeys，页面画一条向下的悬空线。
 */

export interface CashFlowLinkInput {
  id: number
  account_id: number
  direction: 'in' | 'out'
  amount: number
  occurred_at: string
}

/** 一笔转出消耗某笔转入的金额，用于画配对线。 */
export interface CashFlowLink {
  inKey: string
  outKey: string
  accountId: number
  amount: number
}

export interface CashFlowMatchResult {
  /** 按时间正序累计到该行为止的「转入−转出」。 */
  runningByKey: Map<string, number>
  links: CashFlowLink[]
  /** 尚未被任何转出消耗的转入总额。 */
  unmatchedIn: number
  /** 在自己之前找不到足额转入的转出行 key，用于画向下的悬空线。 */
  orphanOutKeys: string[]
}

type Lot = {
  key: string
  index: number
  remainingCents: number
}

export const cashFlowKey = (id: number) => `cf-${id}`

const toCents = (amount: number) => Math.round(amount * 100)

/**
 * 按时间正序、同一账户内配对。method 为 ``lifo`` 时转出优先消耗最近的转入。
 *
 * 转出只在自己之前找转入，不向前借：所有连线自上而下，不会交叉。
 * 之前没有足额转入时，该转出记入 orphanOutKeys 由页面画悬空向下线。
 * 累计差始终按时间正序算，不受配对方向影响。
 * 入账金额按分累计，避免浮点误差让「逐笔累计差」出现 0.01 的漂移。
 */
export function matchCashFlows(
  flows: CashFlowLinkInput[],
  method: 'fifo' | 'lifo' = 'lifo',
): CashFlowMatchResult {
  const sorted = [...flows].sort((a, b) => {
    if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? -1 : 1
    return a.id - b.id
  })

  // 每笔转入只有一个批次对象，被过去的转出提前借用后，到达自身行时只把剩余额放回队列。
  const lotsByAccount = new Map<number, Lot[]>()
  const lotByIndex = new Map<number, Lot>()
  sorted.forEach((flow, index) => {
    if (flow.direction !== 'in') return
    const lot: Lot = {
      key: cashFlowKey(flow.id),
      index,
      remainingCents: toCents(flow.amount),
    }
    lotByIndex.set(index, lot)
    const lots = lotsByAccount.get(flow.account_id) || []
    lots.push(lot)
    lotsByAccount.set(flow.account_id, lots)
  })

  // 队列只放「已发生且仍有剩余」的转入，按发生顺序排列，供 LIFO 取队尾。
  const queues = new Map<number, Lot[]>()
  const runningByKey = new Map<string, number>()
  const links: CashFlowLink[] = []
  const orphanOutKeys: string[] = []
  let runningCents = 0

  const consume = (lot: Lot, outKey: string, accountId: number, need: number): number => {
    const take = Math.min(need, lot.remainingCents)
    links.push({ inKey: lot.key, outKey, accountId, amount: take / 100 })
    lot.remainingCents -= take
    return need - take
  }

  for (let index = 0; index < sorted.length; index += 1) {
    const flow = sorted[index]
    const key = cashFlowKey(flow.id)
    const delta = toCents(flow.amount) * (flow.direction === 'in' ? 1 : -1)
    runningCents += delta
    runningByKey.set(key, runningCents / 100)

    if (flow.direction === 'in') {
      const lot = lotByIndex.get(index)
      // 剩余为 0 说明已被之前的转出借用完，不再放回队列重复消耗。
      if (lot && lot.remainingCents > 0) {
        const queue = queues.get(flow.account_id) || []
        queue.push(lot)
        queues.set(flow.account_id, queue)
      }
      continue
    }

    let need = toCents(flow.amount)
    const queue = queues.get(flow.account_id) || []
    while (need > 0 && queue.length) {
      // LIFO 取队尾（最近的转入），FIFO 取队首；一笔转入被多次消耗时逐次扣减剩余额
      const idx = method === 'fifo' ? 0 : queue.length - 1
      need = consume(queue[idx], key, flow.account_id, need)
      if (queue[idx].remainingCents <= 0) queue.splice(idx, 1)
    }
    queues.set(flow.account_id, queue)

    // 不向前借：之前没有足额转入的缺口留给页面画悬空向下线。
    if (need > 0) orphanOutKeys.push(key)
  }

  const unmatchedIn = [...lotsByAccount.values()]
    .flat()
    .reduce((sum, lot) => sum + lot.remainingCents, 0) / 100

  return { runningByKey, links, unmatchedIn, orphanOutKeys }
}
