# 客户端扩展需求与设计：IDEA 插件 + 移动端 App

> 状态：设计稿（未开发）
> 适用版本：PanWatch 当前 main（含 nginx context path `/panwatch` 支持）
> 目标读者：项目作者本人（自用）

---

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| IDEA 插件能否实现？ | **能**。后端已有持仓、逐笔流水、AI 建议/深度报告接口，插件只需 HTTP + JWT，无需改后端 |
| 需要后端改造吗？ | 插件**不需要**；App 若要做推送，需要新增设备注册与推送通道 |
| 现在有 App 客户端吗？ | **没有原生 App**。只有 Web SPA + 可安装 PWA（`manifest.json` + `sw.js`，`display: standalone`） |
| App 推荐路线 | 用 **Capacitor 包装现有 React 前端**，复用绝大部分代码；不建议重写 |

---

# 第一部分：IDEA 插件

## 1. 需求背景

写代码时不想切浏览器看持仓。希望在 IDEA 侧边栏常驻一个面板：

1. 展示当前持仓表格
2. 点「编号」（股票代码）→ 看这只票的交易历史
3. 点「名称」→ 看这只票的 AI 分析

自用、不发布到 JetBrains Marketplace，所以不需要审核、签名和兼容性矩阵，只需本地安装。

## 2. 可行性分析

### 2.1 数据是否齐备

| 需求 | 现有接口 | 结论 |
|---|---|---|
| 持仓表格 | `GET /api/live-trading/positions` | ✅ 字段齐全，含现价、浮盈、成本 |
| 交易历史 | `GET /api/live-trading/transactions?symbol=` | ✅ 逐笔买卖流水，含费用分项 |
| AI 分析 | `GET /api/suggestions/{symbol}`、`POST /api/insights/batch` | ✅ 最新建议 + 行情 + K 线摘要 |
| 深度报告（可选） | `GET /api/agents/tradingagents/analysis?stock_symbol=&analysis_date=` | ✅ 有，但需先知道分析日期 |
| 触发分析（可选） | `POST /api/agents/{agent_name}/trigger` + SSE 进度 | ✅ 有，但耗时较长 |

结论：**核心三件事的数据全部现成，插件是纯客户端开发，不需要动后端。**

### 2.2 认证与网络

- 登录：`POST /api/auth/login`，body `{username, password}`，返回 `data.token` 与 `data.expires_at`
- 鉴权：请求头 `Authorization: Bearer <token>`
- 有效期：JWT 30 天，无 refresh token
- 插件是 JVM 进程，**不受浏览器 CORS 限制**；后端也已是 `allow_origins=["*"]`
- 若后端挂在 `/pw` 下，`baseUrl` 填 `http://192.168.13.202:27292/pw` 即可

### 2.3 为什么不用 MCP

后端 `/mcp` 已存在，但只有 5 个只读工具（`get_portfolio`、`get_stock_quote`、`get_technical_analysis`、`get_stock_suggestions`、`get_watchlist`），**没有交易流水工具**，且 PAT 只有 `mcp:read` 一个 scope。

插件直接用 REST 更简单；MCP 可作为后续「让 AI 读取插件上下文」的扩展点，不作为本期方案。

## 3. 功能需求

### 3.1 必做（MVP）

| 编号 | 功能 | 说明 |
|---|---|---|
| F1 | 登录与凭据保存 | 输入服务器地址、用户名、密码；凭据存入 IDEA `PasswordSafe` |
| F2 | 持仓表格 | 列：代码、名称、持仓、成本价、现价、浮动盈亏、盈亏率、账户 |
| F3 | 手动刷新 | 工具栏刷新按钮，显示最后刷新时间 |
| F4 | 点代码看交易历史 | 弹窗表格：日期、方向、价格、数量、金额、费用 |
| F5 | 点名称看 AI 分析 | 弹窗展示最新 AI 建议 + 关键行情 + K 线摘要 |
| F6 | 错误与空态 | 未登录、401、网络失败、无持仓 均有明确提示 |

### 3.2 选做（M2）

