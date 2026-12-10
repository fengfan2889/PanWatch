import { describe, expect, it } from 'vitest'
import { sortRowsBy } from '@/lib/sort-rows'

type Row = { id: string; n: number | null; s: string }

const rows: Row[] = [
  { id: 'a', n: 3, s: 'b' },
  { id: 'b', n: null, s: 'a' },
  { id: 'c', n: 1, s: 'c' },
]

const valueOf = (row: Row, key: string) => (row as unknown as Record<string, unknown>)[key]

describe('sortRowsBy', () => {
  it('数字列按大小升降序', () => {
    expect(sortRowsBy(rows, { key: 'n', dir: 'desc' }, valueOf).map(r => r.id)).toEqual(['a', 'c', 'b'])
    expect(sortRowsBy(rows, { key: 'n', dir: 'asc' }, valueOf).map(r => r.id)).toEqual(['c', 'a', 'b'])
  })

  it('字符串列按字典序', () => {
    expect(sortRowsBy(rows, { key: 's', dir: 'asc' }, valueOf).map(r => r.id)).toEqual(['b', 'a', 'c'])
    expect(sortRowsBy(rows, { key: 's', dir: 'desc' }, valueOf).map(r => r.id)).toEqual(['c', 'a', 'b'])
  })

  it('空值无论升降序都排最后', () => {
    expect(sortRowsBy(rows, { key: 'n', dir: 'desc' }, valueOf).at(-1)!.id).toBe('b')
    expect(sortRowsBy(rows, { key: 'n', dir: 'asc' }, valueOf).at(-1)!.id).toBe('b')
  })

  it('未指定排序时原样返回', () => {
    expect(sortRowsBy(rows, null, valueOf)).toBe(rows)
  })
})
