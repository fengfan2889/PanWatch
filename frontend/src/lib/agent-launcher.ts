/** 本地同步组件的网页调起流程。
 *
 * 健康检查失败时尝试自定义协议，并在有限时间内轮询等待组件就绪。
 * 依赖通过参数注入，便于测试真实的失败/超时分支。
 */

export const AGENT_LAUNCH_URL = 'panwatch-agent://launch'

export interface AgentLauncherOptions {
  /** 探测本地组件是否就绪。 */
  probe: () => Promise<boolean>
  /** 触发本机协议；浏览器可能要求用户确认。 */
  launch: () => void
  /** 等待下一次探测；默认 1 秒。 */
  sleep?: (milliseconds: number) => Promise<void>
  /** 调起后的探测次数；默认 20 次。 */
  attempts?: number
}

/** 确保本地组件运行；已运行则不重复调起。
 *
 * @returns 就绪返回 true，调起失败或超时返回 false。
 */
export async function ensureAgentRunning(options: AgentLauncherOptions): Promise<boolean> {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => window.setTimeout(resolve, ms)))
  const attempts = options.attempts ?? 20
  if (await options.probe()) return true
  options.launch()
  for (let index = 0; index < attempts; index += 1) {
    await sleep(1000)
    if (await options.probe()) return true
  }
  return false
}
