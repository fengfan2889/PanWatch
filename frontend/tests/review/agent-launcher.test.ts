import { describe, expect, it } from 'vitest'
import { AGENT_LAUNCH_URL, ensureAgentRunning } from '@/lib/agent-launcher'

describe('本地组件调起', () => {
  it('已运行时不重复调起', async () => {
    let launched = false
    const ready = await ensureAgentRunning({
      probe: async () => true,
      launch: () => { launched = true },
      attempts: 3,
      sleep: async () => undefined,
    })

    expect(ready).toBe(true)
    expect(launched).toBe(false)
  })

  it('未运行时调起并轮询到就绪', async () => {
    let probes = 0
    let launched = false
    const ready = await ensureAgentRunning({
      probe: async () => ++probes >= 2,
      launch: () => { launched = true },
      attempts: 3,
      sleep: async () => undefined,
    })

    expect(ready).toBe(true)
    expect(launched).toBe(true)
    expect(probes).toBe(2)
  })

  it('超时后返回失败且只调起一次', async () => {
    let launches = 0
    let sleeps = 0
    const ready = await ensureAgentRunning({
      probe: async () => false,
      launch: () => { launches += 1 },
      attempts: 3,
      sleep: async () => { sleeps += 1 },
    })

    expect(ready).toBe(false)
    expect(launches).toBe(1)
    expect(sleeps).toBe(3)
    expect(AGENT_LAUNCH_URL).toBe('panwatch-agent://launch')
  })
})
