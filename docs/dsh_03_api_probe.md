# DSH 0.3.0-rc.1 宿主 API 实测报告（`dsh-weaveflow` 依赖面）

> 验证时间：2026-12-15。方法：直接阅读已安装的 DSH 0.3.0-rc.1 源码与类型声明（`.ts` / `.d.ts` / 客户端 bundle），并对运行中的 Web 服务（`http://127.0.0.1:3080`）做真实 HTTP/认证/RPC 探测。
> 文中所有 `file:line` 均为当时安装版本的源码行号（不同补丁版本可能略有偏移）；未经验证的推断会显式标注 **[未验证]**。
> 本文档中的路径、PID、日志名与令牌均为占位符，请按自己的环境替换；**不要将真实启动令牌、Cookie 或会话内容提交到仓库**。

## 0. 环境与证据路径

| 项 | 值 |
|---|---|
| DSH 安装目录 `$DSH` | `<dsh-install>` |
| DSH 版本 | `0.3.0-rc.1`（`$DSH/package.json:4`） |
| `@deepseek-ai/*` 包根 `$B` | `$DSH/node_modules/@deepseek-ai` |
| 运行中服务 | `dsh web --host 127.0.0.1 --port 3080 --no-open`（通过 `/proc/<pid>/cmdline` 定位） |
| Profile | `web`，目录 `~/.dsh/profiles/web`（`package.json` + `cordis.patch.yml`） |
| 浏览器 | Google Chrome（headless，CDP）；`tests/e2e/lib/cdp.mjs` 直接驱动本机 Chrome，不依赖 Playwright |
| 测试工作区（本验收自建） | `<repo>/test-workspace` |
| 测试会话（本验收自建） | `session-e2e-weaveflow-0001`（cwd 指向上述工作区，收尾时用 `workspace/archiveSession` 归档） |

下文用 `$B/<包>/...` 简写 `$DSH/node_modules/@deepseek-ai/<包>/...`。

---

## 1. 认证机制与对运行中服务的真实访问（E2E 基础）

### 1.1 令牌与 Cookie（已实测）

- 启动 URL 带一次性启动令牌，打印格式：`dsh web: http://127.0.0.1:3080/?token=<base64url>`。
  - 当前进程的 stdout 被重定向到 `<dsh-web-log>`：`/proc/<pid>/fd/1` → 该文件；其中可见
    `dsh web: http://127.0.0.1:3080/?token=<token>`（同文件也有 `[ds-harness-remote]` 等日志）。
  - `~/.dsh/dsh-web.log:49` 也记录过上一次启动的 URL（旧 token 已失效，**必须读当前进程 fd 1 指向的日志**）。
- `GET /?token=<t>` → **303 See Other**，`location: ./`，`set-cookie: dsh-auth-<sha256(authority)?>=v1.<payload>.<sig>; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`。
  实测（2026-12-15 18:25 UTC+8）拿到 Cookie 后 `GET /` 返回 200（88,955 字节 HTML）。
- 未带 Cookie：`GET /` → 401 `unauthorized`；`POST /api/session/list` → 401；`GET /api/plugins/...` → 401。
  认证实现：`$B/dsh-host-authentication-token/src/browser-auth.ts`（cookie 前缀 `dsh-auth-`、`TOKEN_QUERY='token'` 见 :21-22）；
  webserver 的拒绝在 `$B/dsh-host-webserver/src/index.ts:632-644`（`res.writeHead(admission.status)`，401/403/503）。
- Cookie 有效 30 天（`Max-Age=2592000`），E2E 脚本每次运行用启动令牌重新换 Cookie 最稳。

### 1.2 Web 端 RPC 的 HTTP 形态（已实测，可用于 E2E 造会话/收消息）

DSH Web 的所有 `session.*` / `workspace.*` 远端方法都走 `POST /api/<namespace>/<method>`，带同一 Cookie：

```http
POST /api/session/list HTTP/1.1
Content-Type: application/json

{"type":"client-request","rpcId":"e2e-1","method":"session/list","payload":{"args":{"_request":{}}}}
```

- 信封校验：`$B/dsh-client-connection/src/rpc-schema.ts:30-39`（`type/rpcId/method/payload`）；
  路由 `endpointFromPath` 与 `rpcFetchHandler` 在 `$B/dsh-client-connection/src/rpc-host.ts:237-303`（必须 `application/json`，`method` 必须等于 URL 中的 endpoint）。
- `payload` 形如 `{"args":{...}}`，参数名必须与 Host 方法形参名一致：`list(_request, signal)` → `_request`（`$B/dsh-api-session-controller/src/index.ts:214`），`create(request)` → `request`（同文件 :238）；
  网关会做形参名校验（实测 `session/create` 缺 `request` 返回 `gateway/arguments-invalid`）。
- 实测通过：
  - `POST /api/session/list` → `{"ok":true,"value":{"items":[...1352 条...]}}`，元素含 `sessionId/cwd/running/blank/projections`。
  - `POST /api/session/create`，`{"args":{"request":{"cwd":"<repo>/test-workspace","sessionId":"session-e2e-weaveflow-0001"}}}` → `{"ok":true,"value":{"sessionId":"...","agentPreset":"standard"}}`；随后 list 首条即该会话（`blank:true`）。
  - 归档清理入口：`workspace/archiveSession`（`$B/dsh-api-workspace-controller/src/index.ts:161`，入参见 `WorkspaceArchiveSessionRequest`）。
- 备注：`session/prompt` 形参为 `request`，需要 `requestId`（见 §4.3），E2E 可用它验证「assign → 目标会话 prompt」是否真的进了目标会话；也可用 `session/page` 流式读回执 [未验证]。

### 1.3 客户端插件在页面中的可见形态（已实测）

带 Cookie `GET /` 的 HTML 内嵌 `globalThis["__DSH_BOOT__"] = {"rev":...,"release":{"version":"0.3.0-rc.1",...},"entries":[...]}`，
每个客户端插件是一行，形如：

```json
{"id":"dsh-lectero","url":"plugins/??dsh-lectero/client.js&rev=8c47e35da717","rev":"8c47e35da717","inject":[...],"immediately":true}
```

