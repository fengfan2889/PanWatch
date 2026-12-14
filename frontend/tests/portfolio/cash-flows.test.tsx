import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAPI } from '@panwatch/api/client'
import CashFlows from '@/pages/CashFlows'

vi.mock('@panwatch/api/client', async importOriginal => ({
  ...await importOriginal<typeof import('@panwatch/api/client')>(),
  fetchAPI: vi.fn(),
}))
const { confirmAction, toast } = vi.hoisted(() => ({ confirmAction: vi.fn(), toast: vi.fn() }))
vi.mock('@panwatch/base-ui/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmAction,
}))
vi.mock('@panwatch/base-ui/components/ui/toast', () => ({
  useToast: () => ({ toast }),
}))

afterEach(() => { cleanup(); vi.clearAllMocks() })

const flow = (id: number, accountId = 1) => ({
  id,
  account_id: accountId,
  account_name: accountId === 1 ? '主账户' : '其它账户',
  direction: id % 2 === 0 ? 'out' : 'in',
  amount: 2000,
  balance_before: 1000,
  balance_after: 3000,
  source: 'edit',
  note: `流水${id}`,
  occurred_at: `2026-12-11 18:30:0${id}`,
})

function mockApi(flows: ReturnType<typeof flow>[] = [flow(1), flow(2)]) {
  let remaining = [...flows]
  vi.mocked(confirmAction).mockResolvedValue(true)
  vi.mocked(fetchAPI).mockImplementation(async (path: string, options?: { method?: string }) => {
    if (path === '/accounts') return [{ id: 1, name: '主账户' }]
    if (path.startsWith('/accounts/cash-flows/') && options?.method === 'DELETE') {
      const id = Number(path.split('/').pop())
      remaining = remaining.filter(item => item.id !== id)
      return { success: true }
    }
    if (path.startsWith('/accounts/cash-flows?')) {
      const url = new URL(`http://x${path}`)
      const limit = Number(url.searchParams.get('limit') || 1000)
      const offset = Number(url.searchParams.get('offset') || 0)
      return {
        total: remaining.length,
        limit,
        offset,
        flows: remaining.slice(offset, offset + limit),
      }
    }
    return []
  })
  return {
    deleteCalls: () => vi.mocked(fetchAPI).mock.calls.filter(
      ([url, options]) => String(url).startsWith('/accounts/cash-flows/') && options?.method === 'DELETE',
    ),
    remove: (id: number) => { remaining = remaining.filter(item => item.id !== id) },
  }
}

const renderPage = () => render(<MemoryRouter><CashFlows /></MemoryRouter>)

describe('资金变动记录页删除流水', () => {
  it('每行有删除按钮，点击走破坏性确认', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    const button = await screen.findByRole('button', { name: /删除 2026-12-11 18:30:01 主账户 的资金流水/ })
    await user.click(button)

    await waitFor(() => expect(confirmAction).toHaveBeenCalledWith(
      expect.stringContaining('账户可用资金保持不变'),
      expect.objectContaining({ destructive: true, confirmLabel: '删除' }),
    ))
  })

  it('取消确认时不发删除请求', async () => {
    mockApi()
    vi.mocked(confirmAction).mockResolvedValue(false)
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /删除 2026-12-11 18:30:01/ }))
    await waitFor(() => expect(confirmAction).toHaveBeenCalled())

    expect(vi.mocked(fetchAPI).mock.calls.some(
      ([url, options]) => String(url).startsWith('/accounts/cash-flows/') && options?.method === 'DELETE',
    )).toBe(false)
  })

  it('确认后删除请求、刷新列表并提示余额未变', async () => {
    const api = mockApi()
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('流水1')
    await user.click(screen.getByRole('button', { name: /删除 2026-12-11 18:30:01/ }))

    await waitFor(() => expect(api.deleteCalls()).toHaveLength(1))
    expect(api.deleteCalls()[0][0]).toBe('/accounts/cash-flows/1')
    expect(toast).toHaveBeenCalledWith('已删除流水，账户可用资金未变', 'success')
  })

  it('删空非首页时自动回退一页并重新加载', async () => {
    // 最小每页 100 行，选到 100 后再用 101 条构造两页。
    const many = Array.from({ length: 101 }, (_, index) => flow(index + 1))
    const api = mockApi(many)
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('流水1')
    expect(screen.getByText('第 1 / 1 页')).toBeTruthy()
    const combobox = screen.getByRole('combobox', { name: '每页行数' })
    fireEvent.keyDown(combobox, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('option', { name: '100 条/页' }))
    await screen.findByText('第 1 / 2 页')

    await user.click(screen.getByRole('button', { name: '下一页' }))
    await screen.findByText('流水101')
    expect(screen.getByText('第 2 / 2 页')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: /删除 2026-12-11 18:30:0101/ }))
    // 本页唯一一条被删掉后应回到第 1 页；剩余 100 条恰好一页。
    await waitFor(() => expect(screen.getByText('流水1')).toBeTruthy())
    expect(screen.getByText('第 1 / 1 页')).toBeTruthy()
    expect(api.deleteCalls()).toHaveLength(1)
  })

  it('删除失败时给出错误提示且不谎报成功', async () => {
    mockApi()
    vi.mocked(fetchAPI).mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === '/accounts') return [{ id: 1, name: '主账户' }]
      if (path.startsWith('/accounts/cash-flows?')) {
        return { total: 1, limit: 1000, offset: 0, flows: [flow(1)] }
      }
      if (path === '/accounts/cash-flows/1' && options?.method === 'DELETE') {
        throw new Error('资金流水不存在')
      }
      return []
    })
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /删除 2026-12-11 18:30:01/ }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith('资金流水不存在', 'error'))
    expect(toast).not.toHaveBeenCalledWith('已删除流水，账户可用资金未变', 'success')
  })
})

