import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAPI } from '@panwatch/api/client'
import LiveTradingPage from '@/pages/LiveTrading'
import { MarketColorProvider } from '@/hooks/use-market-colors'

vi.mock('@panwatch/api/client', async importOriginal => ({
  ...await importOriginal<typeof import('@panwatch/api/client')>(),
  fetchAPI: vi.fn(),
}))
const { confirmAction } = vi.hoisted(() => ({ confirmAction: vi.fn() }))
vi.mock('@panwatch/base-ui/components/ui/confirm-dialog', () => ({
  useConfirm: () => confirmAction,
}))
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('@panwatch/base-ui/components/ui/toast', () => ({
  useToast: () => ({ toast }),
}))

// 页面里的详情/记账弹窗在本测试用不到，用轻量替身避免它们自身的请求干扰
vi.mock('@/components/portfolio/StockTradeHistoryDialog', () => ({
  StockTradeHistoryDialog: () => null,
}))
vi.mock('@/components/portfolio/ManualTradeDialog', () => ({
  ManualTradeDialog: () => null,
}))

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })

const tx = (id: number, symbol: string, direction: string, when: string) => ({
  id, account_id: 1, stock_symbol: symbol, stock_market: 'CN', stock_name: `股票${symbol}`,
  trade_date: when, direction, quantity: 100, price: 10, amount: 1000, fees: 1, source: 'manual',
})

function mockApi() {
  vi.mocked(confirmAction).mockResolvedValue(true)
  vi.mocked(fetchAPI).mockImplementation(async (path: string) => {
    if (path === '/live-trading/accounts') return { accounts: [{ id: 1, name: '主账户', broker: '', initial_capital: 100000, cost_method: 'fifo' }] }
    if (path.startsWith('/live-trading/positions')) return { positions: [] }
    if (path.startsWith('/live-trading/trades')) return { trades: [] }
    if (path.startsWith('/live-trading/alerts')) return { alerts: [] }
    if (path.startsWith('/live-trading/metrics/summary')) return null
    if (path.startsWith('/klines/')) return {}
    if (path.startsWith('/quotes')) return []
    if (path.startsWith('/live-trading/transactions')) {
      const url = new URL(`http://x${path}`)
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || 1000)
      const symbol = url.searchParams.get('symbol')
      const all = [
        tx(1, '600519', 'buy', '2026-01-01 10:00:00'),
        tx(2, '600519', 'sell', '2026-01-02 10:00:00'),
        tx(3, '000001', 'buy', '2026-01-03 10:00:00'),
      ]
      const filtered = symbol ? all.filter(t => t.stock_symbol === symbol) : all
      // 全量请求（loadData 统计 / 过滤态不分页）不切片；
      // 分页请求按 URL 里的 limit 与 offset 切片
      const full = path.includes('limit=100000')
      return {
        total: filtered.length,
        limit: full ? 100000 : limit,
        offset,
        transactions: full ? filtered : filtered.slice(offset, offset + limit),
      }
    }
    return []
  })
}

const renderPage = () => render(<MarketColorProvider><LiveTradingPage /></MarketColorProvider>)

async function openTxTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /明细交易记录/ }))
  await screen.findByText('原始逐笔流水 · 共 3 条')
}

