/**
 * 表格排序状态的本地持久化。
 *
 * 两个持仓列表（持仓模块 / 实操盘）各自记住上次点的是哪一列、升序还是降序，
 * 刷新页面后继续用同一套排序，不用每次重新点。
 */

export type SortDir = 'asc' | 'desc'
export type SortState<K extends string> = { key: K; dir: SortDir } | null

export const loadSort = <K extends string>(
  storageKey: string,
  validKeys: readonly K[],
): SortState<K> => {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { key?: unknown; dir?: unknown }
    const key = parsed?.key
    if (typeof key !== 'string' || !validKeys.includes(key as K)) return null
    return { key: key as K, dir: parsed?.dir === 'asc' ? 'asc' : 'desc' }
  } catch {
    return null
  }
}

export const saveSort = <K extends string>(storageKey: string, sort: SortState<K>): void => {
  if (typeof window === 'undefined') return
  try {
    if (!sort) {
      window.localStorage.removeItem(storageKey)
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(sort))
    }
  } catch {
    // 隐私模式下 localStorage 可能不可写，忽略即可，不影响页面
  }
}
