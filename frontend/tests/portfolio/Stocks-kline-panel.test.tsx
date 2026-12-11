import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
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

// 洞察弹窗本体有 2000 行且自带大量请求，这里只验证页面级串联，用轻量替身
vi.mock('@panwatch/biz-ui/components/stock-insight-modal', () => ({
  default: ({ open, sideBySide, onRequestKline }: { open: boolean; sideBySide?: boolean; onRequestKline?: () => void }) => (
    open ? (
      <div role="dialog" data-side-by-side={String(!!sideBySide)}>
        <button type="button" onClick={() => onRequestKline?.()}>洞察内 K 线入口</button>
      </div>
    ) : null
  ),
}))

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })

const total = {
  total_market_value: 0, total_cost: 0, total_pnl: 0, total_pnl_pct: 0,
  total_daily_pnl: 0, available_funds: 0, total_assets: 0,
}
const stock = { id: 1, symbol: '600887', name: '伊利股份', market: 'CN', asset_type: 'stock', agents: [] }
const suggestion = {
  id: 1, action: 'buy', action_label: '买入', signal: '放量突破', reason: '量价配合',
  should_alert: true, agent_name: 'intraday_monitor', agent_label: '盘中监测',
  created_at: '2026-12-10T09:30:00Z', is_expired: false, stock_market: 'CN',
}

const position = {
  id: 1, stock_id: 1, symbol: '600887', name: '伊利股份', market: 'CN',
  cost_price: 8, quantity: 100, invested_amount: null, trading_style: '',
  current_price: null, change_pct: null, daily_move_status: 'closed',
}

const mockApi = (withSuggestion = false, withPosition = false) => {
  vi.mocked(klinesApi.summaryBatch).mockResolvedValue({})
  vi.mocked(fetchAPI).mockImplementation(async path => {
    if (path === '/stocks') return [stock]
    if (path.startsWith('/portfolio/summary')) {
      return { accounts: withPosition ? [{ id: 1, name: '账户A', available_funds: 0, positions: [position] }] : [], total }
    }
    if (path === '/quotes/batch') return [{ symbol: '600887', market: 'CN', current_price: 28.35, change_pct: 0.5, daily_move_status: 'closed' }]
    if (path === '/stocks/markets/status') return []
    if (path.startsWith('/klines/')) {
      // 面板要用末根 K 线日期显示“数据截至”，给两根固定日线即可
      return {
        symbol: '600887', market: 'CN', days: 120, interval: '1d',
        klines: [
          { date: '2026-12-09', open: 28.1, close: 28.2, high: 28.4, low: 28.0, volume: 1000 },
          { date: '2026-12-10', open: 28.2, close: 28.35, high: 28.5, low: 28.1, volume: 1200 },
        ],
      }
    }
    if (path.startsWith('/suggestions')) return withSuggestion ? { 'CN:600887': suggestion } : {}
    if (path === '/price-alerts') return []
    return []
  })
}

const renderPage = () => render(
  <MemoryRouter><MarketColorProvider><StocksPage /></MarketColorProvider></MemoryRouter>,
)

const klinePanel = () => document.querySelector('[data-stock-kline-panel]')

