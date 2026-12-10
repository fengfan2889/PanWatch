import { useState } from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { ColumnFilterButton } from '@/components/portfolio/ColumnFilterButton'
import {
  isFilterActive,
  mergeColumnFilter,
  type ArchiveFilters,
  type ColumnFilter,
  type ColumnStats,
} from '@/lib/live-trading-filters'

afterEach(cleanup)

// [1,2,3,4] 的分布：中位数 2.5、P25 1.75、P75 3.25
const stats: ColumnStats = {
  count: 4,
  min: 1,
  max: 4,
  median: 2.5,
  p25: 1.75,
  p75: 3.25,
  distinct: 4,
  nearestToMedian: 2,
}

// 与 LiveTrading.tsx 的真实接线保持一致：条件经 mergeColumnFilter 写回
function Harness() {
  const [filters, setFilters] = useState<ArchiveFilters>({})
  const filter: ColumnFilter | undefined = filters.cumulative_pnl
  return (
    <div>
      <ColumnFilterButton
        columnKey="cumulative_pnl"
        label="累计盈亏"
        kind="number"
        filter={filter}
        stats={stats}
        decimals={2}
        onChange={next => setFilters(prev => mergeColumnFilter(prev, 'cumulative_pnl', next))}
      />
      <span data-testid="op">{filter?.kind === 'number' ? filter.op : 'none'}</span>
      <span data-testid="active">{String(isFilterActive(filter))}</span>
    </div>
  )
}

describe('ColumnFilterButton 草稿态与建议值', () => {
  it('打开浮层自动填中位数，但点应用前不影响表格', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '过滤 累计盈亏' }))
    const input = (await screen.findByPlaceholderText('输入数值')) as HTMLInputElement
    expect(input.value).toBe('2.5')
    // 草稿里填了值，但还没应用
    expect(screen.getByTestId('op').textContent).toBe('none')
    expect(screen.getByTestId('active').textContent).toBe('false')

    await user.click(screen.getByRole('button', { name: '应用' }))
    expect(screen.getByTestId('op').textContent).toBe('gte')
    expect(screen.getByTestId('active').textContent).toBe('true')
  })

  it('选区间自动填 P25/P75，应用后为 between', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '过滤 累计盈亏' }))
    await screen.findByPlaceholderText('输入数值')
    await user.click(screen.getByRole('combobox'))
    await user.click(await screen.findByRole('option', { name: '区间' }))

    expect((screen.getByPlaceholderText('最小值') as HTMLInputElement).value).toBe('1.75')
    expect((screen.getByPlaceholderText('最大值') as HTMLInputElement).value).toBe('3.25')

    await user.click(screen.getByRole('button', { name: '应用' }))
    expect(screen.getByTestId('op').textContent).toBe('between')
    expect(screen.getByTestId('active').textContent).toBe('true')
  })

  it('取消丢弃草稿，不改动已应用条件', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '过滤 累计盈亏' }))
    await screen.findByPlaceholderText('输入数值')
    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(screen.getByTestId('op').textContent).toBe('none')
    expect(screen.getByTestId('active').textContent).toBe('false')
  })

  it('点击中位数填入单值输入框', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '过滤 累计盈亏' }))
    await screen.findByPlaceholderText('输入数值')
    await user.click(screen.getByRole('button', { name: '填入中位数' }))

    expect((screen.getByPlaceholderText('输入数值') as HTMLInputElement).value).toBe('2.5')
  })

  it('点击 P75 只填值，不把操作符切成区间', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '过滤 累计盈亏' }))
    await screen.findByPlaceholderText('输入数值')
    await user.click(screen.getByRole('button', { name: '填入P75' }))
    expect((screen.getByPlaceholderText('输入数值') as HTMLInputElement).value).toBe('3.25')

    await user.click(screen.getByRole('button', { name: '应用' }))
    expect(screen.getByTestId('op').textContent).toBe('gte')
  })

  it('区间模式下 P25 填最小值、P75 填最大值', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: '过滤 累计盈亏' }))
    await screen.findByPlaceholderText('输入数值')
    await user.click(screen.getByRole('combobox'))
    await user.click(await screen.findByRole('option', { name: '区间' }))

    const min = screen.getByPlaceholderText('最小值')
    await user.clear(min)
    await user.click(screen.getByRole('button', { name: '填入P25' }))
    expect((screen.getByPlaceholderText('最小值') as HTMLInputElement).value).toBe('1.75')

    await user.click(screen.getByRole('button', { name: '填入P75' }))
    expect((screen.getByPlaceholderText('最大值') as HTMLInputElement).value).toBe('3.25')
  })
})
