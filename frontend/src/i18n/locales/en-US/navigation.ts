import type { TranslationShape } from '../../resource-types'
import { navigation as zhNavigation } from '../zh-CN/navigation'

export const navigation = {
  items: {
    gettingStarted: 'Guide center',
    home: 'Home',
    portfolio: 'Portfolio',
    opportunities: 'Opportunities',
    paperTrading: 'Paper trading',
    liveTrading: 'Live trading',
    assistant: 'Assistant',
    alerts: 'Alerts',
    agents: 'Agents',
    tasks: 'Tasks',
    evaluations: 'Evaluation',
    review: 'Review',
    history: 'History',
    dataSources: 'Data sources',
    settings: 'Settings',
  },
} as const satisfies TranslationShape<typeof zhNavigation>