- 现状（插件未安装时）：HTML 中没有 `dsh-weaveflow` 行；`GET /api/plugins/dsh-weaveflow/context?...` 带 Cookie → **404**（无此路由），无 Cookie → 401。
- 安装后 E2E 断言点：BOOT 里出现 `dsh-weaveflow` 行、`GET /plugins/??dsh-weaveflow/client.js&rev=...` 返回 JS；页面无未捕获异常。

---

## 2. 宿主（Host）API 实测

### 2.1 `ctx.webServer.register(route)` — HTTP 路由与 SSE 载体

来源：`$B/dsh-host-webserver/src/index.ts`；类型声明 `$B/dsh-host-webserver/lib/types/index.d.ts`。

- `WebRoute`：`{ kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse, peer?: PeerScope) => void | Promise<void>; auth?: WebAuthenticationRule }`（:113-125）。
- `kind: 'prefix'` 的匹配规则：`p` 匹配 `/p` 和 `/p/<anything>`（:113-114 注释，实现 `responderFor` :796-804，最长前缀优先）。`path` 为绝对路径且无尾斜杠；重复注册同 `(kind, path)` 会 **throw**（:520-529）。
- `register(route)` 返回 disposer（:520-529）；插件卸载时应释放（Cordis `ctx.effect` 自动收集）。
- `auth`：缺省 `'required'`（:780-782）；`'anonymous'` 放行；`'deny'` 403。`'required'` 未认证 → 401，已认证但被策略拒绝 → 403（:632-644）。
- handler **完全拥有响应生命周期**，注释明说可保持连接打开用于 SSE（:118-119）：请求经过 `authorize` 后直接 `await responder.handler(req, res, admission.peer)`（:632-644）；`res` 的 `close` 会触发 `AbortSignal`（`abort`，:617-630）。因此 SSE 直接在 handler 里 `res.writeHead(200, {'Content-Type':'text/event-stream', ...})`、写 `event: hello\n\n` 与心跳即可，**无需**额外的 upgrade/WebSocket 路由；断连靠 `req.on('close')`/`res.on('close')` 清理。
- 实测证据：web profile 由 `$B/dsh-web-app/cordis.patch.yml:202-203` 加载 `@deepseek-ai/dsh-host-webserver`；`/api/plugins/dsh-weaveflow/context` 当前 404（无路由）而 `/api/session/list` 有响应，证明路由生效路径。

**风险提示**：`path` 不能带尾斜杠，且 `/api/plugins/dsh-weaveflow` 与现有 `/api`、`/plugins` 前缀不冲突（最长前缀匹配；`/api` 是 `dsh-client-connection` 注册的前缀路由）。

### 2.2 `ctx.sessionController` — 会话列表/定位/发消息

来源：`$B/dsh-api-session-controller/src/index.ts`、`src/types.ts`、`src/agent.ts`。服务名 `sessionController`（:65, :118 `super(ctx, 'sessionController', { namespace: 'session' })`）；web profile 在 `$B/dsh-web-app/cordis.patch.yml:129-130` 装配。

- `list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue>`（:213-217）：
  - 入参 `_request` 可传 `{}`（`{cursor?: string}`，types.ts:190-191）；`signal` 需要 AbortSignal。
  - 返回 `{ items: SessionSummary[] }`（types.ts:195-197）。
  - `SessionSummary`（types.ts:99-112）：`{ agentAvailable, formatStatus?, sessionId, updatedAt, running, blank, parentSessionId?, origin?, cwd?, projections? }`。
  - **title 位置**：`item.projections?.values?.title`（`SessionProjectionHints` types.ts:39-52 的 `values: Partial<SessionProjectionSummaryValues>`；`title: string | null` 投影键定义在 `$B/dsh-session-title/src/types.ts:80-87`）。实测 list 返回中已见 `projections.values.title`（如「一些问答」）。
  - 注：`list` 只返回 `remoteAccess.allows` 可见会话；`agentAvailable` 表示当前是否有 live Agent；`running` 来自 `agents.get(id)?.status === 'running'`（`src/list.ts:99-101`）。
- `resolveAgent(sessionId): Promise<ApiSessionAgentResult>`（:203-205；agent.ts:90-92）：
  - 成功 `{ agent: Agent }`（`agent.id: SessionId`，`agent.session: Session`，见 §2.4），失败 `{ error }`（`session/not-found | agent-busy | writer-held | gateway/internal`）。用于 `list` 未覆盖的隐藏会话取 cwd。
- `prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>`（:281-305）：
  - `SessionPromptRequest`（types.ts:269-278）：`{ requestId: SessionRequestId; sessionId: SessionId; mode: 'queue' | 'steer'; content: readonly PromptContentPart[]; clientTimeZone?: string }`。
  - `PromptContentPart`（types.ts:71-80）：`{type:'text', text}` | `{type:'image', mediaType, data, name?}` | `{type:'file', receiptId}`。
  - 返回 `{ accepted: true }`（types.ts:280-283）。实测网关要求 `payload.args.request`。
- **跨会话投递**：Host 插件直接调用 `ctx.sessionController.prompt({requestId, sessionId: target, mode:'queue', content:[{type:'text',text:composed}, ...(image? [{type:'image',mediaType,data,name}]:[])]}, signal)` 即可；`requestId` 必填且客户端需自行生成（**不要用 `crypto.randomUUID`** 作为唯一方式——Host 端 Node 环境有 `crypto.randomUUID`，但要注意插件在浏览器端不用它；Host 端可用 `node:crypto` 的 `randomUUID` 或等价回退）。`signal` 可用 `new AbortController().signal`。
- 注意：`sessionController` 是 `TypertRemoteService`，`static inject` 声明了 `agents/attachments/...`（:79-92）；插件侧 `ctx.inject(['sessionController','webServer','tools'], ...)` 或导出 `inject` 都可以，但 `tools` 缺失时不应让 HTTP 路由整个不可用（用 optional inject / `ctx.inject` 分段注册）。

### 2.3 `ctx.tools` — 工具注册与 `tools/pre-execute` 拦截

来源：`$B/dsh-tools/src/{index.ts,contracts.ts,events.ts,pipeline.ts}`；`$B/dsh-llm/src/types.ts`。web profile 在 `$B/dsh-web-app/cordis.patch.yml`（base 的 `dsh-base/cordis.patch.yml:542-543` 装配 `@deepseek-ai/dsh-tools`）。