describe('实操盘明细交易记录 Tab', () => {
  it('展示原始流水表格：方向、股票、金额、来源、两个操作按钮', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    expect(screen.getAllByText('600519').length).toBe(2)
    expect(screen.getAllByText('股票600519').length).toBe(2)
    expect(screen.getAllByText('买入').length).toBeGreaterThan(0)
    expect(screen.getAllByText('手动').length).toBe(3)
    expect(screen.getAllByRole('button', { name: '改方向' }).length).toBe(3)
    expect(screen.getAllByTitle('删除流水并重算本股票').length).toBe(3)

    // v1.6：数据列紧凑靠左，操作列由占位列顶到最右侧
    const opHeader = screen.getByText('操作').closest('th')!
    expect(opHeader.className).toContain('text-right')
    expect(opHeader.closest('table')?.className).toContain('table-fixed')
    expect(opHeader.previousElementSibling?.textContent).toContain('来源')
    expect(screen.getByTestId('tx-operation-header').className).not.toContain('sticky')
  })

  it('点某行股票后的过滤按钮：该股票同步到顶部下拉，过滤后不分页拉全量，清除恢复', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    // 每行股票名后都有过滤按钮，点 000001 那一行
    await user.click(screen.getByRole('button', { name: '只看 000001 的流水' }))
    await waitFor(() => expect(screen.getByText('原始逐笔流水 · 共 1 条')).toBeTruthy())
    // 顶部下拉同步显示该股票
    expect(screen.getByRole('button', { name: '选择股票过滤' }).textContent).toContain('000001')
    expect(screen.queryByText('股票600519')).toBeNull()
    // 过滤态一次拉全量（limit=100000 & offset=0，无分页）
    const filteredCall = vi.mocked(fetchAPI).mock.calls
      .map(c => String(c[0]))
      .find(p => p.includes('symbol=000001'))
    expect(filteredCall).toBeTruthy()
    expect(filteredCall).toContain('limit=100000')
    expect(filteredCall).toContain('offset=0')

    await user.click(screen.getByRole('button', { name: '清除' }))
    await waitFor(() => expect(screen.getByText('原始逐笔流水 · 共 3 条')).toBeTruthy())
    expect(screen.getByRole('button', { name: '选择股票过滤' }).textContent).toContain('全部股票')
  })

  it('顶部股票下拉可输入搜索并选中，行为与行内按钮一致', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    await user.click(screen.getByRole('button', { name: '选择股票过滤' }))
    const search = screen.getByPlaceholderText('输入代码或名称搜索')
    await user.type(search, '600519')
    await waitFor(() => expect(screen.queryByRole('button', { name: /000001 股票000001/ })).toBeNull())
    await user.click(screen.getByRole('button', { name: /600519 股票600519/ }))
    await waitFor(() => expect(screen.getByText('原始逐笔流水 · 共 2 条')).toBeTruthy())
    expect(screen.getByRole('button', { name: '选择股票过滤' }).textContent).toContain('600519')
  })

  it('分页：最小每页 100 行，首页/末页与下一页携带正确 offset', async () => {
    mockApi()
    // 造 101 条流水：选到 100 行/页后，第一页 100 条、第二页 1 条
    const many = Array.from({ length: 101 }, (_, i) => tx(i + 1, '600519', 'buy', `2026-01-${String((i % 28) + 1).padStart(2, '0')} 10:00:00`))
    vi.mocked(fetchAPI).mockImplementation(async (path: string) => {
      if (path.startsWith('/live-trading/transactions') && path.includes('limit=100000')) return { transactions: [] }
      if (path.startsWith('/live-trading/transactions')) {
        const url = new URL(`http://x${path}`)
        const limit = Number(url.searchParams.get('limit') || 1000)
        const offset = Number(url.searchParams.get('offset') || 0)
        return { total: many.length, limit, offset, transactions: many.slice(offset, offset + limit) }
      }
      if (path === '/live-trading/accounts') return { accounts: [{ id: 1, name: '主账户', broker: '', initial_capital: 100000, cost_method: 'fifo' }] }
      if (path.startsWith('/live-trading/positions')) return { positions: [] }
      if (path.startsWith('/live-trading/trades')) return { trades: [] }
      if (path.startsWith('/live-trading/alerts')) return { alerts: [] }
      return []
    })
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /明细交易记录/ }))
    await screen.findByText('原始逐笔流水 · 共 101 条')
    expect(screen.getByText('第 1 / 1 页')).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('combobox', { name: '每页行数' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('option', { name: '100 条/页' }))
    await screen.findByText('第 1 / 2 页')

    await user.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() => expect(fetchAPI).toHaveBeenCalledWith(expect.stringContaining('offset=100')))
    expect(screen.getByText('第 2 / 2 页')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '首页' }))
    await screen.findByText('第 1 / 2 页')
    await user.click(screen.getByRole('button', { name: '末页' }))
    await screen.findByText('第 2 / 2 页')
  })

  it('分页栏默认每页 1000 行且过滤单只股票时不显示导航', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    expect(screen.getByRole('combobox', { name: '每页行数' }).textContent).toContain('1000 条/页')
    expect(screen.getByText('第 1 / 1 页')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '只看 000001 的流水' }))
    await waitFor(() => expect(screen.getByText('原始逐笔流水 · 共 1 条')).toBeTruthy())
    expect(screen.queryByRole('combobox', { name: '每页行数' })).toBeNull()
  })

  it('删除走确认后调用 DELETE 并提示只重算本股票', async () => {
    mockApi()
    vi.mocked(fetchAPI).mockImplementation(async (path: string, init?: any) => {
      if (path === '/live-trading/transactions/1' && init?.method === 'DELETE') {
        return { ok: true, rebuild: { trades_created: 0, positions_created: 0 } }
      }
      return mockApiFetch(path)
    })
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    const row = screen.getAllByText('股票600519')[0].closest('tr')!
    await user.click(within(row).getByTitle('删除流水并重算本股票'))
    await waitFor(() => expect(confirmAction).toHaveBeenCalledWith(expect.stringContaining('只重算 600519'), expect.anything()))
    await waitFor(() => expect(fetchAPI).toHaveBeenCalledWith('/live-trading/transactions/1', { method: 'DELETE' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('删除流水'), 'success'))
  })

  it('改方向走确认后调用 flip 接口并提示金额不变、只重算本股票', async () => {
    mockApi()
    vi.mocked(fetchAPI).mockImplementation(async (path: string, init?: any) => {
      if (path === '/live-trading/transactions/1/flip-direction' && init?.method === 'POST') {
        return { ok: true, rebuild: { trades_created: 0, positions_created: 0 } }
      }
      return mockApiFetch(path)
    })
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    await user.click(screen.getAllByRole('button', { name: '改方向' })[0])
    await waitFor(() => expect(confirmAction).toHaveBeenCalledWith(expect.stringContaining('金额不变'), expect.anything()))
    await waitFor(() => expect(fetchAPI).toHaveBeenCalledWith('/live-trading/transactions/1/flip-direction', { method: 'POST' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('翻转方向'), 'success'))
  })

  it('金额列所有行显示现金符号，未过滤时不显示盈亏列和配对线', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    // 两笔买入是现金流出，一笔卖出是现金流入
    expect(screen.getAllByText('-1,000.00').length).toBe(2)
    expect(screen.getAllByText('+1,000.00').length).toBe(1)
    expect(screen.queryByText('盈亏')).toBeNull()
    expect(screen.queryAllByTestId('tx-pair-line').length).toBe(0)
  })

  it('按股票过滤后显示盈亏和买卖线，点击行高亮配对行', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    await user.click(screen.getAllByRole('button', { name: '只看 600519 的流水' })[0])
    await waitFor(() => expect(screen.getByText('原始逐笔流水 · 共 2 条')).toBeTruthy())

    expect(screen.getByText('盈亏')).toBeTruthy()
    expect(screen.getByTestId('tx-operation-header').className).toContain('sticky')
    expect(screen.getAllByTestId('tx-operation-cell')[0].className).toContain('sticky')
    // 过滤态表格宽度需抵消左侧 26px 配对线轨道，避免横向滚动条
    const txTable = screen.getByTestId('tx-operation-header').closest('table')!
    expect(txTable.style.marginLeft).toBe('26px')
    expect(txTable.style.width).toContain('calc(100% - 26px)')
    await waitFor(() => expect(screen.getAllByTestId('tx-pair-line').length).toBeGreaterThan(0))
    // 买入 100@10 费用 1，卖出 100@10 费用 1：已实现盈亏 -2
    expect(screen.getAllByText(/-2\.00/).length).toBeGreaterThan(0)
    // 买入数量后显示已卖出数：去掉括号、后缀小字号
    const soldQtySuffix = screen.getByTestId('tx-sold-qty')
    expect(soldQtySuffix.textContent).toBe('-100')
    expect(soldQtySuffix.className).toContain('text-[10px]')

    const buyRow = screen.getByText('买入').closest('tr')!
    const sellRow = screen.getByText('卖出').closest('tr')!
    await user.click(sellRow)
    await waitFor(() => expect(sellRow.className).toContain('bg-primary/15'))
    expect(buyRow.className).toContain('bg-primary/[0.07]')
  })

  it('行内操作按钮不触发行高亮', async () => {
    mockApi()
    vi.mocked(confirmAction).mockResolvedValue(false)
    const user = userEvent.setup()
    renderPage()
    await openTxTab(user)

    await user.click(screen.getAllByRole('button', { name: '只看 600519 的流水' })[0])
    await waitFor(() => expect(screen.getByText('原始逐笔流水 · 共 2 条')).toBeTruthy())

    const buyRow = screen.getByText('买入').closest('tr')!
    await user.click(within(buyRow).getByRole('button', { name: '改方向' }))
    await waitFor(() => expect(confirmAction).toHaveBeenCalled())
    expect(buyRow.className).not.toContain('bg-primary/15')
  })
})

// 复用 mockApi 里的实现：把安装逻辑抽出来，便于上面覆盖单个 mutation 路径
function mockApiFetch(path: string) {
  const all = [
    tx(1, '600519', 'buy', '2026-01-01 10:00:00'),
    tx(2, '600519', 'sell', '2026-01-02 10:00:00'),
    tx(3, '000001', 'buy', '2026-01-03 10:00:00'),
  ]
  if (path === '/live-trading/accounts') return Promise.resolve({ accounts: [{ id: 1, name: '主账户', broker: '', initial_capital: 100000, cost_method: 'fifo' }] })
  if (path.startsWith('/live-trading/positions')) return Promise.resolve({ positions: [] })
  if (path.startsWith('/live-trading/trades')) return Promise.resolve({ trades: [] })
  if (path.startsWith('/live-trading/alerts')) return Promise.resolve({ alerts: [] })
  if (path.startsWith('/live-trading/transactions') && path.includes('limit=100000')) return Promise.resolve({ transactions: [] })
  if (path.startsWith('/live-trading/transactions')) return Promise.resolve({ total: all.length, limit: 20, offset: 0, transactions: all })
  return Promise.resolve([])
}
