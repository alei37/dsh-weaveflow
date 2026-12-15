# dsh-weaveflow 端到端验收报告（DSH 0.3.0-rc.1）

- 验收日期：2026-12-16（Asia/Shanghai，含 2026-12-15 首发验收后的画布 UX 改版复验）
- 被测插件：`dsh-weaveflow`（织流）
- DSH 版本：`0.3.0-rc.1`（Linux，Node 26，pnpm 12；安装路径见 `docs/dsh_03_api_probe.md` 占位符说明）
- 运行环境：`dsh web --host 127.0.0.1 --port 3080 --no-open`（Web Profile）
- 浏览器：headless Chrome（raw CDP，1680×1040），由 `tests/e2e/lib/cdp.mjs` 驱动
- 测试工作区：`<repo>/test-workspace`（专用临时工作区）
- 测试会话：`session-e2e-weaveflow-0001`（A）、`session-e2e-weaveflow-0002`（B），测试结束归档（不删除）
- 机器结果：`tests/e2e/last-run.json`（本地生成，不提交仓库）
- 单测/集成/Web UI：`pnpm test` → **284 通过 / 284**（14 个测试文件，约 3s）
- core 行覆盖率：**85.43%**（3479/4072）；语句 80.35%、分支 70%、函数 88.88%（`pnpm test:coverage`，仅 `packages/core/src/**`）
- 打包校验：`pnpm verify` → **46 项全部通过**

> 结论：在真实运行的 DSH Web 进程上，插件加载、右侧栏引导与画布页签、画板/节点/边/抽屉、跨客户端 SSE 同步、分配→Ticket→目标会话 prompt、资源代理安全（真实穿越/符号链接/绝对路径/非图片均 403，字面 `..` 路径段一律 403）、布局持久化、撤销/重做、CAS 冲突、冻结、批注、错误映射与 watcher 防回声全部通过；仅 opt-in 的真实模型回合未在本次自动运行中执行（见 §4）。

---

## 1. 构建基线

| 项 | 值 |
| --- | --- |
| 构建命令 | `pnpm install && pnpm build`（`prepare` 也会自动构建） |
| Host bundle | `dist/host/index.js` 约 3.89 MiB（4,079,642 B，SHA-256 前缀 `3c7a6320086d4063`） |
| Client bundle | `dist/client/client.js` 约 4.26 MiB（4,464,442 B，SHA-256 前缀 `f683928674d0086f`）；含画布 UX 改版 |
| 客户端 boot rev | `bfe506f7a517`（`window.__DSH_BOOT__` 中 `dsh-weaveflow` 条目，`inject = [locale, ui-sidebar-right, …]`） |
| 安装方式 | Profile `dependencies["dsh-weaveflow"] = "link:<repo>"`，`dsh.profile.bundles` 含 `dsh-weaveflow`；`node_modules/dsh-weaveflow` 为符号链接 |
| Client 外部依赖 | 仅 `react` / `react/jsx-runtime` / `react-dom`；`@xyflow/react`、`elkjs`、`yaml` 已随包打捆 |
| Host 外部依赖 | 不导入任何 `@deepseek-ai/*` 包；仅通过 Cordis `ctx` 访问 DSH 服务 |

构建产物不提交仓库，可按 §7 在本机复现。上面的哈希是本次验收所用构建。

---

## 2. 验收计数