- `ctx.tools.register(tool: ToolDefinition): () => void`（index.ts:168-197，注册返回 disposer；`ctx.effect` 注册随插件卸载回收）。
- `ToolDefinition extends ToolSchema`（contracts.ts:57 起）：
  - `name: string`、`description: string`、`parameters: Record<string, unknown>`（JSON Schema 对象，`ToolSchema` 见 `$B/dsh-llm/src/types.ts:517-528`）。
  - `output: { schema: JsonSchemaNode; render(args, value): ContentBlock[]; presentationMeta?(args, value): JsonValue }`（contracts.ts:19-26）。**注意**：`output.render` 返回的是 `ContentBlock[]` 数组（如 `[{type:'text', text:'...'}]`），不是字符串。
  - `execute(args: unknown, exec: ToolRunContext): Promise<unknown>`（contracts.ts:65-73）；`args` 是已校验 JSON；返回值必须符合 `output.schema`。
  - `exec`（`ToolRunContext`）包含 `agent?`、`signal` 等；工具内取工作区：`exec.agent?.session.header.cwd`（`Agent` 接口 `$B/dsh-agent/src/types.ts:16-19` 只有 `id`，live 能力在 `runtime-types.ts:191-195` 把 `readonly session: Session` 等并入 `Agent` 接口；`SessionHeader.cwd` 在 `$B/dsh-session/src/types.ts:97-112`）。`exec.agent?.id` 即 sessionId。
- `tools/pre-execute` 事件（events.ts:15-18）：`ctx.on('tools/pre-execute', async (exec, next) => PreToolDecision)`，waterfall 模式；dispatcher 在 pipeline.ts:314-318。
  - `exec: ToolExecution`（contracts.ts:311 起，输入字段在 :249-280）：`name`（工具名）、`arguments`（已解析 JSON）、`agent?`、`signal`、`callId`、`definition?`。
  - 返回 `PreToolDecision`（contracts.ts:481-489）：`{kind:'allow'}` | `{kind:'deny', reason: string, info?}` | `{kind:'cancel'}` | `{kind:'ask', ...}`。**deny 必须转给 `next()` 之前返回**；只有 allow 才调 `next()`（waterfall：若想放行则 `return next()`）。
  - 该钩子对**所有 Agent** 的调用生效（全局 `ctx.on`；`scopeTarget(this.tools, exec.agent)` 决定 carrier）。
- 内置文件工具的**真实参数名**（strict 模式拦截必须按此解析，否则拦不住）：
  - `write`：`{ file_path: string, content: string }`（`$B/dsh-tool-fs/src/write.ts:66-77`）。
  - `edit`：`{ file_path: string, old_string, new_string, replace_all? }`（`$B/dsh-tool-fs/src/edit.ts:79-90`）。
  - `apply_patch`：**`{ input: string }`**，`input` 是 `*** Begin Patch ... *** Update File: <path> ...` 文本（`$B/dsh-tool-fs/src/apply-patch.ts:21-37`，路径来自 `*** Add File: / *** Update File: / *** Move to: / *** Delete File:` 行），**没有 `file_path` 字段**。host 侧 pre-execute 拦截必须从 `arguments.input` 解析出全部涉及路径（相对路径按 session cwd 解析）。
- 风险：`apply_patch` 的 `arguments.input` 是字符串且可能在 `*** Update File:` 后有相对路径与 `*** Move to:` 双路径；`exec.arguments` 可能是 `undefined`/非对象，拦截器需要防御式解析。

### 2.4 插件安装/链接与热加载（无需重启）

Profile 机制（`$B/dsh-plugin-manager/src/operations.ts`、`$B/dsh-hmr/src/index.ts`）：

- 插件包凭 `package.json` 的 `dsh.bundle.patch`（本插件 `./cordis.patch.yml`）成为 bundle；`cordis.patch.yml` 将其插入 Loader：
  ```yaml
  - insert:
      - id: weaveflow
        name: 'dsh-weaveflow'
        config: {}
  ```
  （与 `dsh-lectero/cordis.patch.yml` 同构；本插件文件已存在。）
- 安装入口（Lead 负责，E2E 只检测）：
  1. `dsh plugin --profile web add link:$PWD`（CLI 转发 pnpm，`$DSH/lib/plugin-Faq1Np55.js` 的 `runPlugin` → `runPluginCommand` `operations.ts:597-610`）。pnpm add 后 `runProfilePnpm` 会调用 `reconcile`（operations.ts:95-127）：**新依赖若声明 `dsh.bundle` 会自动追加进 profile `package.json` 的 `dsh.profile.bundles`**，并校验 `dsh.bundle.patch` 可加载。`dsh.plugin --profile web remove ...` 同理移除。
  2. 或通过 `plugin_manager` 工具（`install_bundle` / `set_bundle`，内部 `installBundle` `$B/dsh-plugin-manager/src/index.ts:1041-1190`；已安装同名包时 HMR 下会报 `already-installed`，需先 remove）。
  - 当前 profile `dsh.profile.bundles` 尚未包含 `dsh-weaveflow`；安装后再跑 `dsh plugin --profile web list` 或看 profile `package.json` 应出现 `"dsh-weaveflow": "link:..."` 与 bundles 追加项。
- **热加载**：web profile 已装配 `hmr`（`$B/dsh-base/cordis.patch.yml:28-29`）与 `plugin-manager`（:20-21）。`dsh-hmr` 会 `watchConfig` 监听 profile 的 `cordis.patch.yml` 与 `package.json`（`$B/dsh-hmr/src/index.ts:383-414`：`manifestPath` 变化触发 `refresh(true)` → `reconcileProfile()`），因此 `pnpm add`/修改 patch 后**无需重启**即重新组合 Loader、激活插件。`reconcileProfile` 在 :937 起；`plugin-manager` 的 `installBundle` 在 HMR 存在时直接 `publishAndReload`（index.ts:1183-1190）。
  - 注意：`dsh-hmr` 的模块文件 watch 默认在 profile 目录 root 下；插件被 link 到项目目录时，重建产物是否被 HMR 逐模块替换取决于 `root` 配置 [未验证]；但 `/proc/<pid>/cmdline` 是 `dsh web` 默认启动，本机 `web` profile 的 `patchReload: "live"` 字段在已安装包源码中**未找到消费者**（仅 profile package.json 中存在），不要依赖它。
