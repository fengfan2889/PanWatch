import { Button } from '@panwatch/base-ui/components/ui/button'

type Props = {
  /** 过滤后剩余行数 */
  shown: number
  /** 过滤前总行数 */
  total: number
  /** 激活的列数 */
  activeCount: number
  onClear: () => void
}

/**
 * 表格标题旁的过滤状态条。
 * 没有激活条件时不渲染，避免占位。
 */
export function FilterSummary({ shown, total, activeCount, onClear }: Props) {
  if (activeCount === 0) return null
  return (
    <span className="inline-flex items-center gap-2 text-[11px] text-muted-foreground">
      <span>已过滤 {shown} / {total}</span>
      <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={onClear}>
        清除全部
      </Button>
    </span>
  )
}
