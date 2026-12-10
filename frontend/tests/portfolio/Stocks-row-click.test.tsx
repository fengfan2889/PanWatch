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
})