- **客户端 bundle 热重建**：`dsh-client-hmr` 每 500ms stat-poll 每个已激活客户端包的 bundle 文件（`$B/dsh-client-hmr/src/index.ts:1-8, 55-126`，默认 `pollIntervalMs?` 500，`publish` 调 `ctx.clientModules.rebuilt(id)` :66-79）；`ClientModuleRegistry.rebuilt(id)` 在 `$B/dsh-client-modules/src/index.ts:812`，rev 变化时经 `onRebuilt`（:837-849）广播 `pluginEvents` `{type:'rebuilt', id, rev}`；浏览器端收到后**自动重载该插件客户端模块，无需刷新整页**（HMR receiver 已内建）。因此 `pnpm build` 重新生成 `dist/client/client.js` 后，运行中的页面会在约 1s 内拿到新 bundle。注意：修改 `dist/host/index.js` 是否触发 Host 插件重载取决于 HMR watch 范围 [未验证]；最稳做法是让 Lead 在宿主侧 `plugin_manager` 重新 set/enable 或必要时重启服务；**E2E 脚本本身不重启服务**。
- Host 插件入口：`package.json` `main`/`exports["."]` → `dist/host/index.js`，Cordis 插件导出 `name`、可选 `inject`、`apply(ctx, config)`（同 lectero `index.js` 形态）；客户端入口 `exports["./client"]` → `dist/client/client.js`，由 `dsh.client` 声明（`platform:'web'`, `immediately:true`, `inject:[...]`）。
- 客户端 manifest 解析：`dsh.client` 字段校验在 `$B/dsh-client-modules/src/client/manifest.ts:248-255, 328-341`；`external`（默认空，基线只需 React 家族）；`immediately: true` 表示第一阶段就加载。boot 图行由 host 的 `ClientModuleRegistry` 生成（`$B/dsh-client-modules/src/index.ts:1-27, 547-554`）。

### 2.5 Locale / meta / icon

- `package.json` 提供：`"icon": "./icon.svg"`、`exports["./icon"]`、`exports["./locale/*.json"]`、`locale/zh.json`、`locale/en.json`（本插件已有，`package.json:9-16` 区域）。
- 客户端**不会**自动读取 `locale/*.json` 注入 `ctx.locale`；插件应在 client `apply` 里调用 `ctx.locale.register(ns, locale, dict)`（签名见 §3.6），并保证中英双语同时注册（typed 形式要求 `zh`/`en` 齐全；untyped 形式 `(ns, locale, dict)` 单语言注册返回 disposer，`$B/dsh-client-locale/src/client/index.ts:403-404`）。
- `locale/*.json` 主要供插件市场/详情页展示；`icon.svg` 同理。UI 侧 guide 的 `icon` 是 React 组件（`ComponentType<IconProps>`），与包级 `icon` 不同。

---

## 3. 客户端（Browser）API 实测

### 3.1 模块加载协议与基线 externals

- 页面启动：HTML 顶部注入 `window.__ModuleLoader__ = { mode: 'queue', pendingQueue, load(registration), create(options) }`（实测 `cc-index.html` 内联脚本），随后加载 `@deepseek-ai/dsh-client-modules/client.js` 并执行 `window.__DSH_BOOT__` 的 entries。
- 客户端 bundle 必须调用：
  ```js
  window.__ModuleLoader__.load({ id: 'dsh-weaveflow', factory(require) { ...; return plugin } })
  ```
  其中 `id` 必须等于包名（`$B/dsh-client-modules/src/client/manifest.ts:439-467` 的 `ClientBundleRegistration` / `ClientModuleLoaderTarget`；`load` 在 queue 模式入队，boot 后 live 注册）；若 bundle 执行后未注册该 id，模块系统报
  `loaded without registering "<id>" via __ModuleLoader__.load`（`$B/dsh-client-modules/src/client/system.ts:375-383`）。
  `factory(require)` 返回的插件对象是 Cordis 插件：`{ name, inject?, apply(ctx) }`（参考已工作的 `dsh-lectero/client.js` 尾部 `return buildRegistration()`，其 `apply` 返回 dispose）。
- **共享模块基线**：`$B/dsh-client-ui-react/lib/client.js:2` 的 `provides` 字段提供：
  `react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@tanstack/react-virtual`。
  版本基线 React `^19.3.1` / react-dom `^19.3.1`（`$B/dsh-client-ui-react/package.json:41-42`），实际安装 19.3.1。插件须 `require('react')`、`require('react-dom')`，其余全部打进自身 bundle。
- 不要 `require` `@deepseek-ai/*` 模块：插件 `dsh.client.external` 为空（本插件 package.json 未声明 external），且总约束禁止插件源码 import `@deepseek-ai/*`；客户端 bundle 里只有 React 家族来自模块表。
- 参考真实 bundle 形态：`dsh-lectero/client.js` 顶部 `window.__ModuleLoader__.load({ id: 'dsh-lectero', factory(require) { 'use strict'; const React = require('react'); ... } })`。

### 3.2 右侧边栏服务：`ctx.sidebarRight` / `ctx.sidebarRightTabs`

来源：`$B/dsh-client-ui-sidebar-right/src/client/{index.ts,service.ts,tab-registry.ts,contract/slots.ts,tab-info.ts}` 与 `lib/types/client/*.d.ts`。

- 服务声明（`src/client/index.ts:95-100`）：
  ```ts
  interface Context {
    sidebarRight: SidebarRightController   // ISidebarRight + ...
    sidebarRightTabs: SidebarRightTabRegistry
  }
  ```
