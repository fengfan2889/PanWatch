# 任务中心菜单 — 设计说明

状态：待确认（模块级改动，确认后实现）
版本：草稿 0.1
日期：2026-12-16

## 0. 已确认决策

1. 范围：**全部任务** — Agent 定时任务 + 系统调度任务 + 价格提醒规则 + 助手任务；但 **Agent 不重复做**，Agent 页已有，任务中心仅做链接跳转。
2. 手动执行反馈：**按任务是否有数据返回决定** — 有结构化结果的展示结果摘要，无结果的提示已提交/已触发。
3. 菜单位置：新增一级导航页「任务中心」（`/tasks`），不动 Agent 页。
4. 列表操作：手动执行 + 运行历史入口。

## 1. 目标

新增一个统一查看与手动触发系统各类任务的页面，解决「任务散落在 Agent 页、价格提醒页、调度器内部，无法一处总览和手动运行」的问题：

- 一个页面列出系统当前所有可调度的任务；
- 每项显示名称、类型、启用/调度状态、上次运行、下次运行；
- 提供「立即执行」按钮，按任务能力返回执行结果摘要；
- 每项提供「运行历史」入口，跳转到对应历史/日志视图。

## 2. 任务分类与数据源

| 类别 | 来源 | 列表接口 | 手动执行 | 历史入口 |
| --- | --- | --- | --- | --- |
| Agent 定时任务 | `AgentConfig` | 复用 `GET /api/agents` | **不在本页执行**，按钮跳 `/agents` | 跳 `/agents` 的 history |
| 系统调度任务 | 固定 job（价格提醒扫描、S/R 同步、模拟盘扫描/盘前/汇总、实操盘扫描、上下文评估/清理/机会刷新、MCP 日志清理） | 新增 `GET /api/tasks/system` | 新增 `POST /api/tasks/system/{key}/run` | 任务自身日志/结果接口，暂无的显示「无独立历史」 |
| 价格提醒规则 | `PriceAlertRule` | 新增 `GET /api/tasks/price-alerts`（或复用 `/price-alerts` 加投影） | 复用 `POST /price-alerts/scan`（全量）与 `/{id}/test`（单条 dry-run） | 跳 `/alerts` 并带 rule 参数打开命中历史 |
| 助手任务 | `AssistantTaskRun` | 复用 `GET /api/assistant/activity`（仅活跃）＋新增近期任务列表投影 | 复用 `POST /assistant/conversations/{id}/tasks` 需会话上下文，**不提供直接重跑**；只展示状态与跳转 | 跳 `/assistant/{conversation_id}` |

> 说明：助手任务是「一次性对话任务」，没有独立的「重新执行」语义（依赖原会话上下文），因此只展示与跳转，不提供手动执行按钮。若你希望也支持重跑，请确认——需要复用 retry 接口。

## 3. 数据模型/接口改动

### 3.1 新增后端模块 `src/modules/tasks/`

- `registry.py`：定义系统任务的静态元数据（key、名称、类型、调度表达式、来源模块、是否有结构化结果、历史入口）；不落库，从 `scheduler_registry` 读运行状态与 next_run。
- `api.py`：`GET /api/tasks`（聚合全部类别）、`GET /api/tasks/system/{key}`（详情）、`POST /api/tasks/system/{key}/run`（手动触发）。
- 系统任务触发走 `server.py` 暴露的调度器单例（price_alert / paper_trading / live_trading / context）+ MCP 日志清理函数；无单例（CLI）时返回明确错误。

### 3.2 聚合接口 `GET /api/tasks`

返回结构（示例）：

```json
{
  "generated_at": "...",
  "groups": [
    {
      "kind": "system",
      "label": "系统调度任务",
      "items": [
        {
          "key": "price_alert_scan",
          "name": "价格提醒扫描",
          "enabled": true,
          "schedule": "每 60 秒",
          "running": true,
          "last_run": "...",
          "next_run": "...",
          "runnable": true,
          "has_result": true,
          "history": null
        }
      ]
    },
    { "kind": "agent", "label": "Agent 定时任务", "items": [...], "link": "/agents" },
    { "kind": "price_alert", "label": "价格提醒规则", "items": [...] },
    { "kind": "assistant", "label": "助手任务", "items": [...] }
  ]
}
```