| 编号 | 功能 | 说明 |
|---|---|---|
| F7 | 自动刷新 | 可配 30s / 60s / 关闭，默认 60s |
| F8 | 账户切换 | 多账户下拉筛选（对应 `account_id`） |
| F9 | 深度分析入口 | 按 `stock_symbol` 取最近一次 TradingAgents 报告；没有则提示去 Web 触发 |
| F10 | 双击打开 Web 详情 | 用系统浏览器打开 `${baseUrl}/portfolio?symbol=...` |
| F11 | 排序 | 按盈亏率、代码排序 |

### 3.3 非目标

- 不做交易下单、改持仓、改提醒
- 不做 Agent 配置、数据源配置
- 不做多用户（后端本身是单用户）
- 不做离线缓存（持仓有时效性，缓存反而误导）

## 4. 交互设计

### 4.1 主面板

```
┌─ PanWatch ────────────────── [⟳] [账户▾] ─┐
│ 代码      名称     持仓   成本    现价   盈亏率 │
│ 600519   贵州茅台   100  1680.0  1712.5  +1.9% │
│ 000001   平安银行  2000    11.2    10.8  -3.6% │
│ ...                                          │
├──────────────────────────────────────────────┤
│ 已更新 14:32:05 · 2 个账户 · 5 只持仓          │
└──────────────────────────────────────────────┘
```

- 「代码」「名称」两列做成可点击样式：鼠标悬停变手型 + 下划线，提示可点
- 盈亏颜色遵循 A 股习惯：**涨红跌绿**
- 数字右对齐，等宽字体

### 4.2 交易历史弹窗

```
┌ 600519 贵州茅台 · 交易历史 ──────────────┐
│ 日期        方向  价格     数量   金额     费用  │
│ 2026-11-12  买入  1680.00  100  168000  ¥52.3 │
│ 2026-11-28  卖出  1712.50  100  171250  ¥61.8 │
│                                    合计盈亏 +¥3.1k │
└──────────────────────────────────────────┘
```

- 数据源：`GET /api/live-trading/transactions?symbol=600519&account_id=`
- 按时间升序；买入/卖出用颜色区分
- 顶部显示汇总：买入总额、卖出总额、已实现盈亏（可由流水推算，或直接调 `/api/live-trading/trades` 取平仓记录）

### 4.3 AI 分析弹窗

```
┌ 600519 贵州茅台 · AI 分析 ───────────────┐
│ 现价 1712.50  +1.9%   建议：持有/观望      │
│ 更新时间 2026-12-04 09:15                │
│                                          │
│ 【结论】……                                │
│ 【理由】……                                │
│ 【风险】……                                │
│                                          │
│ [查看深度报告] [在浏览器打开]              │
└──────────────────────────────────────────┘
```

- 首选 `GET /api/suggestions/{symbol}?market=CN&limit=1`，展示最新建议（市场代码为大写 `CN` / `HK` / `US`）
- 若建议为空，降级调 `POST /api/insights/batch` 拿行情 + K 线摘要，提示「暂无 AI 建议」
- 深度报告：先 `GET /api/history?stock_symbol=600519&limit=1` 取最近日期，再调 `tradingagents/analysis`

## 5. 技术设计

### 5.1 技术选型

| 项 | 选择 | 理由 |
|---|---|---|
| 语言 | Kotlin | IntelliJ 平台事实标准 |
| 构建 | Gradle + `org.jetbrains.intellij.platform` 2.x | 官方推荐 |
| UI | Swing / `JBTable` + `DialogWrapper` | 轻量、启动快，不引入 JCEF |
| HTTP | JDK 内置 `java.net.http.HttpClient` | 零额外依赖 |
| JSON | `kotlinx.serialization` | 编译期安全，避免依赖 IDE 内置库 |
| 并发 | Kotlin Coroutines + `Dispatchers.IO` | 请求不阻塞 EDT |
| 凭据 | `PasswordSafe`（`CredentialStore`） | IDEA 自带加密存储 |

### 5.2 模块划分

```
com.panwatch.idea
├── PanWatchPlugin.kt            // 插件入口（可选）
├── settings/
│   ├── PanWatchSettings.kt      // PersistentStateComponent
│   └── SettingsPanel.kt         // 配置界面
├── auth/
│   ├── AuthService.kt           // 登录、token 缓存、401 处理
│   └── CredentialStore.kt       // PasswordSafe 封装
├── api/
│   ├── PanWatchClient.kt        // HttpClient + 统一响应解包
│   └── models/                  // Position / Transaction / Suggestion
├── ui/
│   ├── PositionToolWindow.kt    // 主面板
│   ├── PositionTableModel.kt
│   ├── TransactionDialog.kt
│   └── AnalysisDialog.kt
└── util/
    └── Format.kt                // 金额、百分比、涨跌色
```