- `ctx.sidebarRightTabs.register(definition: SidebarRightTabDefinition): () => void`（`tab-registry.ts:94-138, 253`；d.ts:160-165）。
  - `SidebarRightTabDefinition` 字段（tab-registry.ts:94-138）：`id: string`（本实现唯一 id，**同时是 body/title 槽的 key**）、`kind: string`（`openTab` 用的类型判别符）、`multiple?`、`keepMounted?`、`patterns?`（资源地址 glob，页面型不填）、`priority?`、`canOpen?`、`title: (address: string) => string`（打开时写入 tab record 的标题；**无参调用会拿到 `''`/页面地址，建议返回固定本地化文本**）、`guide?: readonly SidebarRightGuideEntry[]`。
    - `SidebarRightGuideEntry`（tab-registry.ts:62-77）：`{ id: string; order: number; title: () => string; description?: () => string; icon?: ComponentType<IconProps> }`。直译：guide 卡片在 `order` 升序排列；`title/description` 是 thunk（语言切换自动重取）。
  - `register()` 返回的 disposer 幂等；`id` 冲突或同 band kind 冲突会 **throw**（本插件用 extension 默认 band，id 用 `@dsh-weaveflow/board` 这种带前缀的唯一值即可）。
- `ctx.sidebarRight.openTab(kind, options?)`：`ISidebarRight.openTab`（service.ts:265-267；实现 :424+）。`options: { paneId?, preferNewPane?, revealIfOpened?, replaceTab?, params?: Record<string, unknown> }`（`SidebarRightOpenTabOptions` service.d.ts:159-165）。**行为要点**：
  - 操作的是**当前屏幕上的 Session**（`this.require()`，无 on-screen session 时会失败/抛错，见 service.d.ts 头注释 :9-15）；`kind` 没有注册时 **throw**（:261-266 注释）。页面型按 kind 在 pane 内去重（重复 open 是 reveal 而非新开）。
  - 打开 docked tab 会**自动展开右侧栏**（`placeIn` → expand）；`isExpanded()`/`toggleExpanded()` 可查询/切换（service.ts:287-289）；`isFullscreen()`、`enterFullscreen()` 等亦在 `ISidebarRight`。
  - `params` 会进入 tab body 的 `useTabInfo().tab.navigation.params`（`SidebarRightTabNavigation` slots.d.ts:105-119；`tab.navigation.revision` 每次导航自增，可在 body 里响应「再次导航」）。
- Tab body 槽：`sidebar.right.pane.tab`（keyed、scope session、key = `definition.id`、注入 `{hooks:{tabInfo}}`，render 时组件收到的 prop 名为 `useTabInfo`）。
  - `slots.ts:59-65`（body）、`:73-79`（title）、`:215-220`（`UseSidebarRightTabInfo = () => SidebarRightTabInfo`、`SidebarRightTabInjected`）。
  - 注册方式（与 `dsh-lectero/src/client/parts/90-app.js:275-289` 一致）：
    ```js
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS,
      inject: (sessionId) => ({ /* 业务面，可带 hooks:{...} */ }),
    }, Body))
    ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS,
    }, Title))
    ```
    `ctx.slots.inject(name, callback)` 在槽被声明后执行并随调用方 ctx 释放（`$B/dsh-client-ui-renderer/src/client/registry.ts:228`）；`ctx.slots.register(...)` 返回 disposer（d.ts:842-855）。`ctx.slots` 服务声明见 `$B/dsh-client-ui-renderer/src/client/index.ts:54`。
  - body 组件 props 含：`sessionId`（当前 session，来自 session 作用域标准 props）、`useSession`、`useProjection`、`useAccess`（`$B/dsh-client-ui-session/src/client/index.ts:148-157`）、`useTabInfo`、`t`（若注册时带 `locale: NS`），以及 `inject(sessionId)` 返回的附加字段。**注意**：`ctx.slots.register` 的 `inject` 工厂签名是 `(sessionId) => ({...})`（session 作用域），不是无参函数。
  - `useTabInfo()` 返回（`tab-info.ts:35-60`）：`{ sidebar: { expanded, fullscreen }, panel: { id, isFloating }, tab: { id, kind, navigation, signal, visible, actions, refreshShortcut } }`；在 tab 未 commit 时会 **throw**（正常 render 周期内不会发生）。
  - title 槽组件可参考 `GuideTitle`：`function Title({ useTabInfo }) { ... }`（`tabs/guide/GuideTitle.tsx`）。

### 3.3 会话头部入口：`conversation.session.header.utilities`（不是 corner）

来源：`$B/dsh-client-ui-conversation/src/client/{contract/slots.ts,apply.ts,skeleton/ConversationSession.tsx}`。

- `conversation.session.header.utilities` = **list** 槽、scope session、`owner: ConversationHeaderActionOwnerProps`（`slots.ts:259-265`；owner 类型仅 `{ children?: never }`，即条目**没有**额外 owner props，`slots.ts:435-438`）。在 `apply.ts:457-462` 声明子槽；渲染于 `ConversationSession.tsx:218-221`（`renderSlot('conversation.session.header.utilities', {})` 后紧跟固定的 contextMenu 按钮），**位于 header 右侧工具区**。
- `conversation.session.header.corner` = **single** 槽、scope session（`slots.ts:277-283`），渲染于 `ConversationSession.tsx:227-229`（`<div data-conversation-header-corner="">`）。它是单占用槽（已被现有的侧栏展开按钮/其他占用），**不要再注册**——列表槽才是并列入口。
- 注册方式（参考内置 `dsh-client-ui-session-panel/src/client/index.ts:91-105`）：
  ```js
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'weaveflow',   // list 槽条目标识
    order: -7,             // 升序；内置 session-panel 用 -10，可排在它之后
    locale: NS,
  }, HeaderButton))
  ```
  `HeaderButton` 的 props 含 `sessionId`（session 标准 props）、`t`（若带 locale）以及 `inject` 的返回字段（`inject: (sessionId) => ...`，列表槽的 inject 工厂同样接收 sessionId；参考 `SessionPanelToggle` 的 `SessionPanelToggleProps = PropsRuntime<'conversation.session.header.utilities'> & ... & PropsLocale<NS>`，`dsh-client-ui-session-panel/src/client/slots.ts:340-344`）。点击里调用 `ctx.sidebarRight.openTab('weaveflow', { params: { boardId } })`（`openTab` 作用于 on-screen session，header 按钮所在的就是当前会话）。
- 实测：当前页面头部工具栏由 `headerUtilities` div 包裹 utilities 槽；`headerCorner` 单独 div 带 `data-conversation-header-corner=""`。

