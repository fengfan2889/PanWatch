import { Button } from '@panwatch/base-ui/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@panwatch/base-ui/components/ui/select'

/** 分页表格统一的每页行数选项；默认取最大值，避免用户逐页翻找。 */
export const PAGE_SIZE_OPTIONS = [100, 500, 1000] as const
export const DEFAULT_PAGE_SIZE = 1000

export interface PaginationLabels {
  first?: string
  previous?: string
  next?: string
  last?: string
  rowsPerPage?: string
}

interface TablePaginationProps {
  /** 当前页码，从 0 开始。 */
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  onPageSizeChange: (size: number) => void
  disabled?: boolean
  labels?: PaginationLabels
  formatPage?: (current: number, totalPages: number) => string
}

/**
 * 三处带页码导航的表格共用的分页栏。
 *
 * 即使只有一页也渲染，否则用户无法调整每页行数；调用方按需决定是否挂载。
 */
export function TablePagination({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
  disabled = false,
  labels = {},
  formatPage,
}: TablePaginationProps) {
  if (total <= 0) return null

  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const isFirst = page <= 0
  const isLast = page >= totalPages - 1
  const firstLabel = labels.first ?? '首页'
  const previousLabel = labels.previous ?? '上一页'
  const nextLabel = labels.next ?? '下一页'
  const lastLabel = labels.last ?? '末页'
  const rowsLabel = labels.rowsPerPage ?? '每页行数'

  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      <div className="flex items-center gap-3">
        <span>{formatPage ? formatPage(page + 1, totalPages) : `第 ${page + 1} / ${totalPages} 页`}</span>
        <span className="flex items-center gap-1.5">
          <span>{rowsLabel}</span>
          <Select
            value={String(pageSize)}
            onValueChange={value => onPageSizeChange(Number(value))}
            disabled={disabled}
          >
            <SelectTrigger className="h-7 w-[112px] text-xs" aria-label={rowsLabel}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PAGE_SIZE_OPTIONS.map(size => (
                <SelectItem key={size} value={String(size)}>{size} 条/页</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </span>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" className="h-7" disabled={disabled || isFirst} onClick={() => onPageChange(0)}>
          {firstLabel}
        </Button>
        <Button variant="outline" size="sm" className="h-7" disabled={disabled || isFirst} onClick={() => onPageChange(page - 1)}>
          {previousLabel}
        </Button>
        <Button variant="outline" size="sm" className="h-7" disabled={disabled || isLast} onClick={() => onPageChange(page + 1)}>
          {nextLabel}
        </Button>
        <Button variant="outline" size="sm" className="h-7" disabled={disabled || isLast} onClick={() => onPageChange(totalPages - 1)}>
          {lastLabel}
        </Button>
      </div>
    </div>
  )
}