### 3.3 手动执行 `POST /api/tasks/system/{key}/run`

- 按 key 分派到对应调度器的幂等方法（如 `price_alert_scheduler.trigger_once()`、`trigger_sr_sync()`、`context_maintenance_scheduler.evaluate_once()`）。
- 有结构化结果的任务（价格提醒扫描、S/R 同步、上下文评估/清理）同步返回结果摘要 JSON。
- 无结果或长耗时任务（模拟盘/实操盘扫描）返回 `{ok, queued:true}` 并提示去对应页面看结果。
- 失败返回明确 API 错误码，不吞异常。

## 4. 前端改动

- 新增 `frontend/src/pages/Tasks.tsx`：分组卡片列表，每组展示任务项与状态标签；「立即执行」按钮 + 「运行历史」入口；执行结果用 Dialog 展示 JSON 摘要。
- `App.tsx`：NAV_ITEMS 加 `{to:'/tasks', icon:ListChecks|Timer, labelKey:'tasks'}`，Routes 加 `/tasks`。
- `router/page-loaders.ts`：`pageLoaders`/`routePages`/`routeMatchers` 三处加 tasks。
- i18n：两份 `navigation.ts` 加 `tasks`；两份 `configuration.ts` 加任务中心文案（标题、列名、状态、按钮、结果标题、错误提示）。
- 遵循 UI 约定：共享 Button/Dialog/Badge，滚动区加 `scrollbar`，不用原生弹窗/选择框。

## 5. 影响范围

- 后端：新增 `src/modules/tasks/`（registry + api）、`bootstrap/application.py` 注册路由、`server.py` 暴露必要单例（如尚未暴露的 MCP 清理函数）。
- 前端：新增 Tasks 页 + 导航/路由/预加载 + i18n。
- 测试：`tests/test_task_center.py`（聚合结构、系统任务触发分派、无结果任务的 queued 语义、权限/错误路径）；前端 Vitest（若有导航快照测试）。
- 不改动：Agent 页、价格提醒页、助手页的业务逻辑。

## 6. 验收口径

1. 侧边栏出现「任务中心」菜单，点击进入，四组任务都能展示；
2. Agent 组只显示摘要和「前往 Agent 页」链接，不在本页执行；
3. 系统调度任务显示运行中/停止、上次/下次运行时间；
4. 点「价格提醒扫描」的立即执行，返回 triggered/skipped 摘要；
5. 点「S/R 同步」的立即执行，返回 created/updated/errors 摘要；
6. 模拟盘扫描等无结果任务返回「已提交后台执行」；
7. 每项的「运行历史」跳转到正确页面或显示无独立历史；
8. 后端相关 pytest 通过，前端 `tsc -b`/`build`/`check:ui` 通过；
9. 无任务的组显示空状态，不报错；调度器未启动（CLI）时系统组显示不可用而非崩溃。

## 7. 风险与缓解

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 触发长耗时任务阻塞请求 | 模拟盘/实操盘扫描可能很慢 | 有结果的任务同步返回；长任务返回 queued，不等待 |
| 重复触发导致副作用 | 手动执行可能与定时任务撞车 | 复用各调度器已有的 `_running`/幂等保护；按钮执行中禁用 |
| Agent 功能重复 | Agent 页已有完整能力 | 任务中心对 Agent 只做只读展示 + 跳转，不复制触发逻辑 |
| 助手任务无法重跑 | 依赖会话上下文 | 明确标注「仅查看」，提供跳转，不伪造执行按钮 |
| 权限 | 手动执行是写操作 | 沿用应用全局鉴权（protected），不新增权限体系 |

## 8. 实施顺序

1. 用户确认设计；
2. 递增版本号；
3. 后端 registry + api + 路由注册；
4. 前端 Tasks 页 + 导航 + i18n；
5. 测试与快速回归；
6. 交付（默认不提交/不推送，部署另行确认）。
