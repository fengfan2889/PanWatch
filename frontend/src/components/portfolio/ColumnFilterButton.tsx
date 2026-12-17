import { useMemo, useState } from 'react'
import { Filter, X } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@panwatch/base-ui/components/ui/popover'
import { Button } from '@panwatch/base-ui/components/ui/button'
import { Input } from '@panwatch/base-ui/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@panwatch/base-ui/components/ui/select'
import {
  applyNumberSuggestion,
  isFilterActive,
  roundTo,
  type ColumnFilter,
  type ColumnStats,
  type DateColumnFilter,
  type NumberColumnFilter,
  type NumberOperator,
  type TextColumnFilter,
} from '@/lib/live-trading-filters'

export type ColumnFilterKind = 'text' | 'number' | 'date'

type Props = {
  columnKey: string
  label: string
  kind: ColumnFilterKind
  filter: ColumnFilter | undefined
  onChange: (next: ColumnFilter | undefined) => void
  /** 文本列的多选候选值 */
  options?: string[]
  /** 日期列允许勾选「只看空值」（如平仓时间里的持仓中行） */
  allowEmpty?: boolean
  /** 数值列分布摘要，用于自动填充建议值 */
  stats?: ColumnStats | null
  /** 数值列小数位：数量/次数/天数 0，金额/价格 2 */
  decimals?: number
}

const OP_LABELS: Record<NumberOperator, string> = {
  gte: '≥ 大于等于',
  lte: '≤ 小于等于',
  eq: '= 等于',
  between: '区间',
}

const emptyFilter = (kind: ColumnFilterKind): ColumnFilter => {
  if (kind === 'text') return { kind: 'text', keyword: '', values: [] }
  if (kind === 'number') return { kind: 'number', op: 'gte', value: undefined, value2: undefined }
  return { kind: 'date', from: '', to: '', empty: false }
}