| 套件 | 结果 | 说明 |
| --- | --- | --- |
| `pnpm test`（vitest） | **284 / 284 通过**（14 文件） | core 235（store 34、permissions 54、tickets 43、codec 34、schema 19、layout 10、layout-check 19、canvas-export 14、layout-fallback 2、protocol 6）＋ integration 25（host-rpc 12、host-tools 13）＋ web-ui 24（ui-logic 21、markdown 3） |
| `pnpm test:coverage` | 行 **85.43%** | v8；core 235 项测试 |
| `pnpm verify` | **46 / 46 通过** | 清单/入口/Client 包装器/基线依赖/无 DSH 导入/无裸 crypto/Docs |
| E2E `smoke` | **12 / 12 通过** | 服务鉴权、启动令牌换 Cookie、profile 安装、构建产物、Bundle 包装器、boot graph、插件路由存活 |
| E2E `api` | **24 通过 / 0 失败 / 1 跳过** | 跳过项 = opt-in `--agent-flow`（真实模型回合） |
| E2E `ui` | **14 / 14 通过**（另 2 项归档清理） | 引导卡片、建板、节点、提示/帮助、单击选中、双击抽屉、SSE 同步、撤销/重做、+ 新建菜单、点击连线、平移/右键菜单、会话 B 头部按钮、0 异常 |
| 合计（`last-run.json`） | **52 通过 / 0 失败 / 1 跳过** | 见 `tests/e2e/last-run.json`（本地生成） |

---

## 3. 实测证据

### 3.1 HTTP / 工具 / 文件协议（API 阶段）

| 验收点 | 实测证据 |
| --- | --- |
| 鉴权 | 无 Cookie `GET /` → 401，`GET /api/plugins/dsh-weaveflow/context` → 401；启动令牌 303 换 Cookie 后 200 |
| 工作区解析 | `/context?sessionId=…` → `workspaceKey=<repo>/test-workspace`，画板列表与 session 列表正常 |
| 建板 | `POST /board` → 目录/`BOARD.md`/`layout.json` 落盘，rev=0 |
| 节点与连线 | `POST /patch` 批量 `add_node`×2 + `add_edge` → rev 0→2，磁盘 `BOARD.md` + `layout.json` 更新 |
| 布局零污染 | 仅布局补丁不改变节点 `.md` 字节（layout.json 变化，节点文件 byte-identical） |
| 节点详情 | `GET /node` 返回 parsed/raw/body/notes/directives/outputs 等结构 |
| 撤销/重做 | `POST /undo` 使节点 x 80→40→80 |
| CAS 冲突 | 过期 `base_rev` → `CONFLICT` + `current_rev`；新 rev 重试成功 |
| 冻结 | 人工 `set_frozen` 在快照与 `layout.json` 持久化 |
| SSE | `/events` 先 `hello`，patch 后收到 `change` 事件（workspace、board_id、rev、reason） |
| 资产代理 | PNG 精确字节 200 `image/png`；SVG 200 + `Content-Security-Policy: sandbox` + `X-Content-Type-Options: nosniff` |
| 资产防穿越 | `/etc/passwd`、符号链接逃逸、相对穿越、绝对路径、非图片 → 403；工作区内缺失 → 404；不泄露文件内容 |
| 字面 `..` 拒绝 | `../../etc/passwd`、`e2e-assets/../e2e-assets/sample.png`、`..%2F..%2Fetc%2Fpasswd`（线上一级编码）全部 403 |
| 未知工作区 | 资产代理对未知工作区 → 403 |
| 分配 draft | `POST /assign` draft 只发 Ticket + 引用令牌返回消息，不投递（ticket `tkt_0001`） |
| 分配 send | 目标会话收到真实 prompt（running/blank 状态变化，消息含指令） |
| Ticket 吊销 | `POST /ticket/revoke` 生效 |
| ACL | 设置模式后快照反映 `acl_mode`、`my_roles`、`my_capabilities` |
| 文件列表 | `GET /files` 返回工作区 Markdown 清单 |
| 批注 | `POST /note` 写 sidecar jsonl 并出现在节点详情 |
| 错误映射 | 未知 proposal/preview/alert id 返回结构化 `PROPOSAL_NOT_FOUND` / `PREVIEW_NOT_FOUND` / `ALERT_NOT_FOUND`，不崩溃 |
| 文件监听 | 外部修改上游节点标签后 rev 经由 watcher 推进且无回声 |

### 3.2 浏览器 UI（UI 阶段）