### 5.3 关键实现要点

**统一响应解包**

后端所有 `/api/*` 返回：

```json
{ "code": 0, "success": true, "data": {...}, "message": "" }
```

失败时 `success=false`，带 `error_code`。客户端统一封装：

```kotlin
suspend fun <T> get(path: String): T  // 解 data；success=false 抛 ApiException
```

**401 处理**

- 清空内存 token
- 主面板显示「登录已过期，点击重新登录」
- 若设置里开启「保存密码自动登录」，则自动重新 `POST /api/auth/login`；默认关闭

**线程模型**

- 所有网络请求在 `Dispatchers.IO`
- UI 更新用 `ApplicationManager.getApplication().invokeLater {}` 或 `withContext(Dispatchers.Main)`
- 自动刷新用 `com.intellij.util.Alarm`，插件卸载时 `Alarm.cancelAllRequests()`

**表格渲染**

- `JBTable` + 自定义 `TableCellRenderer`
- 盈亏列按数值着色：`>0` 红、`<0` 绿、`=0` 中性（遵循 A 股习惯）
- 代码/名称列设置 `Cursor.HAND_CURSOR`，`MouseAdapter` 判断点击列索引

**点击事件映射**

```kotlin
table.addMouseListener(object : MouseAdapter() {
    override fun mouseClicked(e: MouseEvent) {
        val col = table.columnAtPoint(e.point)
        val row = table.rowAtPoint(e.point)
        when (col) {
            0 -> openTransactionDialog(model.symbolAt(row))   // 代码 → 交易历史
            1 -> openAnalysisDialog(model.symbolAt(row))      // 名称 → AI 分析
        }
    }
})
```

**配置项**

```kotlin
class PanWatchSettings : PersistentStateComponent<State> {
    data class State(
        var baseUrl: String = "http://192.168.13.202:27292/pw",
        var username: String = "",
        var accountId: Int? = null,
        var refreshSeconds: Int = 60,
        var autoRelogin: Boolean = false,
    )
}
```

密码与 token 不放 settings（会明文落到 XML），放 `PasswordSafe`。

### 5.4 接口映射表

| 场景 | 方法 | 路径 | 关键参数 |
|---|---|---|---|
| 登录 | POST | `/api/auth/login` | `{username, password}` |
| 认证状态 | GET | `/api/auth/status` | — |
| 账户列表 | GET | `/api/accounts` | — |
| 持仓 | GET | `/api/live-trading/positions` | `account_id`, `status=open` |
| 交易流水 | GET | `/api/live-trading/transactions` | `symbol`, `account_id` |
| 平仓记录 | GET | `/api/live-trading/trades` | `account_id`, `limit`, `offset` |
| AI 建议 | GET | `/api/suggestions/{symbol}` | `market`（CN/HK/US）, `limit`, `include_expired` |
| 行情+建议聚合 | POST | `/api/insights/batch` | `{items:[{symbol, market}]}` |
| 分析历史 | GET | `/api/history` | `stock_symbol`, `limit` |
| 深度报告 | GET | `/api/agents/tradingagents/analysis` | `stock_symbol`, `analysis_date` |

### 5.5 打包与安装

```bash
./gradlew buildPlugin
# 产物：build/distributions/panwatch-idea-0.1.0.zip
```

IDEA → Settings → Plugins → 齿轮 → Install Plugin from Disk → 选 zip → 重启。

自用不需要签名、不需要 Marketplace 账号。`plugin.xml` 里 `since-build` 设 233（2023.3），`until-build` 留空。

### 5.6 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M1 | 登录 + 持仓表格 + 手动刷新 | 面板能显示真实持仓，盈亏颜色正确 |
| M2 | 点代码看流水 + 点名称看 AI 建议 | 两个弹窗数据正确，空态有提示 |
| M3 | 自动刷新 + 账户切换 + 设置页 | 60s 自动更新，切换账户生效 |
| M4 | 深度报告入口 + 打包 | 生成 zip，重启 IDEA 后可用 |

