import { useEffect, useMemo, useState } from 'react'
import { fetchAPI } from '@panwatch/api/client'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Input } from '@panwatch/base-ui/components/ui/input'
import { Label } from '@panwatch/base-ui/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@panwatch/base-ui/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@panwatch/base-ui/components/ui/dialog'
import { Badge } from '@panwatch/base-ui/components/ui/badge'
import { useToast } from '@panwatch/base-ui/components/ui/toast'
import { DEFAULT_FEE_RATES, calcFees, type FeeRates } from '@/lib/trade-fees'

type LiveAccount = { id: number; name: string }
type StockOption = { id?: number; symbol: string; name: string; market: string }

type FeeField = 'stampDuty' | 'commission' | 'handlingFee' | 'regulatoryFee' | 'settlementFee' | 'transferFee' | 'otherFee'
type FeeValues = Record<FeeField, string>

type FormState = {
  accountId: string
  stockKey: string
  symbol: string
  name: string
  market: string
  direction: 'buy' | 'sell'
  tradeDate: string
  price: string
  quantity: string
} & FeeValues

type RateState = FeeRates

type RateField = keyof RateState

const FEE_FIELDS: readonly (readonly [FeeField, string, string])[] = [
  ['stampDuty', 'stamp_duty', '印花税'],
  ['commission', 'commission', '佣金'],
  ['handlingFee', 'handling_fee', '经手费'],
  ['regulatoryFee', 'regulatory_fee', '证管费'],
  ['settlementFee', 'settlement_fee', '结算费'],
  ['transferFee', 'transfer_fee', '过户费'],
  ['otherFee', 'other_fee', '其他费用'],
]

const RATE_FIELDS: readonly (readonly [RateField, string, string])[] = [
  ['commissionRate', '佣金费率', '%'],
  ['minCommission', '最低收费', '元'],
  ['handlingRate', '经手费率', '%'],
  ['regulatoryRate', '证管费率', '%'],
  ['transferRate', '过户费率', '%'],
  ['stampRate', '印花税率', '%'],
]