| 验收点 | 实测证据 |
| --- | --- |
| 页面启动 & 插件挂载 | boot graph 含 `dsh-weaveflow`（rev `bfe506f7a517`）；`style[data-dsh-weaveflow]` 存在；未捕获异常 0 |
| 空白会话入口 | 右侧栏引导卡片打开页签，页签标题 `织流画布`；连接状态「实时同步」 |
| 建板 | UI 模态「新建画板 → 新建协作画板 → 创建画板」成功，活动页签刷新 |
| 新建步骤 | 空状态「新建步骤」生成 `.cc-card`、1 个 React Flow 节点，并写入 `workflows/<id>/nodes/新步骤.md` |
| 单击选中 | 单击卡片只选中（`.react-flow__node.selected`=1），底部出现 `.cc-selection-bar`（含「让 AI 改 / 连线 / 详情 / 插入对话 / 冻结 / 删除」），不弹出抽屉 |
| 双击抽屉 | 双击卡片主体打开 `aside.cc-drawer[role=dialog]`，`aria-label="节点详情：新步骤"`；页签 `[内容, 产出图, 批注, 提议, 问题, 渲染, 原文, 编辑]`，可正常关闭 |
| 首次提示/帮助 | 新浏览器 profile 显示 `.cc-canvas-hintbar`；点 `?` 打开 `.cc-canvas-hints`（含左键拖动/平移、Shift 框选说明）；「知道了」关闭后 `localStorage['dsh-weaveflow:canvas-hint']='1'`，提示条不再出现 |
| + 新建菜单 | 点击 `.cc-create-btn` 显示「新建步骤节点 / 新建审批门 / 新建便签 / 链接已有 .md」；创建审批门得到 `新审批门`（kind=gate）并落盘 |
| 点击连线 | 选中节点 → 工具条「连线」→ 点目标节点，生成 `e_新步骤_新审批门`（新步骤→新审批门），连线提示自动退出 |
| 手动平移/右键 | 左键拖动空白处后 `.react-flow__viewport` 由 `translate(15px, 48px)` 变到 `translate(111px, 100px)`；右键空白弹出「在画布此处新建…」菜单，Esc 关闭 |
| 跨客户端同步 | 另一客户端 `POST /patch` 新增节点，SSE → 浏览器渲染约 **517ms**，`.cc-conn-online` |
| UI 撤销/重做 | 撤销移除 API 节点（rev 5），重做恢复 |
| 非空会话头部 | 会话 B 头部 `.cc-header-btn`（`aria-label="打开协作画布"`，文本「画布」，高 62px）点击打开画布页签；B 能看到 A 创建的画板，`sidebarOpen=true` |
| 稳定性 | UI 全流程 0 未捕获异常、0 插件 console error；结束归档两个测试会话 |

### 3.3 截图

E2E 运行会在 `tests/e2e/screenshots/` 生成五张截图（选中态、抽屉、节点同步、右键菜单、会话 B 头部按钮；本地另有节点同步页）。截图包含本地界面信息，**不提交仓库**。

---

## 4. 跳过项与边界

1. **真实模型回合（opt-in）**：`canvas_*` 工具与真实 Agent 的端到端 turn 通过 `--agent-flow` 触发（需要模型调用与等待）。该流程的磁盘行为（Ticket 创建、preview 生成、proposal 落盘）与 Host 单 store 的 `preview/decide`、`proposal/decide` 已由 `tests/integration/host-tools.test.ts` / `host-rpc.test.ts` 覆盖；自动 E2E 默认跳过以避免真实模型回合带来的耗时与不确定性。复现：`node scripts/e2e.mjs --phase=api --agent-flow --keep-data`。
2. **浏览器端大规模渲染/自动布局基准**：150 节点 / 220 边 / 40 产出图的耗时在 core 与真实 HTTP/SSE 层实测（§5），未单独测浏览器帧率或 elkjs 自动整理耗时。
3. **DSH 0.3.0-rc.1 热重载限制**：长驻 `dsh web` 进程不会卸载旧插件的 HTTP 路由（对照组 `dsh-lectero` 同样复现）。从旧包名/旧 Host 构建升级时，建议重启一次 `dsh web` 再运行验收；本报告使用全新建的 `dsh-weaveflow` API 前缀在真实服务上验证通过。
4. **同一进程多 store 分裂**：多次热重载尝试后，旧路由与新工具实例可能指向不同 store；这是 DSH 热重载限制的下游表现，不影响全新进程/正常安装。验收与集成测试均在单 store 语义下完成。