describe('资金变动记录页分页导航', () => {
  it('默认每页 1000 行，下拉只有 100/500/1000，首页和末页按钮齐备', async () => {
    mockApi()
    renderPage()

    const combobox = await screen.findByRole('combobox', { name: '每页行数' })
    expect(combobox.textContent).toContain('1000 条/页')
    fireEvent.keyDown(combobox, { key: 'Enter' })
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual([
      '100 条/页', '500 条/页', '1000 条/页',
    ])
    fireEvent.keyDown(combobox, { key: 'Escape' })

    expect(screen.getByRole('button', { name: '首页' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: '末页' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('第 1 / 1 页')).toBeTruthy()
  })

  it('首页/末页跳到对应边界并携带正确 offset', async () => {
    const many = Array.from({ length: 201 }, (_, index) => flow(index + 1))
    mockApi(many)
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('流水1')
    fireEvent.keyDown(screen.getByRole('combobox', { name: '每页行数' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('option', { name: '100 条/页' }))
    await screen.findByText('第 1 / 3 页')

    await user.click(screen.getByRole('button', { name: '末页' }))
    await screen.findByText('流水201')
    expect(screen.getByText('第 3 / 3 页')).toBeTruthy()
    expect(vi.mocked(fetchAPI).mock.calls.some(
      ([url]) => String(url).includes('offset=200') && String(url).includes('limit=100'),
    )).toBe(true)

    await user.click(screen.getByRole('button', { name: '首页' }))
    await screen.findByText('第 1 / 3 页')
    expect(screen.getByText('流水1')).toBeTruthy()
  })
})

describe('资金流水 FIFO 差额列与配对连线', () => {
  const cf = (id: number, direction: 'in' | 'out', amount: number, accountId = 1) => ({
    ...flow(id, accountId),
    direction,
    amount,
    occurred_at: `2026-12-12 10:00:${String(id).padStart(2, '0')}`,
  })

  const diffCell = (id: number) => {
    const button = screen.getByRole('button', { name: new RegExp(`删除 2026-12-12 10:00:${String(id).padStart(2, '0')}`) })
    const row = button.closest('tr')!
    return row.querySelectorAll('td')[4].textContent
  }

  it('无分页时显示逐笔累计差额与转入转出连线', async () => {
    mockApi([cf(2, 'out', 500), cf(1, 'in', 2000)])
    renderPage()

    expect(await screen.findByText('差额（累计）')).toBeTruthy()
    expect(diffCell(2)).toBe('1,500.00')
    expect(diffCell(1)).toBe('2,000.00')
    await waitFor(() => expect(screen.getAllByTestId('cf-pair-line')).toHaveLength(1))
    expect(screen.getByRole('table').style.marginLeft).toBe('500px')
  })

  it('先转出后转入时不向前借：转出画悬空向下线，不产生配对线', async () => {
    mockApi([cf(1, 'out', 500), cf(2, 'in', 800)])
    renderPage()

    expect(await screen.findByText('差额（累计）')).toBeTruthy()
    await waitFor(() => expect(screen.queryAllByTestId('cf-orphan-line')).toHaveLength(1))
    expect(screen.queryAllByTestId('cf-pair-line')).toHaveLength(0)
  })

  it('分页状态隐藏差额列与连线，避免只按本页配对', async () => {
    const many = Array.from({ length: 101 }, (_, index) => flow(index + 1))
    mockApi(many)
    renderPage()

    await screen.findByText('流水1')
    fireEvent.keyDown(screen.getByRole('combobox', { name: '每页行数' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('option', { name: '100 条/页' }))
    await screen.findByText('第 1 / 2 页')

    expect(screen.queryByText('差额（累计）')).toBeNull()
    expect(screen.queryAllByTestId('cf-pair-line')).toHaveLength(0)
  })

  it('删除流水后差额与连线按剩余流水重算', async () => {
    mockApi([cf(3, 'out', 300), cf(2, 'out', 500), cf(1, 'in', 2000)])
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText('差额（累计）')).toBeTruthy()
    await waitFor(() => expect(screen.getAllByTestId('cf-pair-line')).toHaveLength(2))

    await user.click(screen.getByRole('button', { name: /删除 2026-12-12 10:00:02/ }))
    await waitFor(() => expect(diffCell(3)).toBe('1,700.00'))
    await waitFor(() => expect(screen.getAllByTestId('cf-pair-line')).toHaveLength(1))
  })
})
