import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAPI } from '@panwatch/api'
import { klinesApi } from '@panwatch/api/klines'
import StocksPage from '@/pages/Stocks'
import { MarketColorProvider } from '@/hooks/use-market-colors'

vi.mock('@panwatch/api', async importOriginal => ({
  ...await importOriginal<typeof import('@panwatch/api')>(),
  fetchAPI: vi.fn(),
}))
vi.mock('@panwatch/api/klines', () => ({ klinesApi: { summaryBatch: vi.fn() } }))

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })

const total = {
  total_market_value: 0, total_cost: 0, total_pnl: 0, total_pnl_pct: 0,
  total_daily_pnl: 0, available_funds: 0, total_assets: 0,
}

const position = {
  id: 1, stock_id: 1, symbol: '600519', name: '贵州茅台', market: 'CN',
  cost_price: 8, quantity: 100, invested_amount: null, trading_style: '',
  current_price: null, change_pct: null, daily_move_status: 'closed',
}

const stock = { id: 1, symbol: '600519', name: '贵州茅台', market: 'CN', asset_type: 'stock', agents: [] }

const mockApi = (positions: unknown[]) => {
  vi.mocked(klinesApi.summaryBatch).mockResolvedValue({})
  vi.mocked(fetchAPI).mockImplementation(async path => {
    if (path === '/stocks') return [stock]
    if (path.startsWith('/portfolio/summary')) {
      return { accounts: positions.length ? [{ id: 1, name: '账户A', available_funds: 0, positions }] : [], total }
    }
    if (path === '/quotes/batch') return [{ symbol: '600519', market: 'CN', current_price: 10, change_pct: 0, daily_move_status: 'closed' }]
    if (path === '/stocks/markets/status') return []
    if (path.startsWith('/suggestions')) return {}
    if (path === '/price-alerts') return []
    return []
  })
}

const renderPage = () => render(
  <MemoryRouter><MarketColorProvider><StocksPage /></MarketColorProvider></MemoryRouter>,
)

describe('Stocks 表格行点击', () => {
  it('关注列表整行点击不会弹出配置监控界面', async () => {
    mockApi([])
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    const row = (await screen.findByRole('button', { name: '600519' })).closest('tr')
    expect(row).not.toBeNull()

    await user.click(row!)

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByText('配置监控 Agent')).toBeNull()
  })

  it('持仓表的 Agent 单元格仍然可以打开配置监控界面', async () => {
    mockApi([position])
    const user = userEvent.setup()
    renderPage()

    const [agentCell] = await screen.findAllByRole('button', { name: /未配置 Agent/ })
    await user.click(agentCell)

    expect(await screen.findByText('配置监控 Agent')).toBeTruthy()
  })

  it('「仅预警」按钮在关注列表标题栏内，不在表格上方的筛选行', async () => {
    mockApi([])
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    const card = document.querySelector('[data-tour="watchlist"]') as HTMLElement
    expect(card).not.toBeNull()

    const onlyAlerts = await screen.findByRole('button', { name: '仅预警' })
    // 卡片第一个子节点就是标题栏；按钮必须落在里面，不能掉回表格上方的筛选行
    expect((card.firstElementChild as HTMLElement).contains(onlyAlerts)).toBe(true)

    // 点一下要能切到激活态，说明移位置后状态绑定没断
    expect(onlyAlerts.className).not.toContain('text-rose-600')
    await user.click(onlyAlerts)
    expect(onlyAlerts.className).toContain('text-rose-600')
  })

  it('关注表与持仓表都不被 p-4 内缩，起始位置结构一致', async () => {
    mockApi([position])
    const user = userEvent.setup()
    renderPage()

    // 持仓表：表格必须通栏，左右留白交给单元格，否则会比关注表右移 16px
    const [agentCell] = await screen.findAllByRole('button', { name: /未配置 Agent/ })
    const positionsTable = agentCell.closest('table') as HTMLElement
    expect(positionsTable).not.toBeNull()
    expect(positionsTable.closest('.p-4')).toBeNull()

    await user.click(screen.getByRole('button', { name: /^关注/ }))
    const watchlistCard = document.querySelector('[data-tour="watchlist"]') as HTMLElement
    const watchlistTable = watchlistCard.querySelector('table') as HTMLElement
    expect(watchlistTable).not.toBeNull()
    expect(watchlistTable.closest('.p-4')).toBeNull()
  })
})