export function ColumnFilterButton({
  columnKey,
  label,
  kind,
  filter,
  onChange,
  options = [],
  allowEmpty = false,
  stats = null,
  decimals = 0,
}: Props) {
  const [open, setOpen] = useState(false)
  // 草稿态：浮层里的所有编辑只改 draft，点「应用」才写回父组件。
  // 这样自动填充的建议值不会因为「打开浮层」就把表格过滤掉。
  const [draft, setDraft] = useState<ColumnFilter>(() => filter ?? emptyFilter(kind))
  const [auto, setAuto] = useState({ value: false, value2: false })

  const active = isFilterActive(filter)

  const distinctOptions = useMemo(
    () => Array.from(new Set(options.filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [options],
  )

  const fillSuggestion = (base: NumberColumnFilter) => {
    const result = applyNumberSuggestion(base, stats, decimals)
    setDraft(result.filter)
    setAuto({ value: result.filledValue, value2: result.filledValue2 })
  }

  const handleOpenChange = (next: boolean) => {
    if (next) {
      const base = filter ?? emptyFilter(kind)
      if (kind === 'number') {
        fillSuggestion(base as NumberColumnFilter)
      } else {
        setDraft(base)
        setAuto({ value: false, value2: false })
      }
    }
    setOpen(next)
  }

  const patch = (next: ColumnFilter) => setDraft(next)

  const changeOperator = (op: NumberOperator) => {
    const current = draft as NumberColumnFilter
    // 自动填入的建议值随操作符重算；用户手输的值必须保留
    fillSuggestion({
      ...current,
      op,
      value: auto.value ? undefined : current.value,
      value2: auto.value2 ? undefined : current.value2,
    })
  }

  const resetToSuggestion = () => {
    const current = draft as NumberColumnFilter
    fillSuggestion({ kind: 'number', op: current.op, value: undefined, value2: undefined })
  }

  /**
   * 点击统计数字填入输入框。
   * 只改值、不切换操作符：点 P75 不会把「≥」自动变成「区间」。
   * 区间模式下 P75 填最大值，其余（含 P25、中位数）填最小值。
   */
  const fillFromStat = (which: 'median' | 'p25' | 'p75') => {
    if (!stats) return
    const current = draft as NumberColumnFilter
    const raw = which === 'median' ? stats.median : which === 'p25' ? stats.p25 : stats.p75
    const value = roundTo(raw, decimals)
    if (current.op === 'between' && which === 'p75') {
      patch({ ...current, value2: value })
    } else {
      patch({ ...current, value })
    }
    setAuto({ value: false, value2: false })
  }

  const apply = () => {
    onChange(isFilterActive(draft) ? draft : undefined)
    setOpen(false)
  }

  const text = draft as TextColumnFilter
  const number = draft as NumberColumnFilter
  const date = draft as DateColumnFilter

  const formatStat = (value: number) =>
    value.toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })

  const statButton = (which: 'median' | 'p25' | 'p75', value: number) => (
    <button
      type="button"
      className="text-primary underline-offset-2 hover:underline"
      title="点击填入"
      aria-label={`填入${which === 'median' ? '中位数' : which === 'p25' ? 'P25' : 'P75'}`}
      onClick={() => fillFromStat(which)}
    >
      {formatStat(value)}
    </button>
  )

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-column={columnKey}
          aria-label={`过滤 ${label}`}
          title={`过滤 ${label}${active ? '（已启用）' : ''}`}
          className={`ml-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent ${active ? 'text-primary' : 'text-muted-foreground/40 hover:text-foreground'}`}
        >
          <Filter className="h-3 w-3" />
          {active && <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-primary" />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} collisionPadding={12} className="w-64 p-3" aria-label={`${label}过滤`}>
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold">过滤：{label}</span>
          <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="关闭" onClick={() => setOpen(false)}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>

        {kind === 'text' && (
          <div className="space-y-2">
            <Input
              autoFocus
              className="h-8 text-xs"
              placeholder="包含关键字…"
              value={text.keyword ?? ''}
              onChange={e => patch({ kind: 'text', keyword: e.target.value, values: text.values ?? [] })}
            />
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>按值筛选（可多选）</span>
              <div className="flex gap-2">
                <button type="button" className="hover:text-foreground" onClick={() => patch({ kind: 'text', keyword: text.keyword ?? '', values: distinctOptions })}>全选</button>
                <button type="button" className="hover:text-foreground" onClick={() => patch({ kind: 'text', keyword: text.keyword ?? '', values: [] })}>清空</button>
              </div>
            </div>
            <div className="max-h-48 space-y-1 overflow-y-auto scrollbar rounded-lg border border-border/60 p-1.5">
              {distinctOptions.map(value => {
                const checked = (text.values ?? []).includes(value)
                return (
                  <label key={value} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-accent">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5"
                      checked={checked}
                      onChange={() => patch({
                        kind: 'text',
                        keyword: text.keyword ?? '',
                        values: checked
                          ? (text.values ?? []).filter(v => v !== value)
                          : [...(text.values ?? []), value],
                      })}
                    />
                    <span className="truncate">{value || '（空）'}</span>
                  </label>
                )
              })}
              {distinctOptions.length === 0 && <div className="py-2 text-center text-[11px] text-muted-foreground">暂无可选值</div>}
            </div>
          </div>
        )}

        {kind === 'number' && (
          <div className="space-y-2">
            <Select
              value={number.op}
              onValueChange={value => changeOperator(value as NumberOperator)}
            >
              <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(OP_LABELS) as NumberOperator[]).map(op => (
                  <SelectItem key={op} value={op} className="text-xs">{OP_LABELS[op]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="flex items-center gap-1">
              <Input
                autoFocus
                type="number"
                className="h-8 flex-1 text-xs"
                placeholder={number.op === 'between' ? '最小值' : '输入数值'}
                value={number.value ?? ''}
                onChange={e => {
                  setAuto(prev => ({ ...prev, value: false }))
                  patch({ ...number, value: e.target.value === '' ? undefined : Number(e.target.value) })
                }}
              />
              {auto.value && <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">建议</span>}
            </div>
            {number.op === 'between' && (
              <div className="flex items-center gap-1">
                <Input
                  type="number"
                  className="h-8 flex-1 text-xs"
                  placeholder="最大值"
                  value={number.value2 ?? ''}
                  onChange={e => {
                    setAuto(prev => ({ ...prev, value2: false }))
                    patch({ ...number, value2: e.target.value === '' ? undefined : Number(e.target.value) })
                  }}
                />
                {auto.value2 && <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">建议</span>}
              </div>
            )}
            <div className="space-y-1 border-t border-border/40 pt-2 text-[11px] text-muted-foreground">
              {stats && stats.count > 0 ? (
                <>
                  <div className="flex flex-wrap items-center gap-x-1">
                    <span>中位数</span>
                    {statButton('median', stats.median)}
                    <span>· P25</span>
                    {statButton('p25', stats.p25)}
                    <span>· P75</span>
                    {statButton('p75', stats.p75)}
                    <span>· 共 {stats.count} 个值</span>
                  </div>
                  <button type="button" className="text-primary hover:underline" onClick={resetToSuggestion}>重置为建议值</button>
                </>
              ) : (
                <div>该列暂无可统计数值</div>
              )}
            </div>
          </div>
        )}

        {kind === 'date' && (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <Input
                type="date"
                className="h-8 text-xs"
                value={date.from ?? ''}
                onChange={e => patch({ ...date, from: e.target.value })}
              />
              <span className="text-xs text-muted-foreground">至</span>
              <Input
                type="date"
                className="h-8 text-xs"
                value={date.to ?? ''}
                onChange={e => patch({ ...date, to: e.target.value })}
              />
            </div>
            {allowEmpty && (
              <label className="flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5"
                  checked={Boolean(date.empty)}
                  onChange={e => patch({ ...date, empty: e.target.checked })}
                />
                只看空值（持仓中）
              </label>
            )}
          </div>
        )}

        <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!active}
            onClick={() => {
              onChange(undefined)
              setOpen(false)
            }}
          >
            清除本列
          </Button>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setOpen(false)}>取消</Button>
            <Button size="sm" className="h-7 px-3 text-xs" onClick={apply}>应用</Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export { type ColumnFilter }
