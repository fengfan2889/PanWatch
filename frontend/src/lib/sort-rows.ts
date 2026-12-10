/**
 * 表格行的通用排序：列键就是字段名，取值交给 valueOf。
 *
 * 数字按大小比较，其余按字符串比较（日期用 'YYYY-MM-DD HH:mm:ss' 时字典序即时间序）；
 * 空值无论升降序都排最后，避免升序时一排 '--' 顶到最上面。
 */

export type RowSort = { key: string; dir: 'asc' | 'desc' } | null

export function sortRowsBy<T>(
  list: T[],
  sort: RowSort,
  valueOf: (row: T, key: string) => unknown,
): T[] {
  if (!sort) return list
  const sign = sort.dir === 'asc' ? 1 : -1
  return [...list].sort((a, b) => {
    const av = valueOf(a, sort.key)
    const bv = valueOf(b, sort.key)
    const aEmpty = av == null || av === ''
    const bEmpty = bv == null || bv === ''
    if (aEmpty && bEmpty) return 0
    if (aEmpty) return 1
    if (bEmpty) return -1
    if (typeof av === 'number' && typeof bv === 'number') return sign * (av - bv)
    return sign * String(av).localeCompare(String(bv))
  })
}
