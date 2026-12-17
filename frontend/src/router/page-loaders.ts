import { lazy } from 'react'

export const pageLoaders = {
  login: () => import('@/pages/Login'),
  dashboard: () => import('@/pages/Dashboard'),
  gettingStarted: () => import('@/pages/GettingStarted'),
  stocks: () => import('@/pages/Stocks'),
  cashFlows: () => import('@/pages/CashFlows'),
  opportunities: () => import('@/pages/Opportunities'),
  paperTrading: () => import('@/pages/PaperTrading'),
  liveTrading: () => import('@/pages/LiveTrading'),
  assistant: () => import('@/pages/Assistant'),
  alerts: () => import('@/pages/PriceAlerts'),
  agents: () => import('@/pages/Agents'),
  evaluations: () => import('@/pages/Evaluations'),
  history: () => import('@/pages/History'),
  dataSources: () => import('@/pages/DataSources'),
  settings: () => import('@/pages/Settings'),
  analysisDetail: () => import('@/pages/AnalysisDetail'),
  review: () => import('@/pages/Review'),
  tasks: () => import('@/pages/Tasks'),
} as const

export type RouteKey = keyof typeof pageLoaders

export const routePages = {
  LoginPage: lazy(pageLoaders.login),
  DashboardPage: lazy(pageLoaders.dashboard),
  GettingStartedPage: lazy(pageLoaders.gettingStarted),
  StocksPage: lazy(pageLoaders.stocks),
  CashFlowsPage: lazy(pageLoaders.cashFlows),
  OpportunitiesPage: lazy(pageLoaders.opportunities),
  PaperTradingPage: lazy(pageLoaders.paperTrading),
  LiveTradingPage: lazy(pageLoaders.liveTrading),
  AssistantPage: lazy(pageLoaders.assistant),
  PriceAlertsPage: lazy(pageLoaders.alerts),
  AgentsPage: lazy(pageLoaders.agents),
  EvaluationsPage: lazy(pageLoaders.evaluations),
  HistoryPage: lazy(pageLoaders.history),
  DataSourcesPage: lazy(pageLoaders.dataSources),
  SettingsPage: lazy(pageLoaders.settings),
  AnalysisDetailPage: lazy(pageLoaders.analysisDetail),
  ReviewPage: lazy(pageLoaders.review),
  TasksPage: lazy(pageLoaders.tasks),
} as const

const routeMatchers: Array<{ key: RouteKey; matches: (pathname: string) => boolean }> = [
  { key: 'login', matches: pathname => pathname === '/login' },
  { key: 'dashboard', matches: pathname => pathname === '/' },
  { key: 'gettingStarted', matches: pathname => pathname === '/getting-started' },
  { key: 'stocks', matches: pathname => pathname === '/portfolio' },
  { key: 'cashFlows', matches: pathname => pathname === '/cash-flows' },
  { key: 'opportunities', matches: pathname => pathname === '/opportunities' },
  { key: 'paperTrading', matches: pathname => pathname === '/paper-trading' },
  { key: 'liveTrading', matches: pathname => pathname === '/live-trading' },
  { key: 'assistant', matches: pathname => pathname === '/assistant' || pathname.startsWith('/assistant/') },
  { key: 'alerts', matches: pathname => pathname === '/alerts' },
  { key: 'agents', matches: pathname => pathname === '/agents' },
  { key: 'evaluations', matches: pathname => pathname === '/evaluations' },
  { key: 'history', matches: pathname => pathname === '/history' },
  { key: 'dataSources', matches: pathname => pathname === '/datasources' },
  { key: 'settings', matches: pathname => pathname === '/settings' },
  { key: 'analysisDetail', matches: pathname => pathname.startsWith('/analysis/') },
  { key: 'review', matches: pathname => pathname === '/review' },
  { key: 'tasks', matches: pathname => pathname === '/tasks' },
]

export function resolveRouteKey(pathname: string): RouteKey | null {
  return routeMatchers.find(({ matches }) => matches(pathname))?.key || null
}

export function preloadRoute(pathname: string): void {
  const key = resolveRouteKey(pathname)
  if (!key) return
  void pageLoaders[key]().catch(() => {})
}