### 3.4 会话输入框与跨会话跳转

- `ctx.conversation` 声明（`$B/dsh-client-ui-conversation/src/client/index.ts:112-117`）：`conversation: IConversation`（`input` 是 `SessionInputResolver`）。
- `ctx.conversation.input.for(actx)`（`contract/input.ts:241-252`；实现 `input/hub.ts:95-130`）：`actx` 必须是由 `ctx.sessions.scope(sessionId)` 取得的 **session 作用域 Context**；否则 **throw** `conversation.input.for requires a retained Session scope`（hub.ts:124-127）。因此调用链：
  ```js
  const actx = ctx.sessions.scope(sessionId)          // ISessions.scope(id): AgentContext | undefined (contract/sessions.ts:170; 实现 client/sessions/service.ts:525)
  if (actx) { const inp = ctx.conversation.input.for(actx); inp.setDraft(text) }
  ```
  `ctx.sessions.scope(id)` 只能在 Session 已被 retain（打开/选中）时返回非空——“callee 用完即还”的借用语义；未打开过的 session 可能返回 `undefined`。此时回退到 `/api/plugins/dsh-weaveflow/assign?deliver=send`（Host 端 `sessionController.prompt` 直接投递）或复制到剪贴板。
- `SessionInput` 方法（`contract/input.ts:185-238`）：`setDraft(text: string): void`（整体替换草稿，清除 inline 引用）、`insertQuote(text: string, summary?: QuoteSummary): boolean`（以原子引用插入，发送时成为 Markdown blockquote）、`notify(level:'info'|'error', text)`（在**该会话** composer 弹通知，即便已切走）、`focus()`（键盘焦点回 composer）、`state: SnapshotStore<InputState>`。另 `addReferences(references)` 用于引用 chip [未验证具体 ReferenceInsert 校验]。
- `ctx.sessions` 快照（`$B/dsh-api-session-controller/src/client/sessions/service.ts:62-71`）：`{ ids: SessionId[], byId: Record<SessionId, SessionSummary>, phase, projectionsBySession }`；`ctx.sessions.list.getSnapshot()` 可读标题（`byId[id]?.projections?.values?.title`）、运行/空白状态；`ctx.sessions.list.subscribe(fn)` 订阅。注意 `ctx.sessions.list` 是 `ObservableSnapshot<SessionListState>`（contract/sessions.ts:60），不是数组。
- `ctx.uiWorkspace.openSession(sessionId)`：`UiWorkspace` 接口（`$B/dsh-client-ui-workspace/src/client/navigation.ts:42-47`），`uiWorkspace` 服务声明于 navigation.ts:158-162；实现 `openSession` :309。用于「跳转负责会话」；客户端会话切换后右侧边栏 tab 是否保持开启由 sidebar right 的按 session 状态决定（同一 session 的 layout 持久化；跨 session 是否保留需 E2E 观察）。[部分未验证]

### 3.5 其它

- `ctx.locale.register(ns, locale, dict)`（`$B/dsh-client-locale/src/client/index.ts:403-404`；d.ts:209）返回 disposer；`ctx.locale.bind(ns)`（d.ts:221-228）绑定命名空间。
- 客户端服务访问：Cordis 客户端上下文里未在 `inject` 声明的服务用 `ctx.get('name')` 可空获取（内置代码示例：`actx.get('conversation')`，`dsh-client-ui-commands/src/client/service.ts:493-497`）；声明的 `inject` 服务直接 `ctx.xxx`。插件对象 `inject` 建议列必需服务：`['slots','locale','sidebarRight','sidebarRightTabs','sessions']`，`conversation` / `uiWorkspace` 用 `ctx.get(...)` 可选获取，避免某服务缺失导致整个 UI 不挂载。
- `sidebarRight.openTab` 等导航 API 在 **on-screen session** 上执行；从 header 按钮或 guide 卡片触发时天然是当前会话；若从浮层/后台异步回调触发（如 SSE 刷新后），需确保仍在当前会话或改走「插入当前输入框」。
- `crypto.randomUUID` / `crypto.subtle`：明文 HTTP 局域网（非安全上下文）下为 `undefined`；客户端所有 ID 用 `Math.random().toString(36)` + 计数 + `Date.now()` 回退（`INTERNAL_API.md` §3 约束）。
- EventSource / fetch 同源相对路径可直接用；SSE 走插件自身的 `GET /api/plugins/dsh-weaveflow/events`（同源 Cookie 自动携带，无需额外 header）。

---

## 4. 关键契约摘要（给 Host/Client 实现核对）

### 4.1 路由注册（Host）

```js
// 仅来自 ctx，不 import @deepseek-ai/*
ctx.inject(['webServer'], (ctx) => {
  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: '/api/plugins/dsh-weaveflow',
    auth: 'required',             // 缺省即 required；未认证 401
    handler: async (req, res) => { /* 拥有整个响应生命周期；URL 用 new URL(req.url, 'http://x') */ },
  })
  // dispose 随 ctx.effect 或插件卸载自动调用
})
```
- 匹配：`/api/plugins/dsh-weaveflow`、`/api/plugins/dsh-weaveflow/<anything>`（§2.1）。
- SSE handler 需要自己 `res.writeHead`、`res.write(...)`、`res.flushHeaders?.()`、保持连接；`req` 的 close 事件触发清理（server 在 `res.once('close')` 时 abort 并触发 signal，:617-630）。
- 请求体大小限制（4 MiB）与跨站写保护（Origin/Referer host 匹配 + `Content-Type: application/json`）由插件自身实现（`INTERNAL_API.md` §2）。

### 4.2 工具注册（Host）