describe('Stocks 并排 K 线面板', () => {
  it('点击名称同时打开洞察弹窗与右侧 K 线面板，且弹窗进入并排布局', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '伊利股份' }))

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(klinePanel()).not.toBeNull()
    expect(screen.getByRole('dialog').getAttribute('data-side-by-side')).toBe('true')
  })

  it('点击代码同时打开历史交易与右侧 K 线面板，关闭面板后弹窗仍在', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '600887' }))

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(klinePanel()).not.toBeNull()

    await user.click(screen.getByRole('button', { name: '关闭 K 线面板' }))
    await waitFor(() => expect(klinePanel()).toBeNull())
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('代码弹窗开着时点名称，一次点击就要切到名称弹窗', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '600887' }))
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())

    await user.click(await screen.findByRole('button', { name: '伊利股份' }))

    // 只能剩一个弹窗，且必须是名称入口的洞察弹窗（带 data-side-by-side）。
    // 若这里查到 0 个，说明这次点击只关掉了代码弹窗、没开新的。
    await waitFor(() => {
      const dialogs = screen.queryAllByRole('dialog')
      expect(dialogs).toHaveLength(1)
      expect(dialogs[0].getAttribute('data-side-by-side')).toBe('true')
    })
  })

  it('AI 建议弹窗开着时点名称，一次点击就要切到名称弹窗', async () => {
    mockApi(true)
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    const [aiBadge] = await screen.findAllByRole('button', { name: /买入/ })
    await user.click(aiBadge)
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())

    await user.click(await screen.findByRole('button', { name: '伊利股份' }))

    await waitFor(() => {
      const dialogs = screen.queryAllByRole('dialog')
      expect(dialogs).toHaveLength(1)
      expect(dialogs[0].getAttribute('data-side-by-side')).toBe('true')
    })
  })

  it('点代码弹窗的叉号会同时关闭右侧 K 线面板', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '600887' }))
    await waitFor(() => expect(klinePanel()).not.toBeNull())

    // 洞察弹窗在本测试里是轻量替身，用真实的历史交易弹窗验证叉号联动
    const dialog = screen.getByRole('dialog')
    const closeButton = dialog.querySelector('button.absolute.right-4') as HTMLElement
    expect(closeButton).not.toBeNull()
    await user.click(closeButton)

    await waitFor(() => {
      expect(screen.queryAllByRole('dialog')).toHaveLength(0)
      expect(klinePanel()).toBeNull()
    })
  })

  it('点其它入口区域关闭弹窗时保留右侧 K 线面板', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '600887' }))
    await waitFor(() => expect(klinePanel()).not.toBeNull())

    // 点页面上的持仓 tab，走 Radix 的「外部点击关闭」，不是叉号
    const [positionsTab] = screen.getAllByRole('button', { name: /^持仓/ })
    await user.click(positionsTab)

    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
    expect(klinePanel()).not.toBeNull()
  })

  it('洞察弹窗内的 K 线入口复用了同一个右侧面板', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '伊利股份' }))
    await waitFor(() => expect(klinePanel()).not.toBeNull())

    await user.click(screen.getByRole('button', { name: '关闭 K 线面板' }))
    await waitFor(() => expect(klinePanel()).toBeNull())

    await user.click(screen.getByRole('button', { name: '洞察内 K 线入口' }))
    await waitFor(() => expect(klinePanel()).not.toBeNull())
  })

  it('点 AI 建议徽章时，面板挂载不会把建议详情关掉', async () => {
    mockApi(true)
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    const [aiBadge] = await screen.findAllByRole('button', { name: /买入/ })
    await user.click(aiBadge)

    await waitFor(() => expect(klinePanel()).not.toBeNull())
    // 建议详情要一直留着，不能被面板挂载抢焦点触发的外部点击关掉
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(screen.getByRole('dialog').textContent).toContain('放量突破')
  })

  it('持仓页点名称同样打开右侧 K 线面板', async () => {
    mockApi(false, true)
    const user = userEvent.setup()
    renderPage()

    const [nameButton] = await screen.findAllByRole('button', { name: '伊利股份' })
    await user.click(nameButton)

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(klinePanel()).not.toBeNull()
    expect(screen.getByRole('dialog').getAttribute('data-side-by-side')).toBe('true')
  })

  it('K 线工具栏挂在面板标题栏上，图表自身不再重复渲染', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '伊利股份' }))
    await waitFor(() => expect(klinePanel()).not.toBeNull())

    const header = document.querySelector('[data-stock-kline-panel] header') as HTMLElement
    expect(header).not.toBeNull()
    for (const label of ['日K', '周K', '月K', '强弱线', 'KDJ', 'BOLL', '重置', '刷新']) {
      expect(within(header).getByRole('button', { name: label })).toBeTruthy()
    }
    // 工具栏搬走后，图表自己的标题行不应再出现
    expect(screen.queryByText('K线图')).toBeNull()

    // 重置按钮点下去不应报错（图表库在 jsdom 里没加载，等价于空操作）
    await user.click(within(header).getByRole('button', { name: '重置' }))
    expect(within(header).getByRole('button', { name: '重置' })).toBeTruthy()

    const rsi = within(header).getByRole('button', { name: '强弱线' })
    expect(rsi.className).toContain('bg-primary')
    await user.click(rsi)
    expect(rsi.className).not.toContain('bg-primary')
  })

  it('面板标题栏显示数据截至日期与本次刷新时刻', async () => {
    mockApi()
    const user = userEvent.setup()
    renderPage()

    await user.click(await screen.findByRole('button', { name: /^关注/ }))
    await user.click(await screen.findByRole('button', { name: '伊利股份' }))
    await waitFor(() => expect(klinePanel()).not.toBeNull())

    const header = document.querySelector('[data-stock-kline-panel] header') as HTMLElement
    // 末根 K 线日期决定“数据截至”，与 HTTP 响应时间无关
    await waitFor(() => expect(within(header).getByText('数据截至 2026-12-10')).toBeTruthy())
    expect(within(header).getByText(/刷新于 \d{2}:\d{2}:\d{2}/)).toBeTruthy()
  })
})