/** 用本地时间生成 datetime-local 默认值，避免 UTC 导致日期/时间差 8 小时 */
const localDateTime = () => {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const emptyForm = (initial?: { symbol?: string; name?: string; market?: string }): FormState => ({
  accountId: '',
  stockKey: '__custom__',
  symbol: initial?.symbol || '',
  name: initial?.name || '',
  market: initial?.market || 'CN',
  direction: 'buy',
  tradeDate: localDateTime(),
  price: '',
  quantity: '',
  stampDuty: '',
  commission: '',
  handlingFee: '',
  regulatoryFee: '',
  settlementFee: '',
  transferFee: '',
  otherFee: '',
})

const stockKey = (s: Pick<StockOption, 'symbol' | 'market'>) => `${s.market}:${s.symbol}`

export function ManualTradeDialog({
  open,
  onOpenChange,
  initialSymbol,
  initialName,
  initialMarket,
  initialAccountId,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialSymbol?: string
  initialName?: string
  initialMarket?: string
  initialAccountId?: number | null
  onSaved?: () => void
}) {
  const { toast } = useToast()
  const [accounts, setAccounts] = useState<LiveAccount[]>([])
  const [stocks, setStocks] = useState<StockOption[]>([])
  const [form, setForm] = useState<FormState>(() => emptyForm({ symbol: initialSymbol, name: initialName, market: initialMarket }))
  const [autoFees, setAutoFees] = useState(true)
  const [rates, setRates] = useState<RateState>(DEFAULT_FEE_RATES)

  useEffect(() => {
    if (!open) return
    setForm(emptyForm({ symbol: initialSymbol, name: initialName, market: initialMarket }))
    setAutoFees(true)
    setRates(DEFAULT_FEE_RATES)
    void Promise.all([
      fetchAPI<{ accounts: LiveAccount[] }>('/live-trading/accounts').catch(() => ({ accounts: [] })),
      fetchAPI<StockOption[]>('/stocks').catch(() => []),
    ]).then(([accRes, stockRows]) => {
      const stocksForMatch = stockRows || []
      setAccounts(accRes?.accounts || [])
      setStocks(stocksForMatch)
      const matchedStock = initialSymbol
        ? stocksForMatch.find(s => s.symbol.toUpperCase() === initialSymbol.toUpperCase()
            && (!initialMarket || s.market === initialMarket))
          ?? stocksForMatch.find(s => s.symbol.toUpperCase() === initialSymbol.toUpperCase())
        : undefined
      setForm(prev => ({
        ...prev,
        accountId: prev.accountId || String(initialAccountId || accRes?.accounts?.[0]?.id || ''),
        ...(matchedStock ? {
          stockKey: stockKey(matchedStock),
          symbol: matchedStock.symbol,
          name: matchedStock.name || prev.name,
          market: matchedStock.market,
        } : {}),
      }))
    })
  }, [open, initialSymbol, initialName, initialMarket, initialAccountId])

  const turnover = Number(form.price || 0) * Number(form.quantity || 0)

  /**
   * 招商证券实测费率口径：
   * 印花税卖出 0.05%；经手费 0.00341%；证管费 0.002%；过户费 0.001%；
   * 佣金默认万3.5，且佣金+经手费+证管费+过户费合计不足 5 元时补足到 5 元。
   */
  const calculatedFees = useMemo<FeeValues>(() => {
    if (!autoFees || turnover <= 0) {
      return {
        stampDuty: '0.00', commission: '0.00', handlingFee: '0.00', regulatoryFee: '0.00',
        settlementFee: '0.00', transferFee: '0.00', otherFee: '0.00',
      }
    }
    // 费率和「记一笔」弹窗、历史交易按现价估算卖出盈亏共用同一份口径
    const parts = calcFees(turnover, form.direction, rates)
    return {
      stampDuty: parts.stampDuty.toFixed(2),
      commission: parts.commission.toFixed(2),
      handlingFee: parts.handlingFee.toFixed(2),
      regulatoryFee: parts.regulatoryFee.toFixed(2),
      settlementFee: parts.settlementFee.toFixed(2),
      transferFee: parts.transferFee.toFixed(2),
      otherFee: parts.otherFee.toFixed(2),
    }
  }, [autoFees, turnover, rates, form.direction])

  const effectiveFees: FeeValues = autoFees
    ? calculatedFees
    : FEE_FIELDS.reduce((acc, [key]) => {
        acc[key] = form[key]
        return acc
      }, {} as FeeValues)

  const feeTotal = FEE_FIELDS.reduce((sum, [key]) => sum + Number(effectiveFees[key] || 0), 0)
  const cash = form.direction === 'buy' ? turnover + feeTotal : turnover - feeTotal

  const set = (key: keyof FormState, value: string) => setForm(prev => ({ ...prev, [key]: value }))
  const setRate = (key: RateField, value: string) => setRates(prev => ({ ...prev, [key]: value }))

  const chooseStock = (key: string) => {
    setForm(prev => {
      if (key === '__custom__') {
        return { ...prev, stockKey: key }
      }
      const found = stocks.find(s => stockKey(s) === key)
      if (!found) return prev
      return {
        ...prev,
        stockKey: key,
        symbol: found.symbol,
        name: found.name,
        market: found.market,
      }
    })
  }

  const submit = async () => {
    if (!form.accountId) { toast('请先选择账户', 'error'); return }
    if (!form.symbol.trim() || !form.price || !form.quantity) {
      toast('请填写代码、价格和数量', 'error'); return
    }
    if (cash <= 0) { toast('扣费后金额无效', 'error'); return }
    try {
      const res = await fetchAPI<{
        trades_created?: number
        total_pnl?: number
        portfolio_sync?: { synced?: number; removed?: number }
      }>('/live-trading/transactions/manual', {
        method: 'POST',
        body: JSON.stringify({
          account_id: Number(form.accountId),
          stock_symbol: form.symbol.trim().toUpperCase(),
          stock_market: form.market,
          stock_name: form.name.trim(),
          trade_date: form.tradeDate,
          direction: form.direction,
          price: Number(form.price),
          quantity: Number(form.quantity),
          fees: FEE_FIELDS.reduce((acc, [key, apiKey]) => {
            acc[apiKey] = Number(effectiveFees[key] || 0)
            return acc
          }, {} as Record<string, number>),
        }),
      })
      toast(
        `已录入并同步：生成交易 ${res?.trades_created ?? 0} 笔，已实现 ${res?.total_pnl ?? 0}，持仓页同步 ${res?.portfolio_sync?.synced ?? 0} 只`,
        'success',
      )
      onOpenChange(false)
      onSaved?.()
    } catch (e) {
      toast(e instanceof Error ? e.message : '录入失败', 'error')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>记一笔买卖</DialogTitle>
          <DialogDescription>录入原始成交流水，自动重算实操盘持仓/交易并同步持仓页。</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3 pt-2">
          <div className="space-y-1.5 col-span-2">
            <Label>账户</Label>
            <Select
              value={form.accountId || '__none__'}
              onValueChange={value => set('accountId', value === '__none__' ? '' : value)}
            >
              <SelectTrigger className="h-9 w-full"><SelectValue placeholder="请选择账户" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">请选择账户</SelectItem>
                {accounts.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 col-span-2">
            <Label>从已有标的中选择</Label>
            <Select value={form.stockKey} onValueChange={chooseStock}>
              <SelectTrigger className="h-9 w-full"><SelectValue placeholder="手动填写" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__custom__">手动填写</SelectItem>
                {stocks.map(s => (
                  <SelectItem key={stockKey(s)} value={stockKey(s)}>
                    {s.symbol} {s.name}（{s.market}）
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>股票代码 *</Label>
            <Input value={form.symbol} onChange={e => { set('symbol', e.target.value); set('stockKey', '__custom__') }} placeholder="600900" />
          </div>
          <div className="space-y-1.5">
            <Label>股票名称</Label>
            <Input value={form.name} onChange={e => set('name', e.target.value)} placeholder="长江电力" />
          </div>
          <div className="space-y-1.5">
            <Label>市场</Label>
            <Select value={form.market} onValueChange={value => set('market', value)}>
              <SelectTrigger className="h-9 w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="CN">A 股</SelectItem>
                <SelectItem value="HK">港股</SelectItem>
                <SelectItem value="US">美股</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>方向</Label>
            <Select value={form.direction} onValueChange={value => set('direction', value as 'buy' | 'sell')}>
              <SelectTrigger className="h-9 w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="buy">买入</SelectItem>
                <SelectItem value="sell">卖出</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>成交时间</Label>
            <Input type="datetime-local" value={form.tradeDate} onChange={e => set('tradeDate', e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>成交价格 *</Label>
            <Input type="number" step="0.0001" value={form.price} onChange={e => set('price', e.target.value)} placeholder="30.94" />
          </div>
          <div className="space-y-1.5">
            <Label>数量 *</Label>
            <Input type="number" value={form.quantity} onChange={e => set('quantity', e.target.value)} placeholder="100" />
          </div>
        </div>

        <div className="mt-3 border-t border-border pt-3">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-[11px] font-semibold text-muted-foreground">费用明细</div>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
              <input
                type="checkbox"
                checked={autoFees}
                onChange={e => setAutoFees(e.target.checked)}
              />
              自动按费率计算
            </label>
          </div>

          {autoFees && (
            <div className="mb-2 rounded-md border border-border/60 bg-muted/20 p-2">
              <div className="mb-1.5 text-[10px] font-semibold text-muted-foreground">费率参数（可修改）</div>
              <div className="grid grid-cols-3 gap-2">
                {RATE_FIELDS.map(([key, label, unit]) => (
                  <div key={key} className="space-y-1">
                    <Label className="text-[10px]">{label}（{unit}）</Label>
                    <Input
                      type="number"
                      step="0.00001"
                      value={rates[key]}
                      onChange={e => setRate(key, e.target.value)}
                    />
                  </div>
                ))}
              </div>
              <div className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">
                默认按招商证券实测口径：卖出印花税 0.05%，经手费 0.00341%，证管费 0.002%，过户费 0.001%，佣金万3.5；佣金类合计不足 5 元时补足到 5 元。
              </div>
            </div>
          )}

          <div className="grid grid-cols-4 gap-2">
            {FEE_FIELDS.map(([key, , label]) => (
              <div key={key} className="space-y-1">
                <Label className="text-[10px]">{label}</Label>
                <Input
                  type="number"
                  step="0.01"
                  value={autoFees ? effectiveFees[key] : form[key]}
                  readOnly={autoFees}
                  className={autoFees ? 'bg-muted/40' : ''}
                  onChange={e => set(key, e.target.value)}
                />
              </div>
            ))}
          </div>
        </div>

        <div className="mt-3 rounded-md border border-border/60 bg-muted/30 p-2 text-xs">
          <div>成交金额：<span className="font-mono">{turnover.toFixed(2)}</span></div>
          <div>费用合计：<span className="font-mono">{feeTotal.toFixed(2)}</span></div>
          <div>{form.direction === 'buy' ? '买入支出' : '卖出净收入'}：<span className="font-mono font-semibold">{cash.toFixed(2)}</span></div>
        </div>

        {accounts.length === 0 && <Badge variant="destructive">未找到实操盘账户，请先创建</Badge>}

        <div className="flex justify-end gap-2 mt-4">
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button onClick={submit} disabled={!form.accountId}>录入并重算</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