```js
ctx.inject(['tools'], (ctx) => {
  const dispose = ctx.tools.register({
    name: 'canvas_read',
    description: '...',
    parameters: { /* JSON Schema object */ },
    output: {
      schema: { type: 'object', /* ... */ },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const cwd = exec.agent?.session?.header?.cwd
      const sessionId = exec.agent?.id
      return { ok: true, /* 必须符合 output.schema */ }
    },
  })
})
```
- 工具错误应返回 `{ok:false,error}` 型 value 而非 throw（throw 会变成工具错误结果，但会失去结构化文本）；`output.schema` 必须是**原始支持的 JSON Schema**（`JsonSchemaNode`，contracts.ts:19-26）。
- pre-execute：
  ```js
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!['write','edit','apply_patch'].includes(exec.name)) return next()
    // write/edit: exec.arguments.file_path；apply_patch: exec.arguments.input 中解析 *** Update File:/Add File:/Move to:/Delete File: 路径
    // 相对路径按 exec.agent?.session?.header?.cwd 解析、realpath 归一，再与冻结节点文件集合比对
    if (hit) return { kind: 'deny', reason: 'FROZEN_BY_HUMAN: ...' }
    return next()
  })
  ```
  事件监听器返回 disposer（Cordis `ctx.on`）；`exec.arguments` 是模型传入的 JSON；`exec.agent` 可能为 `undefined`（非 Agent 调用），需空安全。参考实现：`$B/dsh-experimental-auto-review/src/index.ts:745` 的 `ctx.on('tools/pre-execute', async (exec, next) => ...)`。

### 4.3 跨会话 prompt（Host）

```js
const signal = new AbortController().signal
const res = await ctx.sessionController.prompt({
  requestId: 'req-' + fallbackId,
  sessionId: targetSessionId,
  mode: 'queue',
  content: [
    { type: 'text', text: composedText },
    ...(image ? [{ type: 'image', mediaType: image.mediaType, data: image.data, name: image.name }] : []),
  ],
}, signal)
// res = { accepted: true }
```
- 注意 `requestId` 类型是 branded `SessionRequestId`（运行时就是字符串）；`content` 非空文本或附件（空数组仅用于续跑失败会话，index.ts:284-287 校验）。`mode:'queue'` 排队；`'steer'` 插入当前 turn。
- `prompt` 内部会 `resolveAgent`（可能 resume 目标会话）；目标会话若不存在返回 `session/not-found` 错误（RemoteError），host 需捕获并映射为 `{ok:false,error:{code,message}}`。

### 4.4 插件安装/链接（Lead 执行，E2E 检测）

```bash
dsh plugin --profile web add link:$PWD
# 或 plugin_manager 工具（install_bundle spec=link:...），需 danger-full-access
# 检查：
python3 -c "import json,os;d=json.load(open(os.path.expanduser('~/.dsh/profiles/web/package.json')));print(d['dependencies'].get('dsh-weaveflow'));print(d['dsh']['profile']['bundles'])"
```
- 期望：profile `dependencies["dsh-weaveflow"]` 为 `link:...`，`dsh.profile.bundles` 追加 `dsh-weaveflow`。HMR 监听到 `package.json` 变化后自动 `reconcileProfile()`，无需重启。
- 卸载：`dsh plugin --profile web remove dsh-weaveflow`（同样触发重组合）。
- 若热加载后 Host 侧插件未生效但 profile 已更新：可让 Lead 用 `plugin_manager` 对 `dsh-weaveflow` 做一次 disabled→enabled 或在允许时重启 `dsh web`（**E2E 脚本不负责重启**，只报告状态）。
- 客户端 bundle 重建（`pnpm build`）后无需重启：`dsh-client-hmr` 500ms 轮询 `dist/client/client.js` 的 mtime/size，rev 变了即推送 `rebuilt` 事件，浏览器自动重载该插件模块；E2E 每次会等页面出现新 rev 后再断言。

---

## 5. 已知约束与风险清单（验收时逐条检查）

1. **禁止 `@deepseek-ai/*` import**：Host 入口与 client 入口都只通过 `ctx` 取服务；`packages/core` 零 DSH/DOM 依赖；构建产物不得出现 `require('@deepseek-ai/...')` 或 `import ... from '@deepseek-ai/...'`（E2E 静态扫描 `dist/client/client.js`、`dist/host/index.js` 检查）。
2. **基线 externals 只有 React 家族**（`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`, `@tanstack/react-virtual`）；客户端 bundle 任何其它裸 `require('xxx')` 都会在浏览器里抛错。用 `node -e` 静态检查 `require("...")` 的 specifier 列表即可在浏览器外提前发现。
3. **禁止 `crypto.randomUUID` / `crypto.subtle` 直接调用**（明文 HTTP LAN）；检查 `dist/client/client.js` 文本与运行时 `window.isSecureContext` 行为。
4. **`header.corner` 是 single 槽**，不可再注册；用 `conversation.session.header.utilities`（list，`id` + `order`）。
5. **`sidebarRight.openTab(kind, opts)` 只在 on-screen session 上生效**，未注册 kind 会 throw；必须在插件 apply 期间完成 `sidebarRightTabs.register` 之后才可调用；重复打开同 kind 页面是 reveal（去重）。
6. **`sidebarRightTabs.register` 的 `title` 是 `(address: string) => string`**；页面型（无 patterns）打开时 address 是内部 `sidebar://...` 地址，不应把 address 当标题显示（固定返回本地化文本；动态标题用 `sidebar.right.pane.tab.title` 槽）。
7. **`ctx.conversation.input.for(actx)` 需要 session 作用域 Context**（`ctx.sessions.scope(sessionId)` 可能返回 `undefined`）；调用要 try/catch 并回退。
8. **`slot.inject` 工厂形参是 `(sessionId) => {...}`**（session 作用域），不要写成无参函数；`inject` 里若返回 `hooks: { tabInfo }` 等框架会转成 `useXxx` prop（本插件自带的 `useTabInfo` 已由 `sidebar.right.pane.tab` 槽自动注入）。
9. **`apply_patch` 参数是 `{input: string}`**（非 `file_path`）；pre-execute 严格模式拦截时按 §2.3 解析 patch 文本中的路径并相对 session cwd 归一化；`write`/`edit` 用 `file_path`。
10. **`sessionController.list` 返回 `{items}`**，标题在 `item.projections?.values?.title`（可能为 `null` 或 projections 缺失）；`cwd` 可能缺失（需 fallback）。`prompt` 必须带 `requestId` 且 `content` 符合 `PromptContentPart`。
11. **`ctx.webServer.register` 的路由 path 无尾斜杠、同 `(kind,path)` 重复注册抛错**；handler 自己写响应头；SSE 不走 `registerUpgrade`。
12. **插件安装/重载**：E2E 通过 profile `package.json` 检测 `dsh-weaveflow` 是否在 `dsh.profile.bundles` 且 `node_modules/dsh-weaveflow` 链接存在；客户端检测 BOOT entry 与 bundle 200；Host 检测 `/api/plugins/dsh-weaveflow/context` 带 Cookie 非 404。
13. **磁盘/数据安全**：E2E 只用 `test-workspace` 和 `session-e2e-weaveflow-0001`；不触碰 `~/.dsh` 用户会话内容；测试画板创建在 test-workspace 内并在结束时删除/归档测试会话。
14. **测试工作区合法性**：Host 插件按 session cwd 解析 workspace；E2E 通过 `session/create {cwd: test-workspace}` 造真实会话，`/context?sessionId=...` 应返回同一 `workspaceKey`（realpath）。