### 5.7 风险与限制

| 风险 | 影响 | 应对 |
|---|---|---|
| 后端在内网，离开网络不可用 | 插件报错 | 明确提示「无法连接服务器」，保留上次数据并标注时间 |
| JWT 30 天过期 | 突然 401 | 提示重新登录；可选保存密码自动重登 |
| 单用户设计 | 换人用会看到同一份数据 | 自用场景可接受，不做多用户 |
| `/pw` 前缀配错 | 全部 404 | 设置页提供「测试连接」按钮，调 `/api/health` |
| IDEA 版本升级 API 变动 | 编译失败 | 锁定 `since-build`，只在自己版本上验证 |

---

# 第二部分：移动端 App

## 6. 现状：有没有 App？

**没有原生 App。** 现状是：

| 形态 | 状态 | 说明 |
|---|---|---|
| Web SPA | ✅ 有 | React + Vite，响应式，有移动端底部导航 |
| PWA | ⚠️ 部分 | 有 `manifest.json`、`sw.js`、`display: standalone`，可「添加到主屏幕」 |
| 原生 App | ❌ 无 | 没有 Android/iOS 工程 |

也就是说：手机浏览器打开后「添加到主屏幕」，已经能得到一个**图标 + 全屏 + 无地址栏**的类 App 体验，但仍有明显短板：

- 没有真正的推送（价格提醒只能靠轮询或站内通知）
- 没有后台刷新
- iOS 对 PWA 限制多（推送需 16.4+ 且必须添加到主屏幕）
- 无法上架、无法调用生物识别/安全存储等原生能力

## 7. 路线选择

| 路线 | 做法 | 复用度 | 能力 | 复杂度 |
|---|---|---|---|---|
| A. PWA 增强 | 补齐 manifest/离线/Web Push | 100% | 中（iOS 受限） | 低 |
| B. Capacitor 包装 | 现有 React 前端 + 原生壳 | ~90% | 高（推送/生物识别/安全存储） | 中 |
| C. React Native / Flutter 重写 | 全新客户端 | 0%（仅复用 API） | 最高 | 高 |

**建议：A 先做（补齐 PWA 短板），B 作为「真要一个能装的 App」的落地路径，不建议 C。**

理由：现有前端已经做了移动端适配（底部导航、安全区），Capacitor 可以直接套壳，主要工作量在原生能力和打包，而不是重写页面。

## 8. 需求（Capacitor 方案）

### 8.1 目标用户与场景

- 唯一用户：自己
- 场景：通勤路上看持仓、盘中收到价格提醒、临时查某只票的 AI 建议

### 8.2 MVP 功能范围

| 编号 | 功能 | 说明 |
|---|---|---|
| A1 | 登录 | 服务器地址可配，JWT 存安全存储 |
| A2 | 持仓列表 | 复用现有 `/portfolio` 页面，卡片式适配小屏 |
| A3 | 股票详情 | 行情 + K 线 + 最新 AI 建议 |
| A4 | 交易历史 | 复用流水接口，按股票筛选 |
| A5 | 价格提醒列表 | 查看/开关提醒 |
| A6 | 推送通知 | 价格触发时收到系统通知 |
| A7 | 下拉刷新 | 持仓、行情手动刷新 |

### 8.3 非目标（手机不做）

- Agent 配置、数据源配置、模型配置
- 模板导入导出、日志查看
- 多账户管理的高级设置（只做切换）
- 交易下单（后端也没有下单能力，只有持仓记账）

### 8.4 体验要求

- 首屏加载 < 2s（内网）
- 断网时明确提示，不展示过期数据冒充实时
- 支持深色模式（复用现有主题）
- 安全区适配（刘海屏/底部手势条）
- 后台切回前台自动刷新持仓

## 9. 技术设计

### 9.1 架构

```
┌─────────────────────────────────────────┐
│              Capacitor Shell            │
│  ┌───────────────────────────────────┐  │
│  │        React SPA（现有前端）        │  │
│  │  /portfolio /stock /alerts ...    │  │
│  └───────────────┬───────────────────┘  │
│                  │ REST + JWT           │
│  ┌───────────────┴───────────────────┐  │
│  │  Native Plugins                   │  │
│  │  Push / Preferences / Biometric   │  │
│  │  StatusBar / SplashScreen         │  │
│  └───────────────────────────────────┘  │
└──────────────────┬──────────────────────┘
                   │ HTTPS
        ┌──────────┴──────────┐
        │  PanWatch 后端       │
        │  FastAPI + SQLite    │
        └─────────────────────┘
```