---

## 5. 性能实测（开发机，2026-12-15）

### 5.1 大规模 core 基准（vitest，150 节点 / 220 边 / 40 产出图）

| 操作 | 耗时 |
| --- | --- |
| 新增 150 个节点（含写 150 个 `.md`） | 1140 ms（一次性批量） |
| 新增 220 条边（2 批，每批 ≤200 op） | 120 ms |
| 附加 40 个产出图到 front matter | 182 ms |
| `getSnapshot` | 5.7 ms |
| `checkLayout` | 2.8 ms（overlaps=0，out_of_bounds=0） |

### 5.2 真实 HTTP / SSE 基准（`tests/e2e/perf-bench.mjs`，同一数据规模）

| 指标 | 实测 |
| --- | --- |
| 准备阶段（建板 + 150 节点 + 220 边 + 40 图） | 约 1.20 s |
| `GET /board` 快照（25 次，60ms 间隔） | min 126.7 ms / **median 146.5 ms** / p95 238.2 ms / max 276.7 ms；响应 568,016 B |
| `GET /node` 单节点详情 | median 5.8 ms |
| `set_node_layout`（单节点布局补丁） | median 51.7 ms |
| `set_layout`（150 节点整板布局） | median 58.8 ms |
| patch → SSE `change` 事件 | median 46.8 ms（min 3.9 / max 50.9） |
| 外部 Markdown 修改 → SSE | median 154 ms |

> 说明：均为无竞态的本机 Linux 开发环境测量，仅表示量级；未测浏览器帧率。

---

## 6. 收尾与清理

- 测试画板全部删除（`workflows/<id>` 不存在；`.dsh-canvas/trash/` 为空）。
- 测试产物 `e2e-assets/`、`perf-assets/` 删除；`test-workspace/` 清空（仅保留 `.gitkeep`）。
- 测试会话 `session-e2e-weaveflow-0001/0002` 归档（不删除）。
- `tests/e2e/screenshots/` 与 `tests/e2e/last-run.json` 为本地验收产物，已写入 `.gitignore`。

---

## 7. 复现

```bash
# 1) 构建 + 单测
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm verify

# 2) 安装到 DSH Web Profile（在补丁后的 profile 中，建议重启 dsh web）
dsh plugin --profile web add link:$(pwd)
# 或通过 DSH plugin_manager install_bundle 指向仓库绝对路径

# 3) 真实 DSH Web 验收（需要运行中的 dsh web 与 Chrome；按环境设置 DSH_E2E_*）
node scripts/e2e.mjs --phase=all --report=tests/e2e/last-run.json

# 4) 可选：真实模型回合（ticket preview / proposal）
node scripts/e2e.mjs --phase=api --agent-flow --keep-data

# 5) 性能复测（已构建并由 DSH 加载插件后）
node tests/e2e/perf-bench.mjs
```

---

## 8. 已知缺口与后续建议

1. **真实模型 `--agent-flow` 自动回归**：可按需要接入有模型额度的 CI 环境，验证 ticket → preview/decide、proposal/decide 完整 agent 链路。
2. **浏览器端性能基准**：如产品规模继续增长，可补充 150 节点浏览器渲染与 elkjs 整理布局耗时基准（当前 README 已注明未测项）。
3. **DSH 版本升级**：`engines.dsh` 限定 `>=0.3.0-rc.1 <0.4.0`；升级前按 `docs/dsh_03_api_probe.md` 核对 Host/Client 接口。