---

## 6. E2E 方案（`scripts/e2e.mjs`，零 npm 依赖）

- **认证**：脚本定位运行服务：
  1. 找监听 3080 的 `dsh web` 进程（`/proc/<pid>/cmdline` 含 `dsh web` 与 `--port 3080`，或读取 `DSH_E2E_PID` / `DSH_E2E_URL` 环境变量）。
  2. 读 `/proc/<pid>/fd/1` 的符号链接得到日志文件 → grep 最后一条 `dsh web: http://.../?token=...`；或 `DSH_E2E_LOG` 指定；回退 `~/.dsh/dsh-web.log`。
  3. `fetch(url, {redirect:'manual'})` 拿 `set-cookie` 的 `dsh-auth-...=...`（只用名称+值，保留 jar 文件 `<cookie-jar>` 风格，但脚本内用内存）。
- **浏览器**：
  - 用系统 Chrome headless：`/usr/bin/google-chrome --headless=new --no-sandbox --disable-gpu --remote-debugging-port=<port> --user-data-dir=<tmp> about:blank`；
  - Node 26 自带 `WebSocket`/`fetch`，脚本内置一个极简 CDP 客户端（`/json/new?url=` 或 `/json/list` 取 `webSocketDebuggerUrl`，`Page.navigate`、`Runtime.evaluate`、`Network.getAllCookies` 等），**不需要 Playwright**。
  - 打开 `http://127.0.0.1:3080/` 后在页面里 `fetch('/?token=...')` 或直接对浏览器 `Network.setCookie` 注入 Cookie；验证页面无 `Runtime.exceptionThrown` 未捕获异常、`window.__DSH_BOOT__.entries` 含 `dsh-weaveflow`、bundle URL 200。
  - 会话打开：可先 `POST /api/session/create`（见 §1.2）造 `session-e2e-*` 测试会话；浏览器页内通过 DOM（`[data-conversation-header-utilities]` 或按钮文案「画布」/aria-label）点击打开画布 tab；若页面恢复的是上次会话，可先在 UI 会话列表点击目标会话，或在 `Runtime.evaluate` 里通过 DOM 文本查找点击。具体选择器在客户端落地后由 E2E 脚本按真实 DOM 校准。
- **API 级解析**：直接带 Cookie 调 `GET/POST /api/plugins/dsh-weaveflow/...` 验证业务与安全（与浏览器级互补）：
  - 未认证 401、带 Cookie 200、`/context?sessionId=` 的 `workspaceKey` == realpath(test-workspace)；`POST /board` 创建/更新/删除；`POST /patch` 增删节点/边；`GET /asset` 路径穿越（`../../etc/passwd`、`..%2f`、绝对路径、symlink 逃逸）必须 403；SVG 必须带 `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff`；正常 PNG 200 + 正确 `Content-Type`。
  - `POST /assign`（`deliver:'draft'` 与 `'send'`）：draft 返回文本含引用令牌和 ticket；send 后目标测试会话（另一个 `session-e2e-*`）应收到 prompt（可用 `session/page` 或 `session/list` 的 running/blank 变化佐证）。
  - `GET /events` SSE：带 Cookie 连接，收到 `event: hello`；另一个 HTTP 请求改图后收到 `event: change`（超时 3s 内）。
  - 重启持久化：不重启运行中服务；改为用 `refreshFromDisk`/模块级验证 + 重新 GET snapshot 验证落盘；或由 Lead 另行重启验证。
- **清理**：删除 E2E 画板文件（只限 `test-workspace` 内）；归档测试会话（`workspace/archiveSession`）；关闭 headless Chrome；不删用户数据。
- 脚本输出：每一步 PASS/FAIL + 证据（HTTP 状态、关键 JSON 片段），退出码非 0 表示失败；结果写入 `docs/e2e-report.md`（人工/脚本生成）。

## 7. 本次探测执行记录（可复现命令）

```bash
# 1) 版本
grep -n '"version"' $DSH/package.json   # 4: "version": "0.3.0-rc.1"
# 2) 当前进程的启动 URL / token
readlink /proc/<pid>/fd/1             # <dsh-web-log>
grep -oP 'token=\K[\w-]+' <dsh-web-log> | tail -1
# 3) 令牌换 Cookie（303 + Set-Cookie），再访问
curl -s -c <cookie-jar> -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:3080/?token=$TOKEN"   # 303
curl -s -b <cookie-jar> -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/                     # 200
# 4) 未认证/已认证 插件路由
curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3080/api/plugins/dsh-weaveflow/context?sessionId=x'   # 401
curl -s -b <cookie-jar> -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3080/api/plugins/dsh-weaveflow/context?sessionId=x'  # 404（未安装）
# 5) RPC 测试会话
curl -s -b <cookie-jar> -H 'Content-Type: application/json' -X POST http://127.0.0.1:3080/api/session/create \
  -d '{"type":"client-request","rpcId":"e2e-1","method":"session/create","payload":{"args":{"request":{"cwd":"<repo>/test-workspace","sessionId":"session-e2e-weaveflow-0001"}}}}'
# 6) headless Chrome 可用
/usr/bin/google-chrome --headless=new --no-sandbox --disable-gpu --remote-debugging-port=9333 --user-data-dir=<tmp-chrome-dir> about:blank &
curl -s http://127.0.0.1:9333/json/version   # Chrome/158.0.8127.88
```