### 9.2 前端改造点

| 改造 | 说明 |
|---|---|
| 路由裁剪 | 用构建变量 `VITE_TARGET=mobile` 隐藏桌面重管理页面 |
| 服务器地址配置 | 首次启动引导填写 `baseUrl`，存 `Preferences` |
| token 存储 | Web 用 `localStorage`，App 改用 `@capacitor/preferences`（Keychain/Keystore 加密） |
| 状态栏/安全区 | `@capacitor/status-bar` + 现有 `env(safe-area-inset-*)` |
| 推送注册 | App 启动后取 device token，调后端注册接口 |
| 生物识别 | 可选：启动时 `@capacitor/biometric` 解锁 |

### 9.3 后端改造点（App 才需要）

**新增设备表**

```sql
CREATE TABLE app_devices (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    platform     TEXT NOT NULL,          -- android | ios
    token        TEXT NOT NULL UNIQUE,   -- FCM / APNs token
    device_name  TEXT,
    created_at   DATETIME NOT NULL,
    last_seen_at DATETIME
);
```

**新增接口**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/notifications/devices` | 注册/更新设备 token |
| DELETE | `/api/notifications/devices/{id}` | 注销 |
| GET | `/api/notifications/devices` | 列出（调试用） |

**推送通道**

现有通知链路是 `PriceAlertScheduler → NotifierManager → 各渠道`。新增一个 `PushChannel` 实现即可复用：

```
PriceAlertScheduler
   └→ NotifierManager
        ├→ 邮件 / Webhook / 企业微信（已有）
        └→ PushChannel（新增）→ FCM / APNs
```

**HTTPS**

PWA 安装、Web Push、iOS 真机都要求 HTTPS。内网可用自签证书 + 客户端信任，或用内网域名 + Let's Encrypt（需公网可达）。

### 9.4 PWA 现状差距清单

| 项 | 现状 | 需要补 |
|---|---|---|
| manifest | 有 192/512 图标 | 补 maskable 图标、iOS 启动图 |
| service worker | network-first，全量缓存 | 版本化缓存、离线兜底页 |
| 推送 | 无 | Web Push（VAPID）+ 订阅表；或直接走 Capacitor |
| 安装引导 | 无 | 首次访问提示「添加到主屏幕」 |
| HTTPS | 当前 HTTP + IP | 必须上 HTTPS 才能安装/推送 |

### 9.5 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| A0 | PWA 补齐（图标、离线页、安装引导、HTTPS） | 手机可安装，断网有兜底页 |
| A1 | Capacitor 工程 + 登录 + 持仓 | Android APK 可装，能看持仓 |
| A2 | 股票详情 + 交易历史 + 提醒列表 | 核心页面可用 |
| A3 | 推送通道 + 设备注册 | 价格触发能收到系统通知 |
| A4 | 生物识别 + 深色模式 + 体验打磨 | 启动解锁，切前台自动刷新 |

### 9.6 风险与限制

| 风险 | 影响 | 应对 |
|---|---|---|
| iOS 需要 Apple 开发者账号（$99/年） | 无法长期真机安装 | 先做 Android；iOS 用免费签名 7 天或 TestFlight |
| 内网服务手机访问不到 | App 无数据 | VPN / 内网穿透（Tailscale、frp） |
| HTTP 下无法安装 PWA、无法推送 | 功能不可用 | 上 HTTPS（自签或域名证书） |
| 后端单用户 | 多设备共用同一份数据 | 自用可接受；设备只是展示端 |
| Capacitor 与现有 Vite 构建冲突 | 打包失败 | 独立 `mobile/` 工程引用 `frontend/dist`，不改主构建 |

---

## 10. 建议实施顺序

1. **先做 IDEA 插件**：纯客户端、零后端改动、当天能看到效果，收益最直接
2. **再补 PWA**：成本低，先解决「手机能装、能看」
3. **最后做 Capacitor + 推送**：只有确实需要系统通知和原生体验时再做

两者互不阻塞，共用同一套 REST API。
